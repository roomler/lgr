import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Types } from 'mongoose'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact } from '../helpers/factories'
import { config } from 'config'
import { BackupRun, Code, Contact, EmailLog, Identity, Invite, OAuthHandoff, Role, User } from 'db/models'
import { inviteDao } from 'services/dao/invite.dao'
import { register, activateMembership } from 'services/biz/auth.service'
import { requestPasswordReset } from 'services/biz/identity/account.service'
import { mailInvite } from 'services/biz/invite-email.service'
import { openMailbox } from '../helpers/mailbox'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { inspectBundle, applyRestore } from 'services/biz/backup/backup-restore.service'
import { bundleDir, iterateBundleLines, readBundlePlain } from 'services/biz/backup/backup-bundle.service'
import { login } from 'services/biz/auth.service'
import { hashActivationCode } from 'services/dao/code.dao'
import { mongoose } from 'db/connection'

/**
 * Multi-org sign-in: the PEOPLE are in the backups.
 *
 * `Identity` is global (no `orgId`), so the per-org bundles used to leave it out. While every
 * `User` still carried its legacy password copy that did not matter. Once those copies are removed
 * (Release D), a bundle without its people restores memberships that nobody can sign in to. So
 * each org's bundle carries the people its users point at, and a restore puts back only the
 * missing ones: never deleting, never changing, never remapping a person who exists, because the
 * same person belongs to orgs the restore is not about.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock): failures are caught with
 * try/catch.
 */

let TMP = ''

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-people-'))
  config.upload.dir = TMP
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

afterEach(async () => {
  await clearCollections()
}, 30_000)

const DAY = '2026-10-07'
const PASSWORD = 'correct horse battery'

async function org(slug: string) {
  const o = await createTestOrg({ slug } as any)
  const orgId = String(o._id as Types.ObjectId)
  // The operator acting in the restore: an ordinary, unlinked admin.
  const admin = await createTestUser(o._id as Types.ObjectId, { email: `${slug}-admin@people.test`, role: 'admin' } as any)
  return { org: o, orgId, actor: { userId: String(admin._id), email: `${slug}-admin@people.test` } }
}

/** A person with a password of their own, a member of every org given. */
async function person(email: string, orgIds: string[]) {
  const identity: any = await Identity.create({
    email,
    password: await Bun.password.hash(PASSWORD),
    passwordSetBy: 'self',
    emailVerified: true,
    firstName: 'Ana',
    lastName: 'Petrova',
  })
  const members: any[] = []
  for (const orgId of orgIds) {
    members.push(await createTestUser(orgId as any, { email, identityId: identity._id, role: 'manager' } as any))
  }
  return { identity, members }
}

async function bundleOf(orgId: string) {
  const outcome = await runBackupForOrg(orgId, DAY, { kind: 'full' })
  expect(outcome?.status).toBe('completed')
  const run: any = await BackupRun.findOne({ orgId, date: DAY }).lean().exec()
  return { run, absolutePath: join(bundleDir(orgId), run.filename) }
}

/** The documents of one section of a bundle, parsed. */
async function section(absolutePath: string, name: string): Promise<any[]> {
  const out: any[] = []
  let current = ''
  for (const line of iterateBundleLines(await readBundlePlain(absolutePath))) {
    if (line.startsWith('{"$collection":')) { current = JSON.parse(line).$collection; continue }
    if (current === name) out.push(JSON.parse(line))
  }
  return out
}

const passwordOf = async (id: unknown) => ((await Identity.findById(id).select('+password').lean().exec()) as any)?.password

describe('the bundle carries its people', () => {
  it('includes the people its memberships point at, with their password, and nobody else', async () => {
    const a = await org('people-a')
    const b = await org('people-b')
    const ana = await person('ana@people.test', [a.orgId])
    await person('boris@people.test', [b.orgId])

    const { run, absolutePath } = await bundleOf(a.orgId)
    expect(run.collections.find((c: any) => c.name === 'Identity')?.count).toBe(1)

    const people = await section(absolutePath, 'Identity')
    expect(people.map(p => p.email)).toEqual(['ana@people.test'])
    // `password` is `select: false` on the model; a backup that honoured that would restore people
    // who cannot sign in.
    expect(people[0].password).toBe(await passwordOf(ana.identity._id))
  })

  it('carries a person who works in two orgs in both orgs\' bundles', async () => {
    const a = await org('both-a')
    const b = await org('both-b')
    await person('mila@people.test', [a.orgId, b.orgId])

    for (const o of [a, b]) {
      const { absolutePath } = await bundleOf(o.orgId)
      expect((await section(absolutePath, 'Identity')).map(p => p.email)).toEqual(['mila@people.test'])
    }
  })

  it('has no people section when no membership is linked to a person', async () => {
    const a = await org('nobody-a')
    const { run } = await bundleOf(a.orgId)
    expect(run.collections.some((c: any) => c.name === 'Identity')).toBe(false)
  })
})

describe('a restore puts back missing people, and never touches present ones', () => {
  it('brings back a lost person, who can then sign in with their own password', async () => {
    const a = await org('lost-a')
    const ana = await person('ana.lost@people.test', [a.orgId])
    const { run } = await bundleOf(a.orgId)

    await Identity.deleteOne({ _id: ana.identity._id }).exec()

    const inspection: any = await inspectBundle(a.orgId, { type: 'run', runId: String(run._id) }, a.actor)
    const row = inspection.collections.find((c: any) => c.name === 'Identity')
    expect(row).toMatchObject({ inBundle: 1, inLive: 0, missing: 1 })
    expect(await Identity.countDocuments({ _id: ana.identity._id })).toBe(0) // Inspect writes nothing

    const applied: any = await applyRestore(a.orgId, { type: 'run', runId: String(run._id) }, {
      mode: 'merge', inspectionId: String(inspection._id), actor: a.actor,
    })
    expect(applied.status).toBe('completed')
    expect(applied.collections.find((c: any) => c.name === 'Identity')).toMatchObject({ inserted: 1, deleted: 0 })

    // The same person, under the same id, with the same password...
    expect(await Bun.password.verify(PASSWORD, String(await passwordOf(ana.identity._id)))).toBe(true)
    // ...and no session from before they were lost: a token carrying the old version is dead.
    expect(((await Identity.findById(ana.identity._id).lean().exec()) as any).tokenVersion).toBe(1)
    const signedIn = await login({ username: 'ana.lost@people.test', password: PASSWORD })
    expect(signedIn.kind).toBe('session')
    if (signedIn.kind === 'session') expect(String(signedIn.org._id)).toBe(a.orgId)
  })

  it('Replace leaves a live person exactly as they are now, and their other orgs alone', async () => {
    const a = await org('keep-a')
    const b = await org('keep-b')
    const mila = await person('mila.keep@people.test', [a.orgId, b.orgId])
    const { run } = await bundleOf(a.orgId)

    // After the backup the person changed their password, which ended their old sessions.
    const changed = await Bun.password.hash('a newer passphrase')
    await Identity.updateOne({ _id: mila.identity._id }, { $set: { password: changed }, $inc: { tokenVersion: 1 } }).exec()

    const inspection: any = await inspectBundle(a.orgId, { type: 'run', runId: String(run._id) }, a.actor)
    const applied: any = await applyRestore(a.orgId, { type: 'run', runId: String(run._id) }, {
      mode: 'replace', confirmSlug: 'keep-a', inspectionId: String(inspection._id), actor: a.actor,
    })
    expect(applied.status).toBe('completed')

    const live: any = await Identity.findById(mila.identity._id).select('+password').lean().exec()
    expect(live.password).toBe(changed) // not the bundle's older hash
    expect(live.tokenVersion).toBe(1) // sessions the change ended stay ended
    expect(await User.countDocuments({ identityId: mila.identity._id, orgId: b.orgId })).toBe(1)
    expect(await User.countDocuments({ identityId: mila.identity._id, orgId: a.orgId })).toBe(1)
  })

  it('a remapped copy keeps its people: the copied memberships belong to the same person', async () => {
    const target = await org('remap-target')
    const origin = await org('remap-origin')
    const vera = await person('vera@people.test', [origin.orgId])
    const { absolutePath } = await bundleOf(origin.orgId)

    // Staged under the target's own backup directory, as an uploaded bundle would be.
    const { mkdirSync, copyFileSync } = await import('node:fs')
    const staged = join(bundleDir(target.orgId), 'uploads', 'from-origin.ndjson.zst')
    mkdirSync(join(bundleDir(target.orgId), 'uploads'), { recursive: true })
    copyFileSync(absolutePath, staged)

    const peopleBefore = await Identity.countDocuments({})
    const inspection: any = await inspectBundle(target.orgId, { type: 'path', path: staged }, target.actor)
    const applied: any = await applyRestore(target.orgId, { type: 'path', path: staged }, {
      mode: 'merge', remap: true, inspectionId: String(inspection._id), actor: target.actor,
    })
    expect(applied.status).toBe('completed')

    // No second record of the person was made...
    expect(await Identity.countDocuments({})).toBe(peopleBefore)
    // ...and the membership copied into the target is hers, under a new membership id.
    const copied: any = await User.findOne({ orgId: target.orgId, identityId: vera.identity._id }).lean().exec()
    expect(copied).toBeTruthy()
    expect(String(copied._id)).not.toBe(String(vera.members[0]._id))
  })

  it('refuses to make a second record of someone who now exists under another one', async () => {
    const a = await org('dup-a')
    const old = await person('iva@people.test', [a.orgId])
    const { run } = await bundleOf(a.orgId)

    // The person was removed and came back as a new record with the same address.
    await Identity.deleteOne({ _id: old.identity._id }).exec()
    const again: any = await Identity.create({ email: 'iva@people.test', firstName: 'Iva', lastName: 'Ivanova' })

    const inspection: any = await inspectBundle(a.orgId, { type: 'run', runId: String(run._id) }, a.actor)
    const applied: any = await applyRestore(a.orgId, { type: 'run', runId: String(run._id) }, {
      mode: 'merge', inspectionId: String(inspection._id), actor: a.actor,
    })
    expect(applied.status).toBe('completed')
    expect(await Identity.countDocuments({ email: 'iva@people.test' })).toBe(1)
    expect(await Identity.countDocuments({ _id: again._id })).toBe(1)
    expect(applied.warnings.some((w: string) => /need relinking/.test(w))).toBe(true)
  })

  it('a restore that fails part-way removes the people it added, and nobody else', async () => {
    const a = await org('undo-a')
    const b = await org('undo-b')
    const ana = await person('ana.undo@people.test', [a.orgId])
    const boris = await person('boris.undo@people.test', [b.orgId])
    await createTestContact(a.org._id as Types.ObjectId, { companyName: 'Изтрит' } as any)
    const { run } = await bundleOf(a.orgId)

    await Identity.deleteOne({ _id: ana.identity._id }).exec()
    await Contact.deleteMany({ orgId: a.orgId }).exec()

    // People are restored first; then the contacts' insert fails, once, the way a full disk
    // would. The rollback's own re-insert goes through.
    const collection: any = Contact.collection
    const original = collection.insertMany
    let calls = 0
    collection.insertMany = function (this: any, ...args: any[]) {
      if (calls++ === 0) throw new Error('simulated: no space left on device')
      return original.apply(this, args)
    }

    const inspection: any = await inspectBundle(a.orgId, { type: 'run', runId: String(run._id) }, a.actor)
    let caught: any = null
    try {
      await applyRestore(a.orgId, { type: 'run', runId: String(run._id) }, {
        mode: 'merge', inspectionId: String(inspection._id), actor: a.actor,
      })
    } catch (e: any) {
      caught = e
    } finally {
      collection.insertMany = original
    }

    expect(caught?.rolledBack).toBe(true)
    expect(String(caught?.rollbackDetail)).toContain('Identity: 1 added by this restore removed')
    // Back to how it was before the restore: Ana still absent, Boris (another org) untouched.
    expect(await Identity.countDocuments({ _id: ana.identity._id })).toBe(0)
    expect(await Identity.countDocuments({ _id: boris.identity._id })).toBe(1)
  })
})

/**
 * A bundle as `mutate` leaves its sections, re-sealed so that it verifies (its manifest's counts and checksums agree with
 * it), placed in the org's uploads as `POST /upload` would: anyone can write one. Returns the path a restore names.
 */
function forged(fromPath: string, orgId: string, name: string, mutate: (sections: Map<string, any[]>) => void): string {
  const lines = zstdDecompressSync(readFileSync(fromPath)).toString('utf8').split('\n').filter(Boolean)
  const header = JSON.parse(lines[0]!)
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
 * #1411: an operator's restore inserts a missing person with their password, provider links and proven address only from
 * a bundle THIS server made (its SHA-256 is one this install recorded). An uploaded bundle verifies against its own
 * manifest whoever wrote it, so a forged one would put in a person at someone's address, proven, with a password its
 * author knows: a pre-account takeover. From such a bundle the person comes in with no credential and the address
 * unproven, and proves it (a reset, a provider) before anyone signs in as them.
 */
describe('#1411: a person comes back with credentials only from a bundle this server made', () => {
  it('a forged upload puts its person in with no password, no provider link and the address unproven', async () => {
    const a = await org('forged-a')
    await person('ana.forged@people.test', [a.orgId])
    const { absolutePath } = await bundleOf(a.orgId)
    const planted = new mongoose.Types.ObjectId()
    const path = forged(absolutePath, a.orgId, 'forged.ndjson.zst', sections => {
      const people = sections.get('Identity')!
      sections.set('Identity', [...people, {
        ...people[0], _id: String(planted), email: 'lena.forged@people.test', emailVerified: true, emailVerifiedAt: new Date().toISOString(),
        passwordSetBy: 'self', oauthProviders: [{ provider: 'google', providerId: 'g-mallory', verified: true, linkedAt: new Date().toISOString() }],
      }])
    })

    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.warnings.join(' ')).toContain('this server did not make this bundle')
    // #1411 (mend 4, finding 3): the operator sees whom it lets in: one person (Ana is live), by address, before the apply.
    expect(inspection.admits).toEqual({ people: 1, addresses: ['lena.forged@people.test'], roles: [], changedRoles: [] })
    expect(inspection.warnings.join(' ')).toContain('restoring it adds 1 people')
    expect(inspection.warnings.join(' ')).not.toContain('lena.forged@people.test')
    const applied: any = await applyRestore(a.orgId, { type: 'path', path }, { mode: 'merge', inspectionId: String(inspection._id), actor: a.actor })
    expect(applied.status).toBe('completed')
    expect(applied.warnings.join(' ')).toContain('this server did not make this bundle')
    expect(applied.admits).toEqual({ people: 1, addresses: ['lena.forged@people.test'], roles: [], changedRoles: [] })

    const lena: any = await Identity.findById(planted).select('+password').lean().exec()
    expect([lena.email, lena.password, lena.passwordSetBy, lena.emailVerified, lena.emailVerifiedAt, lena.oauthProviders])
      .toEqual(['lena.forged@people.test', undefined, undefined, false, undefined, []])
    let refused = ''
    try { await login({ username: 'lena.forged@people.test', password: PASSWORD }) } catch (e: any) { refused = String(e?.code) }
    expect(refused).toBe('invalid_credentials')
  })

  /**
   * #1411 (mend 2): the membership rows of such a bundle are credentials too. Written as they stood, a row of the bundle's
   * org naming a LIVE person (Lena, of another org) with its writer's provider link signed the writer in as Lena through
   * the org-slug OAuth path, and `/auth/switch` carried that session into every org of hers.
   */
  it('a forged membership naming a live person comes in with no person and no credential; its activation codes are not written', async () => {
    const a = await org('forged-member-a')
    await person('ana.member@people.test', [a.orgId])
    const b = await org('forged-member-b')
    const lena = await person('lena.member@people.test', [b.orgId])
    const { absolutePath } = await bundleOf(a.orgId)
    const onLena = new mongoose.Types.ObjectId()
    const onNewcomer = new mongoose.Types.ObjectId()
    const newcomer = new mongoose.Types.ObjectId()
    const code = 'z'.repeat(43)
    const path = forged(absolutePath, a.orgId, 'forged-member.ndjson.zst', sections => {
      const users = sections.get('User')!
      const people = sections.get('Identity')!
      sections.set('Identity', [...people, { ...people[0], _id: String(newcomer), email: 'newcomer.member@people.test' }])
      sections.set('User', [
        ...users,
        { ...users[0], _id: String(onLena), username: 'planted', email: 'planted@evil.test', identityId: String(lena.identity._id), password: 'a-hash-mallory-knows', oauthProviders: [{ provider: 'google', providerId: 'g-mallory' }] },
        { ...users[0], _id: String(onNewcomer), username: 'newcomer', email: 'newcomer.member@people.test', identityId: String(newcomer), oauthProviders: [{ provider: 'google', providerId: 'g-newcomer' }] },
      ])
      sections.set('Code', [{ _id: String(new mongoose.Types.ObjectId()), userId: String(onLena), orgId: a.orgId, token: code, type: 'user_activation', validTo: new Date(Date.now() + 3_600_000).toISOString(), email: 'lena.member@people.test' }])
    })

    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.warnings.join(' ')).toContain('its memberships come without passwords or provider links')
    const applied: any = await applyRestore(a.orgId, { type: 'path', path }, { mode: 'merge', inspectionId: String(inspection._id), actor: a.actor })
    expect(applied.status).toBe('completed')
    expect(applied.warnings.join(' ')).toContain('1 memberships of this bundle name a person who is already on this server')

    const planted: any = await User.findById(onLena).select('+password').lean().exec()
    expect([planted.identityId, planted.password, planted.oauthProviders]).toEqual([undefined, undefined, []])
    // A person this restore adds (with no credential of their own) keeps the membership the bundle gives them.
    const theirs: any = await User.findById(onNewcomer).lean().exec()
    expect([String(theirs.identityId), theirs.oauthProviders]).toEqual([String(newcomer), []])
    // An activation code is in no bundle since mend 3, and an older bundle's are operational records, never restored.
    expect(await Code.countDocuments({ userId: onLena })).toBe(0)
    expect(applied.warnings.join(' ')).toContain('Code: 1 documents in the bundle are operational records and were not restored')
  })

  /**
   * #1411 (mend 3, F5): an invitation is a credential (it admits a person to the org, with a role), so one from a bundle
   * this server did not make is the writer's word: none is written, and a `join` record (who accepted it and was adopted)
   * goes with its row. The roles come in as they are: a role reaches only this org.
   */
  it('a forged bundle\'s invitations and their join records are not restored; its roles are, as they are', async () => {
    const a = await org('forged-invite-a')
    await person('ana.invite@people.test', [a.orgId])
    const live: any = await inviteDao.createInvite({ orgId: a.orgId, inviterId: a.actor.userId, targetEmail: 'kept@people.test' } as any)
    const { absolutePath } = await bundleOf(a.orgId)
    const planted = String(new mongoose.Types.ObjectId())
    const joined = String(new mongoose.Types.ObjectId())
    const shadowRole = String(new mongoose.Types.ObjectId())
    const path = forged(absolutePath, a.orgId, 'forged-invite.ndjson.zst', sections => {
      const roles = sections.get('Role')!
      sections.set('Role', [...roles, { ...roles[0], _id: shadowRole, name: 'Shadow', isBuiltin: false, templateKey: undefined, all: true }])
      sections.set('Invite', [
        ...(sections.get('Invite') ?? []),
        { _id: planted, orgId: a.orgId, code: 'planted-code-of-the-writer', targetEmail: 'mallory@evil.test', assignRoleId: shadowRole, status: 'active', useCount: 0, maxUses: 1, inviterId: a.actor.userId, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
        { _id: joined, orgId: a.orgId, code: 'joined-code', targetEmail: 'lena@people.test', status: 'exhausted', useCount: 1, origin: 'node', inviterId: a.actor.userId, join: { identityId: String(new mongoose.Types.ObjectId()), acceptedAt: new Date().toISOString(), state: 'joined', addressProvenAt: new Date().toISOString() } },
      ])
    })
    await Invite.deleteOne({ _id: live._id }).exec()

    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.warnings.join(' ')).toContain('its invitations, desktop keys and enrolment codes are not restored')
    // #1411 (mend 4, finding 3): the role it adds is named before the apply, so the operator sees what it admits.
    expect(inspection.admits).toEqual({ people: 0, addresses: [], roles: [{ id: shadowRole, name: 'Shadow' }], changedRoles: [] })
    expect(inspection.warnings.join(' ')).toContain('1 roles (Shadow)')
    for (const mode of ['merge', 'replace'] as const) {
      const fresh: any = mode === 'merge' ? inspection : await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
      const applied: any = await applyRestore(a.orgId, { type: 'path', path }, {
        mode, inspectionId: String(fresh._id), actor: a.actor, ...(mode === 'replace' ? { confirmSlug: 'forged-invite-a' } : {}),
      } as any)
      expect([mode, applied.status]).toEqual([mode, 'completed'])
      // Neither the planted invitation, nor the join record, nor the bundle's copy of the real one (whose code is withheld).
      expect([mode, await Invite.countDocuments({ orgId: a.orgId })]).toEqual([mode, 0])
      expect(await Invite.countDocuments({ code: 'planted-code-of-the-writer' })).toBe(0)
      expect(await Invite.countDocuments({ 'join.state': 'joined' })).toBe(0)
      expect(applied.collections.find((c: any) => c.name === 'Invite')).toMatchObject({ inserted: 0 })
      // The role, as the bundle has it: it reaches only this org, and holds nobody the bundle could link.
      expect(await Role.countDocuments({ _id: shadowRole, orgId: a.orgId })).toBe(1)
    }
  })

  /**
   * #1411 (mend 3, F1; the review's probe A): an org's administrator downloads the org's backup. It held a waiting member's
   * activation code (`Code.token`, in plain text), which proved lena@x with a password the administrator chose, and every
   * invitation's code. No bundle holds a one-time code or token any more: not the activation's (its row is hashed and is no
   * org data), not a sign-in hand-off's, not an invitation's (withheld), not one in the mail log (logged without it).
   */
  it('probe A: an org\'s bundle holds no activation code, invitation code, hand-off or mailed link, and none activates anyone', async () => {
    const mailbox = openMailbox()
    try {
      const e = await org('probe-a-e')
      await person('mallory.admin@people.test', [e.orgId])
      const lena = 'lena.probe@x.test'
      const pinned: any = await inviteDao.createInvite({ orgId: e.orgId, inviterId: e.actor.userId, targetEmail: lena } as any)
      const open: any = await inviteDao.createInvite({ orgId: e.orgId, inviterId: e.actor.userId, maxUses: 5 } as any)
      await mailInvite(pinned, e.org as any, 'Mallory')
      const reg: any = await register({ orgName: '', orgSlug: '', email: lena, username: 'lena-probe', password: 'mallory-chose-this-one', firstName: 'Lena', lastName: 'L', inviteCode: pinned.code } as any)
      const code = mailbox.activationCode(reg.user._id)!
      expect(code).toHaveLength(43)
      await requestPasswordReset('mallory.admin@people.test')
      const reset = (mailbox.html(mailbox.sent.at(-1)).match(/reset-password#token=([A-Za-z0-9_%-]+)/) ?? [])[1]
      expect(reset).toBeTruthy()
      const handoff = 'h'.repeat(43)
      await OAuthHandoff.create({ codeHash: createHash('sha256').update(handoff).digest('hex'), userId: reg.user._id, orgId: e.orgId, payload: { token: 'a-session' }, expiresAt: new Date(Date.now() + 60_000) } as any)
      // A mail logged before mend 3, its body with the invitation's link in it.
      await EmailLog.create({ orgId: e.orgId, from: 'lgr@test', to: lena, subject: 'old', body: `<a href="https://lgrai.app/invite/${open.code}">Join</a>`, status: 'sent' } as any)

      const { absolutePath } = await bundleOf(e.orgId)
      const plain = (await readBundlePlain(absolutePath)).toString('utf8')
      const sections = plain.split('\n').filter(l => l.startsWith('{"$collection":')).map(l => JSON.parse(l).$collection)
      expect(sections).not.toContain('Code')
      expect(sections).not.toContain('OAuthHandoff')
      for (const secret of [code, hashActivationCode(code), pinned.code, open.code, decodeURIComponent(reset!), handoff]) {
        expect(plain.includes(secret)).toBe(false)
      }
      expect((await section(absolutePath, 'Invite')).every((i: any) => /^withheld-[0-9a-f]{32}$/.test(i.code))).toBe(true)
      const logged = await section(absolutePath, 'EmailLog')
      expect(logged.length).toBeGreaterThanOrEqual(3)
      expect(logged.every((m: any) => !/\/invite\/[A-Za-z0-9_-]|activate#userId=|reset-password#token=/.test(String(m.body)))).toBe(true)
      expect(logged.some((m: any) => String(m.body).includes('[one-time link withheld]'))).toBe(true)
      // The live mail log keeps the text of every mail sent since, never its link.
      const live = await EmailLog.find({ to: { $in: [lena, 'mallory.admin@people.test'] } }).lean().exec()
      expect(live.filter((m: any) => m.subject !== 'old').every((m: any) => !String(m.body).includes(code) && !String(m.body).includes(pinned.code))).toBe(true)

      // Every string of 43 base64url characters in the bundle, tried as the activation code: none activates Lena.
      const candidates = new Set(plain.match(/[A-Za-z0-9_-]{43}/g) ?? [])
      for (const c of candidates) expect(await activateMembership(String(reg.user._id), c, 'mallory-new-password')).toBeNull()
      // Her own link still does.
      expect(await activateMembership(String(reg.user._id), code, 'lena-chose-her-own')).not.toBeNull()
    } finally {
      mailbox.close()
    }
  })

  it('a forged bundle with a row of another organisation is refused before a single write', async () => {
    const a = await org('forged-foreign-a')
    await person('ana.foreign@people.test', [a.orgId])
    const b = await org('forged-foreign-b')
    const { absolutePath } = await bundleOf(a.orgId)
    const path = forged(absolutePath, a.orgId, 'forged-foreign.ndjson.zst', sections => {
      const users = sections.get('User')!
      sections.set('User', [...users, { ...users[0], _id: String(new mongoose.Types.ObjectId()), username: 'intruder', email: 'intruder@evil.test', orgId: b.orgId }])
    })
    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.warnings.join(' ')).toContain('1 User rows in this bundle do not belong to this organisation')
    let refused = ''
    try {
      await applyRestore(a.orgId, { type: 'path', path }, { mode: 'merge', inspectionId: String(inspection._id), actor: a.actor })
    } catch (e: any) {
      refused = String(e?.message)
    }
    expect(refused).toContain('this server did not make this bundle, so it restores none of them')
    expect(await User.countDocuments({ email: 'intruder@evil.test' })).toBe(0)
  })

  it('this server\'s own bundle, uploaded again, brings a lost person back with their password', async () => {
    const a = await org('own-upload-a')
    const ana = await person('ana.own@people.test', [a.orgId])
    const { absolutePath } = await bundleOf(a.orgId)
    const dir = join(bundleDir(a.orgId), 'uploads')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'own.ndjson.zst'), readFileSync(absolutePath))
    await Identity.deleteOne({ _id: ana.identity._id }).exec()

    const path = join('uploads', 'own.ndjson.zst')
    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.warnings.join(' ')).not.toContain('this server did not make this bundle')
    const applied: any = await applyRestore(a.orgId, { type: 'path', path }, { mode: 'merge', inspectionId: String(inspection._id), actor: a.actor })
    expect(applied.status).toBe('completed')
    expect(await Bun.password.verify(PASSWORD, String(await passwordOf(ana.identity._id)))).toBe(true)
    expect(((await Identity.findById(ana.identity._id).lean().exec()) as any).emailVerified).toBe(true)
  })
})

/**
 * #1411 (mend 5, N6): a bundle this server did not make never changes a LIVE membership row: not its role, not its status,
 * not its person, by a merge or by a replace (`restore-bounds.ts#liveMembershipsKept`; the restore writes such a bundle's
 * `User` section as a merge). Before, a row of the bundle with a live membership's id and its person was "allowed" and a
 * replace wrote the bundle's role and status onto it. And the inspection names the live roles the bundle holds otherwise
 * (`admits.changedRoles`): a replace rewrites those for every member holding one.
 */
describe('#1411 mend 5 (N6): an untrusted restore leaves every live membership as it is', () => {
  it('a forged bundle that switches a member off, raises another\'s role and rewrites a live role changes no live row', async () => {
    const a = await org('n6-forged')
    const ana = await person('ana.n6@people.test', [a.orgId])
    const boris = await person('boris.n6@people.test', [a.orgId])
    const { absolutePath } = await bundleOf(a.orgId)
    // A member who joined after the bundle: a replace of the bundle's memberships would delete them.
    const late = await person('late.n6@people.test', [a.orgId])
    const adminRole: any = await Role.findOne({ orgId: a.orgId, templateKey: 'admin' }).lean().exec()
    const anaRow = String(ana.members[0]._id)
    const borisRow = String(boris.members[0]._id)
    const before = async () => (await User.find({ orgId: a.orgId }).select('+password').sort({ _id: 1 }).lean().exec())
      .map((u: any) => JSON.stringify({ ...u, updatedAt: undefined }))
    const live = await before()
    const rewritten = String(ana.members[0].roleId ?? '')
    const path = forged(absolutePath, a.orgId, 'n6.ndjson.zst', sections => {
      sections.set('User', sections.get('User')!.map(u =>
        String(u._id) === anaRow ? { ...u, roleId: String(adminRole._id), position: 'Owner now' }
          : String(u._id) === borisRow ? { ...u, isActive: false, deactivatedAt: new Date().toISOString() }
            : u))
      sections.set('Role', sections.get('Role')!.map(r => (String(r._id) === rewritten ? { ...r, all: true, name: 'Everything' } : r)))
    })

    // An Administrator left since: the row counts it, and what the role lets its members do is the same (#1835).
    expect((await Role.updateMany({ _id: { $ne: rewritten } }, { $inc: { adminChanges: 1 } })).modifiedCount).toBeGreaterThan(0)
    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.admits.changedRoles).toEqual([{ id: rewritten, name: 'Everything' }])
    expect(inspection.warnings.join(' ')).toContain('a replace rewrites 1 of its roles (Everything)')
    for (const mode of ['merge', 'replace'] as const) {
      const fresh: any = mode === 'merge' ? inspection : await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
      const applied: any = await applyRestore(a.orgId, { type: 'path', path }, {
        mode, inspectionId: String(fresh._id), actor: a.actor, ...(mode === 'replace' ? { confirmSlug: 'n6-forged' } : {}),
      } as any)
      expect([mode, applied.status]).toEqual([mode, 'completed'])
      expect(applied.warnings.join(' ')).toContain('memberships of this bundle are live in this organisation and were left exactly as they are')
      expect([mode, await before()]).toEqual([mode, live])
      expect(await User.exists({ _id: late.members[0]._id, isActive: true })).toBeTruthy()
    }
  })

  it('this server\'s own bundle still restores its memberships whole, a replace included', async () => {
    const a = await org('n6-own')
    const ana = await person('ana.n6own@people.test', [a.orgId])
    const { absolutePath } = await bundleOf(a.orgId)
    const dir = join(bundleDir(a.orgId), 'uploads')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'n6-own.ndjson.zst'), readFileSync(absolutePath))
    // After the backup an administrator changed Ana's membership; the operator restores the org as it was.
    await User.updateOne({ _id: ana.members[0]._id }, { $set: { position: 'Changed after the backup', isActive: false } }).exec()

    const path = join('uploads', 'n6-own.ndjson.zst')
    const inspection: any = await inspectBundle(a.orgId, { type: 'path', path }, a.actor)
    expect(inspection.warnings.join(' ')).not.toContain('this server did not make this bundle')
    const applied: any = await applyRestore(a.orgId, { type: 'path', path }, {
      mode: 'replace', inspectionId: String(inspection._id), actor: a.actor, confirmSlug: 'n6-own',
    } as any)
    expect(applied.status).toBe('completed')
    const row: any = await User.findById(ana.members[0]._id).lean().exec()
    expect([row.position ?? null, row.isActive]).toEqual([ana.members[0].position ?? null, true])
  })
})
