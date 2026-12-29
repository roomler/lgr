import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, BackupRun, Contact, DesktopEnrollmentKey, Identity, Invite, Org, OrgHome, RestoreRun, Role, Sequence, User } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { backupController } from '../../../api/src/controllers/backup.controller'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { bundleDir } from 'services/biz/backup/backup-bundle.service'
import type { Types } from 'mongoose'

/**
 * FR-13.26 P2 (owner, 2026-12-13) — restoring by the owner-granted `backup.restore`, beside the sys-admin allow-list.
 *
 * A role that holds it reaches §5.7 (upload, inspect, apply, the history), read live from the role; anyone else gets
 * 403 as before, an Administrator too (`all` does not hold it). And such a role-holder restores BOUNDED: this org's own
 * bundle only, every row this org's, nothing global. The crafted bundles below are re-sealed (every section's count
 * and checksum recomputed), so it is the bounds that refuse them, never the integrity check.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock).
 */

let TMP = ''
let app: Elysia
const SYS_ADMINS_WERE = config.backup.sysAdmins
const RESTORE = 'backup.restore'
const DAY = '2026-09-10'

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-restore-role-'))
  config.upload.dir = TMP
  app = new Elysia().use(backupController)
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

afterEach(async () => {
  config.backup.sysAdmins = SYS_ADMINS_WERE
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const tokenFor = async (user: { id: string; orgId: string; email: string }) =>
  (signer as any).decorator.jwt.sign({ ...user, username: 'u', permissions: [] })

async function call(path: string, opts: { method?: string; token?: string; body?: any } = {}): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method: opts.method || 'GET', headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }))
  let json: any = null
  try { json = await res.clone().json() } catch { /* not json */ }
  return { status: res.status, json }
}

/** An org, its Administrator, and a person whose role holds `backup.restore` and nothing of the Administrator's. */
async function orgWithRestorer(slug: string) {
  const org = await createTestOrg({ slug, settings: { timezone: 'Europe/Sofia' } } as any)
  const orgId = String(org._id as Types.ObjectId)
  const admin = await createTestUser(org._id as Types.ObjectId, { email: `admin@${slug}.test`, role: 'admin' } as any)
  const role = await Role.create({ orgId: org._id, name: 'Restorer', isBuiltin: false, all: false, caps: ['sales-docs.view', RESTORE], version: 1 })
  const restorer = await createTestUser(org._id as Types.ObjectId, { email: `restorer@${slug}.test`, roleId: role._id } as any)
  const member = await createTestUser(org._id as Types.ObjectId, { email: `member@${slug}.test`, role: 'member' } as any)
  return {
    org, orgId, role,
    adminToken: await tokenFor({ id: String(admin._id), orgId, email: `admin@${slug}.test` }),
    restorerId: String(restorer._id),
    restorerToken: await tokenFor({ id: String(restorer._id), orgId, email: `restorer@${slug}.test` }),
    memberToken: await tokenFor({ id: String(member._id), orgId, email: `member@${slug}.test` }),
  }
}

async function bundleOf(orgId: string) {
  const outcome = await runBackupForOrg(orgId, DAY, { kind: 'full' })
  expect(outcome?.status).toBe('completed')
  const run: any = await BackupRun.findOne({ orgId, date: DAY }).lean().exec()
  return { run, absolutePath: join(bundleDir(orgId), run.filename) }
}

/**
 * A bundle as `mutate` leaves its sections, re-sealed so that it verifies, placed in `orgId`'s uploads as `POST /upload`
 * would. Returns the path a §5.7 body names.
 */
function craft(fromPath: string, orgId: string, name: string, mutate: (sections: Map<string, any[]>) => void): string {
  const lines = zstdDecompressSync(readFileSync(fromPath)).toString('utf8').split('\n').filter(Boolean)
  const header = JSON.parse(lines[0])
  const sections = new Map<string, any[]>()
  let current: any[] | null = null
  for (const line of lines.slice(1)) {
    if (line.startsWith('{"$collection":')) { current = []; sections.set(JSON.parse(line).$collection, current); continue }
    current!.push(JSON.parse(line))
  }
  mutate(sections)
  const out = [JSON.stringify(header)]
  const collections: any[] = []
  for (const [section, docs] of sections) {
    const body = docs.map(d => `${JSON.stringify(d)}\n`).join('')
    const known = header.manifest.collections.find((c: any) => c.name === section)
    collections.push({ name: section, collection: known?.collection ?? section.toLowerCase(), count: docs.length, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') })
    out.push(JSON.stringify({ $collection: section, collection: known?.collection ?? section.toLowerCase(), count: docs.length }))
    for (const d of docs) out.push(JSON.stringify(d))
  }
  header.manifest.collections = collections
  header.manifest.documentCount = collections.reduce((n, c) => n + c.count, 0)
  out[0] = JSON.stringify(header)
  const dir = join(bundleDir(orgId), 'uploads')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), zstdCompressSync(Buffer.from(out.join('\n') + '\n', 'utf8')))
  return join('uploads', name)
}

/**
 * As an on-prem master that is the org's home, where a role-holder restores a file of their own. On lgrai.app only the
 * platform's administrator does (the last block here).
 */
async function onItsMaster<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  const node = config.node as any
  const was = { role: node.role, id: node.id }
  await OrgHome.updateOne({ orgId }, { $set: { home: 'node-of-the-shop', state: 'active' }, $setOnInsert: { epoch: 1 } }, { upsert: true }).exec()
  Object.assign(node, { role: 'master', id: 'node-of-the-shop' })
  forgetAllHomes()
  try { return await fn() } finally {
    Object.assign(node, was)
    await OrgHome.deleteOne({ orgId }).exec()
    forgetAllHomes()
  }
}

/** Inspect, then apply, as the given caller, on the org's own master; the apply's answer. */
const restoreAs = (token: string, orgId: string, path: string, extra: Record<string, unknown> = {}) =>
  onItsMaster(orgId, () => restoreHere(token, orgId, path, extra))

async function restoreHere(token: string, orgId: string, path: string, extra: Record<string, unknown> = {}) {
  const source = { type: 'path', path }
  const inspected = await call(`/org/${orgId}/backup/restore/inspect`, { method: 'POST', token, body: { source } })
  expect(inspected.status).toBe(200)
  const applied = await call(`/org/${orgId}/backup/restore/apply`, {
    method: 'POST', token, body: { source, inspectionId: String(inspected.json._id), mode: 'merge', ...extra },
  })
  return { inspected, applied }
}

const objectId = () => new mongoose.Types.ObjectId().toHexString()

describe('who reaches §5.7 (FR-13.26 P2)', () => {
  it('a role holding backup.restore does, read live from the role; the Administrator without it and a member do not', async () => {
    const a = await orgWithRestorer('role-gate')
    config.backup.sysAdmins = []
    const routes: [string, string][] = [
      ['POST', `/org/${a.orgId}/backup/restore/inspect`],
      ['POST', `/org/${a.orgId}/backup/restore/apply`],
      ['GET', `/org/${a.orgId}/backup/restores`],
      ['GET', `/org/${a.orgId}/backup/restore/6a99000000000000000000ff`],
    ]
    const body = { source: { type: 'run', runId: '6a99000000000000000000ff' }, inspectionId: '6a99000000000000000000ff' }
    for (const token of [a.adminToken, a.memberToken]) {
      for (const [method, path] of routes) {
        const res = await call(path, { method, token, body: method === 'POST' ? body : undefined })
        expect([method, path, res.status]).toEqual([method, path, 403])
      }
    }
    // The role-holder passes the gate: a 422 / 404 here is the route's own answer about a run that does not exist.
    expect((await call(`/org/${a.orgId}/backup/restores`, { token: a.restorerToken })).status).toBe(200)
    expect((await call(`/org/${a.orgId}/backup/restore/6a99000000000000000000ff`, { token: a.restorerToken })).status).toBe(404)
    expect((await call(`/org/${a.orgId}/backup/restore/inspect`, { method: 'POST', token: a.restorerToken, body })).status).toBe(422)
    // They list the runs to pick one; downloading one stays the Administrator's.
    expect((await call(`/org/${a.orgId}/backup/runs`, { token: a.restorerToken })).status).toBe(200)
    expect((await call(`/org/${a.orgId}/backup/6a99000000000000000000ff/download`, { token: a.restorerToken })).status).toBe(403)
    expect((await call(`/org/${a.orgId}/backup/access`, { token: a.restorerToken })).json)
      .toEqual({ sysAdmin: false, configured: false, create: false, restore: true, upload: false, uploadMaxBytes: config.backup.restoreMaxUploadBytes })

    // Live: taken from the role, the next request is refused, with the same token.
    await Role.updateOne({ _id: a.role._id }, { $set: { caps: ['sales-docs.view'] }, $inc: { version: 1 } }).exec()
    const { forgetRole } = await import('services/biz/access/live')
    forgetRole(a.role._id)
    expect((await call(`/org/${a.orgId}/backup/restores`, { token: a.restorerToken })).status).toBe(403)
  })

  it('the Administrator role the owner gave it to restores, and another org\'s role-holder does not', async () => {
    const a = await orgWithRestorer('role-admin')
    const b = await orgWithRestorer('role-admin-b')
    config.backup.sysAdmins = []
    await Role.updateOne({ orgId: a.org._id, all: true }, { $set: { caps: [RESTORE] }, $inc: { version: 1 } }).exec()
    expect((await call(`/org/${a.orgId}/backup/restores`, { token: a.adminToken })).status).toBe(200)
    expect((await call(`/org/${a.orgId}/backup/access`, { token: a.adminToken })).json).toMatchObject({ create: true, restore: true })
    expect((await call(`/org/${a.orgId}/backup/restores`, { token: b.restorerToken })).status).toBe(403)
  })
})

describe('the two files of a backup (#1744)', () => {
  it('both are given to who may take them somewhere else and restore them there, and only then the one with the files', async () => {
    const a = await orgWithRestorer('two-files')
    const b = await orgWithRestorer('two-files-b')
    config.backup.sysAdmins = []
    mkdirSync(join(config.upload.dir, a.orgId, 'docs'), { recursive: true })
    writeFileSync(join(config.upload.dir, a.orgId, 'docs', 'a.txt'), 'a paper')
    expect((await runBackupForOrg(a.orgId, DAY, { variant: 'full' }))?.status).toBe('completed')
    const run: any = await BackupRun.findOne({ orgId: a.orgId }).lean().exec()
    const path = `/org/${a.orgId}/backup/${run._id}/download`
    const get = async (p: string, token: string) => {
      const res = await app.handle(new Request(`http://localhost${p}`, { headers: { authorization: `Bearer ${token}` } }))
      return { status: res.status, name: res.headers.get('content-disposition'), bytes: Buffer.from(await res.arrayBuffer()) }
    }
    // The Administrator downloads the rows as before; the files take who may restore, too, and neither alone is enough.
    expect((await get(path, a.adminToken)).name).toBe(`attachment; filename="${run.filename}"`)
    for (const token of [a.adminToken, a.restorerToken, a.memberToken, b.adminToken]) expect((await get(`${path}?files=1`, token)).status).toBe(403)
    await Role.updateOne({ orgId: a.org._id, all: true }, { $set: { caps: [RESTORE] }, $inc: { version: 1 } }).exec()
    const { forgetRole } = await import('services/biz/access/live')
    forgetRole((await Role.findOne({ orgId: a.org._id, all: true }).lean().exec())!._id)
    const got = await get(`${path}?files=1`, a.adminToken)
    expect([got.status, got.name]).toEqual([200, `attachment; filename="${run.filesFilename}"`])
    expect(got.bytes.equals(readFileSync(join(bundleDir(a.orgId), run.filesFilename)))).toBe(true)

    // A backup without its files has none to give, and one that retention took says so.
    expect((await runBackupForOrg(a.orgId, '2026-09-04', { variant: 'data' }))?.status).toBe('completed')
    const rows: any = await BackupRun.findOne({ orgId: a.orgId, date: '2026-09-04' }).lean().exec()
    expect((await get(`/org/${a.orgId}/backup/${rows._id}/download?files=1`, a.adminToken)).status).toBe(404)
    rmSync(join(bundleDir(a.orgId), run.filesFilename))
    expect((await get(`${path}?files=1`, a.adminToken)).status).toBe(410)
  })
})

describe('a role-holder restores this org\'s own data, and nothing else (FR-13.26 P2)', () => {
  it('restores what was deleted from the org\'s own bundle, and the audit log names them', async () => {
    const a = await orgWithRestorer('role-merge')
    config.backup.sysAdmins = []
    const lost = await createTestContact(a.org._id as Types.ObjectId, { companyName: 'Изтрит' } as any)
    const { run } = await bundleOf(a.orgId)
    await Contact.deleteOne({ _id: lost._id }).exec()

    const source = { type: 'run', runId: String(run._id) }
    const inspected = await call(`/org/${a.orgId}/backup/restore/inspect`, { method: 'POST', token: a.restorerToken, body: { source } })
    expect(inspected.status).toBe(200)
    const applied = await call(`/org/${a.orgId}/backup/restore/apply`, {
      method: 'POST', token: a.restorerToken, body: { source, inspectionId: String(inspected.json._id), mode: 'merge' },
    })
    expect(applied.status).toBe(200)
    expect(applied.json.status).toBe('completed')
    expect(await Contact.countDocuments({ _id: lost._id, orgId: a.orgId })).toBe(1)

    // The audit rows are written without the restore waiting on them: read them when they are there.
    const end = Date.now() + 5000
    let rows: any[] = []
    while (rows.length < 2 && Date.now() < end) {
      rows = await AuditLog.find({ orgId: a.org._id, entityType: 'restore', userId: a.restorerId }).lean().exec()
      if (rows.length < 2) await Bun.sleep(20)
    }
    expect(rows.map(r => r.action).sort()).toEqual(['update', 'view'])
  })

  it('refuses a bundle with a row of another org, and writes nothing', async () => {
    const a = await orgWithRestorer('role-foreign')
    const b = await orgWithRestorer('role-foreign-b')
    config.backup.sysAdmins = []
    await createTestContact(a.org._id as Types.ObjectId, { companyName: 'Свой' } as any)
    const { absolutePath } = await bundleOf(a.orgId)
    const planted = objectId()
    const path = craft(absolutePath, a.orgId, 'foreign-row.ndjson.zst', sections => {
      const contacts = sections.get('Contact')!
      contacts.push({ ...contacts[0], _id: planted, orgId: b.orgId, companyName: 'Подхвърлен' })
      // A sequence of the other org too: written as it stands, it would raise B's numbering.
      sections.set('Sequence', [...(sections.get('Sequence') ?? []), { _id: objectId(), orgId: b.orgId, prefix: 'INV', year: 2026, lastNumber: 999999 }])
    })
    const before = { a: await Contact.countDocuments({ orgId: a.orgId }), b: await Contact.countDocuments({ orgId: b.orgId }) }

    const { inspected, applied } = await restoreAs(a.restorerToken, a.orgId, path)
    expect(inspected.json.warnings.join(' ')).toContain('do not belong to this organisation')
    expect(applied.status).toBe(422)
    expect(applied.json.detail).toContain('do not belong to this organisation')
    expect(await Contact.countDocuments({ _id: planted })).toBe(0)
    expect(await Sequence.countDocuments({ orgId: b.orgId })).toBe(0)
    expect({ a: await Contact.countDocuments({ orgId: a.orgId }), b: await Contact.countDocuments({ orgId: b.orgId }) }).toEqual(before)

    // #1411 (mend 2): an operator's restore (the allow-list) refuses it too, as this server did not make it: a row of
    // another org in a crafted bundle lands in an org the operator never chose. A bundle made here is restored as before.
    config.backup.sysAdmins = ['admin@role-foreign.test']
    const operator = await restoreAs(a.adminToken, a.orgId, path)
    expect(operator.applied.status).toBe(422)
    expect(operator.applied.json.detail).toContain('this server did not make this bundle')
    expect(await Contact.countDocuments({ _id: planted })).toBe(0)
    expect(await Sequence.countDocuments({ orgId: b.orgId })).toBe(0)
  })

  it('refuses a bundle with a section that is not an org\'s data', async () => {
    const a = await orgWithRestorer('role-global')
    config.backup.sysAdmins = []
    const { absolutePath } = await bundleOf(a.orgId)
    const orgs = await Org.countDocuments()
    const path = craft(absolutePath, a.orgId, 'global.ndjson.zst', sections => {
      sections.set('Org', [{ _id: objectId(), name: 'Planted', slug: 'planted-org', ownerId: objectId() }])
    })
    const { inspected, applied } = await restoreAs(a.restorerToken, a.orgId, path)
    // Their inspection never counts a live collection that is not an org's data.
    expect(inspected.json.collections.map((c: any) => c.name)).not.toContain('Org')
    expect(applied.status).toBe(422)
    expect(applied.json.detail).toContain('"Org"')
    expect(await Org.countDocuments()).toBe(orgs)
    expect(await Org.countDocuments({ slug: 'planted-org' })).toBe(0)
  })

  it('refuses another org\'s bundle, remap or not', async () => {
    const a = await orgWithRestorer('role-cross')
    const b = await orgWithRestorer('role-cross-b')
    config.backup.sysAdmins = []
    await createTestContact(b.org._id as Types.ObjectId, { companyName: 'Чужд' } as any)
    const { absolutePath } = await bundleOf(b.orgId)
    const path = craft(absolutePath, a.orgId, 'from-b.ndjson.zst', () => {})
    const { applied } = await restoreAs(a.restorerToken, a.orgId, path, { remap: true })
    expect(applied.status).toBe(422)
    expect(applied.json.detail).toContain('only a system administrator')
    expect(await Contact.countDocuments({ orgId: a.orgId })).toBe(0)
  })

  it('writes no person: one the bundle carries that is not on this server is counted, not created', async () => {
    const a = await orgWithRestorer('role-people')
    config.backup.sysAdmins = []
    const { absolutePath } = await bundleOf(a.orgId)
    const stranger = objectId()
    const path = craft(absolutePath, a.orgId, 'people.ndjson.zst', sections => {
      const people = sections.get('Identity') ?? []
      sections.set('Identity', [...people, { ...(people[0] ?? {}), _id: stranger, email: 'planted@role-people.test', tokenVersion: 0 }])
    })
    const people = await Identity.countDocuments()
    const { applied } = await restoreAs(a.restorerToken, a.orgId, path)
    expect(applied.status).toBe(200)
    expect(applied.json.warnings.join(' ')).toContain('were kept as they are')
    expect(applied.json.collections.find((c: any) => c.name === 'Identity')).toMatchObject({ missing: 1, inserted: 0 })
    expect(await Identity.countDocuments({ _id: stranger })).toBe(0)
    expect(await Identity.countDocuments()).toBe(people)
  })
})

describe('inside the org, a role-holder\'s restore writes business data only (FR-13.26 P2)', () => {
  /** Who may do what and the credentials, as the database holds them: what a role-holder's restore must not move. */
  async function accessOf(orgId: string) {
    const users = await User.find({ orgId }, { identityId: 1, roleId: 1, role: 1, email: 1 }).sort({ _id: 1 }).lean().exec()
    const roles = await Role.find({ orgId }, { name: 1, all: 1, caps: 1, version: 1 }).sort({ _id: 1 }).lean().exec()
    const keys = await DesktopEnrollmentKey.find({ orgId }).lean().exec()
    const invites = await Invite.find({ orgId }).lean().exec()
    const audit = await AuditLog.countDocuments({ orgId, entityName: 'planted' }).exec()
    return JSON.stringify({ users, roles, keys, invites, audit })
  }

  /**
   * The org's own bundle, rewritten as a role-holder bent on taking the org over would: the OWNER's membership points at
   * the restorer's person, the restorer's membership at the Administrator role, the Administrator role holds
   * `backup.restore`, a new role holds everything, a new membership is an administrator, an enrolment key, an invite
   * and an audit entry are planted. Re-sealed, so it verifies.
   */
  async function takeover(slug: string) {
    const a = await orgWithRestorer(slug)
    const ownerRow: any = await User.findOne({ orgId: a.orgId, email: `admin@${slug}.test` }).lean().exec()
    await Org.updateOne({ _id: a.org._id }, { $set: { ownerId: ownerRow._id } }).exec()
    const restorerRow: any = await User.findById(a.restorerId).lean().exec()
    const adminRole: any = await Role.findOne({ orgId: a.orgId, all: true }).lean().exec()
    const lost = await createTestContact(a.org._id as Types.ObjectId, { companyName: 'Изтрит' } as any)
    const { absolutePath } = await bundleOf(a.orgId)
    await Contact.deleteOne({ _id: lost._id }).exec()
    const ids = { user: objectId(), role: objectId(), key: objectId(), invite: objectId() }
    const person = restorerRow.identityId ? String(restorerRow.identityId) : objectId()
    const path = craft(absolutePath, a.orgId, `${slug}.ndjson.zst`, sections => {
      const users = sections.get('User')!
      for (const u of users) {
        if (u._id === String(ownerRow._id)) u.identityId = person
        if (u._id === a.restorerId) { u.roleId = String(adminRole._id); u.role = 'admin' }
      }
      users.push({ ...users[0], _id: ids.user, email: `planted@${slug}.test`, username: `planted-${slug}`, identityId: objectId(), roleId: ids.role })
      const roles = sections.get('Role')!
      for (const r of roles) if (r._id === String(adminRole._id)) r.caps = [RESTORE]
      roles.push({ ...roles[0], _id: ids.role, name: 'Shadow', isBuiltin: false, templateKey: undefined, all: true, caps: [RESTORE] })
      sections.set('DesktopEnrollmentKey', [{ _id: ids.key, orgId: a.orgId, name: 'planted', keyHash: 'f'.repeat(64), keyPrefix: 'lgrk_planted', createdBy: a.restorerId }])
      sections.set('Invite', [{ _id: ids.invite, orgId: a.orgId, email: `invited@${slug}.test`, code: 'planted-code', assignRoleId: ids.role, status: 'pending', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }])
      sections.set('AuditLog', [...(sections.get('AuditLog') ?? []), { _id: objectId(), orgId: a.orgId, userId: String(ownerRow._id), action: 'update', module: 'admin', entityType: 'role', entityName: 'planted' }])
    })
    return { a, slug, lost, ids, person, path, ownerRow }
  }

  for (const mode of ['merge', 'replace'] as const) {
    it(`a ${mode} keeps memberships, roles, credentials and the audit trail as they are, and restores the business rows`, async () => {
      const t = await takeover(`role-keep-${mode}`)
      config.backup.sysAdmins = []
      const before = await accessOf(t.a.orgId)

      const extra = mode === 'replace' ? { mode, confirmSlug: t.slug } : {}
      const { inspected, applied } = await restoreAs(t.a.restorerToken, t.a.orgId, t.path, extra)
      // Said before the apply, and again in its report.
      expect(inspected.json.warnings.join(' ')).toContain('were kept as they are')
      expect(applied.status).toBe(200)
      expect(applied.json.status).toBe('completed')
      const said = applied.json.warnings.find((w: string) => w.includes('were kept as they are'))
      for (const name of ['AuditLog', 'DesktopEnrollmentKey', 'Invite', 'Role', 'User']) expect(said).toContain(name)
      expect(applied.json.collections.find((c: any) => c.name === 'User')).toMatchObject({ inserted: 0, deleted: 0 })

      expect(await accessOf(t.a.orgId)).toBe(before)
      expect(await Role.countDocuments({ _id: t.ids.role })).toBe(0)
      expect(await User.countDocuments({ _id: t.ids.user })).toBe(0)
      expect(await DesktopEnrollmentKey.countDocuments({ _id: t.ids.key })).toBe(0)
      expect(await Invite.countDocuments({ _id: t.ids.invite })).toBe(0)
      expect((await User.findById(t.ownerRow._id).lean().exec() as any).identityId).toEqual(t.ownerRow.identityId)
      // The business row deleted after the backup is back.
      expect(await Contact.countDocuments({ _id: t.lost._id, orgId: t.a.orgId })).toBe(1)
    })
  }

  it('an operator\'s restore of the same bundle writes the org\'s rows, but no credential and no person it names', async () => {
    const t = await takeover('role-keep-operator')
    config.backup.sysAdmins = ['admin@role-keep-operator.test']
    const { applied } = await restoreAs(t.a.adminToken, t.a.orgId, t.path, { mode: 'replace', confirmSlug: t.slug })
    expect(applied.status).toBe(200)
    expect(applied.json.warnings.join(' ')).not.toContain('were kept as they are')
    expect(await Role.countDocuments({ _id: t.ids.role, all: true })).toBe(1)
    expect(await User.countDocuments({ _id: t.ids.user })).toBe(1)
    // #1411 (mend 3, F5): an invitation is a credential, and this server did not make the bundle: none is written.
    expect(await Invite.countDocuments({ _id: t.ids.invite })).toBe(0)
    // #1411 (mend 2): this server did not make the bundle (it was crafted and uploaded), so its desktop key is not
    // written, and a membership comes linked only to the person this org's live row names: the owner's row, pointed at
    // the restorer's person, and the planted one, at a person nobody has, come with none.
    expect(applied.json.warnings.join(' ')).toContain('this server did not make this bundle')
    expect(await DesktopEnrollmentKey.countDocuments({ _id: t.ids.key })).toBe(0)
    expect((await User.findById(t.ownerRow._id).lean().exec() as any).identityId ?? null).toBeNull()
    expect((await User.findById(t.ids.user).lean().exec() as any).identityId ?? null).toBeNull()
    expect(await Contact.countDocuments({ _id: t.lost._id, orgId: t.a.orgId })).toBe(1)
  })
})

describe('on lgrai.app an uploaded backup is the platform administrator\'s to restore', () => {
  const REFUSED = { status: 403, code: 'backup_upload_by_admin' }
  const told = (res: { status: number; json: any }) => ({ status: res.status, code: res.json?.code })
  const inspect = (orgId: string, token: string, source: Record<string, unknown>) =>
    call(`/org/${orgId}/backup/restore/inspect`, { method: 'POST', token, body: { source } })
  const apply = (orgId: string, token: string, source: Record<string, unknown>, inspectionId: string) =>
    call(`/org/${orgId}/backup/restore/apply`, { method: 'POST', token, body: { source, inspectionId, mode: 'merge' } })

  /** An upload whose body counts what was taken of it. */
  async function upload(orgId: string, token: string) {
    let taken = 0
    const form = new FormData()
    form.append('file', new File([new Uint8Array(3_000_000)], 'mine.zst'))
    const whole = new Request('http://localhost/', { method: 'POST', body: form })
    const bytes = new Uint8Array(await whole.clone().arrayBuffer())
    const body = new ReadableStream({
      pull(c) {
        if (taken >= bytes.length) return c.close()
        c.enqueue(bytes.slice(taken, taken + 65_536))
        taken += 65_536
      },
    }, { highWaterMark: 0 })
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/backup/upload`, {
      method: 'POST', body, duplex: 'half',
      headers: { authorization: `Bearer ${token}`, 'content-type': whole.headers.get('content-type')! },
    } as RequestInit))
    return { status: res.status, json: await res.json().catch(() => null) as any, taken }
  }

  it('a role-holder\'s upload is refused before its body is read; the platform\'s administrator\'s and a master\'s are taken', async () => {
    const a = await orgWithRestorer('up-body')
    config.backup.sysAdmins = []
    const refused = await upload(a.orgId, a.restorerToken)
    expect(told(refused)).toEqual(REFUSED)
    expect(refused.taken).toBe(0)
    expect(existsSync(join(bundleDir(a.orgId), 'uploads'))).toBe(false)

    const master = await onItsMaster(a.orgId, () => upload(a.orgId, a.restorerToken))
    expect({ status: master.status, bytes: master.json.bytes }).toEqual({ status: 200, bytes: 3_000_000 })
    expect((await onItsMaster(a.orgId, () => call(`/org/${a.orgId}/backup/access`, { token: a.restorerToken }))).json.upload).toBe(true)

    config.backup.sysAdmins = ['restorer@up-body.test']   // the platform's, though not this org's Administrator
    expect((await upload(a.orgId, a.restorerToken)).status).toBe(200)
    config.backup.sysAdmins = ['admin@up-body.test']
    expect((await upload(a.orgId, a.adminToken)).status).toBe(200)
    expect((await call(`/org/${a.orgId}/backup/access`, { token: a.adminToken })).json.upload).toBe(true)
  })

  it('a file that is already there is not inspected or restored either, whatever the request calls it', async () => {
    const a = await orgWithRestorer('up-round')
    const b = await orgWithRestorer('up-round-b')
    config.backup.sysAdmins = []
    const { absolutePath, run } = await bundleOf(a.orgId)
    const path = craft(absolutePath, a.orgId, 'old.ndjson.zst', () => {})
    const root = bundleDir(a.orgId)
    // The same file where the server keeps its own, and beside a move's: neither name makes it the server's.
    for (const dir of ['safety', 'moves']) mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, 'lgr-up-round-full-2026-09-09.ndjson.zst'), readFileSync(join(root, path)))
    writeFileSync(join(root, 'safety', 'copy.ndjson.zst'), readFileSync(join(root, path)))
    // The server's own bytes, uploaded: still an upload.
    writeFileSync(join(root, 'uploads', 'same.ndjson.zst'), readFileSync(absolutePath))
    writeFileSync(join(root, 'moves', 'same.ndjson.zst'), readFileSync(absolutePath))
    const before = await RestoreRun.countDocuments({ orgId: a.orgId })

    const ways: Record<string, unknown>[] = [
      { type: 'upload', path }, { type: 'path', path }, { type: 'anything', path },
      { type: 'path', path: join(root, path) }, { type: 'path', path: './safety/../uploads/old.ndjson.zst' },
      { type: 'path', path: 'lgr-up-round-full-2026-09-09.ndjson.zst' }, { type: 'path', path: 'safety/copy.ndjson.zst' },
      { type: 'path', path: 'uploads/same.ndjson.zst' }, { type: 'path', path: 'moves/same.ndjson.zst' },
    ]
    for (const source of ways) {
      expect([source, told(await inspect(a.orgId, a.restorerToken, source))]).toEqual([source, REFUSED])
      expect([source, told(await apply(a.orgId, a.restorerToken, source, objectId()))]).toEqual([source, REFUSED])
    }
    // An inspection the administrator made of it admits nobody else to the apply.
    config.backup.sysAdmins = ['admin@up-round.test']
    const theirs = await inspect(a.orgId, a.adminToken, { type: 'upload', path })
    expect(theirs.status).toBe(200)
    expect(told(await apply(a.orgId, a.restorerToken, { type: 'upload', path }, String(theirs.json._id)))).toEqual(REFUSED)
    expect((await apply(a.orgId, a.adminToken, { type: 'upload', path }, String(theirs.json._id))).status).toBe(200)
    config.backup.sysAdmins = []

    // Another organisation's file, and its run, are refused as before.
    const foreign = await inspect(b.orgId, b.restorerToken, { type: 'path', path: join(root, path) })
    expect([foreign.status, foreign.json.detail]).toEqual([422, expect.stringContaining('outside this organisation')])
    expect((await inspect(b.orgId, b.restorerToken, { type: 'run', runId: String(run._id) })).status).toBe(422)
    expect(await RestoreRun.countDocuments({ orgId: a.orgId })).toBe(before + 2)
  })

  it('what this server made is restored as before: a night\'s, by its run or its path, and a safety copy', async () => {
    const a = await orgWithRestorer('up-own')
    config.backup.sysAdmins = []
    const lost = await createTestContact(a.org._id as Types.ObjectId, { companyName: 'Изтрит' } as any)
    const { run } = await bundleOf(a.orgId)
    await Contact.deleteOne({ _id: lost._id }).exec()
    const byRun = { type: 'run', runId: String(run._id) }
    const first = await inspect(a.orgId, a.restorerToken, byRun)
    expect(first.status).toBe(200)
    const applied = await apply(a.orgId, a.restorerToken, byRun, String(first.json._id))
    expect([applied.status, applied.json.status]).toEqual([200, 'completed'])
    expect(await Contact.countDocuments({ _id: lost._id })).toBe(1)
    expect((await inspect(a.orgId, a.restorerToken, { type: 'path', path: run.filename })).status).toBe(200)
    const safety = { type: 'path', path: join('safety', applied.json.safetyFilename) }
    const second = await inspect(a.orgId, a.restorerToken, safety)
    expect(second.status).toBe(200)
    expect((await apply(a.orgId, a.restorerToken, safety, String(second.json._id))).status).toBe(200)
  })
})
