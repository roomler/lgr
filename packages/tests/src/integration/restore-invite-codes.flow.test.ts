import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'crypto'
import { config } from 'config'
import { setupTestDB, teardownTestDB } from '../setup'
import { createApiApp } from '../../../api/src/api.js'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { BackupRun, Identity, Invite, User } from 'db/models'
import { inviteDao } from 'services/dao/invite.dao'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { inspectBundle, applyRestore } from 'services/biz/backup/backup-restore.service'
import { bundleDir, iterateBundleLines, readBundlePlain, withheldInviteCode } from 'services/biz/backup/backup-bundle.service'

/**
 * #1411, mend 4 (review 3's probe F): a restore brought back an invitation whose code was the bundle's stand-in.
 *
 * A bundle holds no invitation's code, only a stand-in (`withheld-…`, derived from the code), and the stand-in is in
 * every copy of the bundle. A TRUSTED restore (this server's own bundle) wrote the row as the bundle held it, so the
 * stand-in became the invitation's code, and whoever held the file (a former administrator, a leaked copy) joined the
 * org by it. Now every restore gives each restored invitation a fresh random code (a live one keeps its own), no lookup
 * finds an invitation by a stand-in, and the administrator's list never shows one.
 */

let app: Elysia
let TMP = ''
const OWN = `own-password-${randomUUID()}`
const next = (p: string) => `${p}-${randomBytes(3).toString('hex')}`

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  return { status: res.status, body: (await res.json().catch(() => null)) as any }
}

beforeAll(async () => {
  await setupTestDB()
  TMP = mkdtempSync(join(tmpdir(), 'lgr-invite-codes-'))
  config.upload.dir = TMP
  app = new Elysia().use(createApiApp()) as any
}, 120_000)

afterAll(async () => {
  await teardownTestDB()
  if (TMP) rmSync(TMP, { recursive: true, force: true })
}, 60_000)

/** A person with a proven address and a password of their own, a member of `orgId` (an administrator), signed in. */
async function signedIn(orgId: unknown, label: string) {
  const email = `${next(label)}@codes.test`
  const identity: any = await Identity.create({
    email, password: await Bun.password.hash(OWN), passwordSetBy: 'self', emailVerified: true, isActive: true, firstName: 'S', lastName: 'T',
  })
  const member: any = await createTestUser(orgId as any, { email, identityId: identity._id, role: 'admin' } as any)
  const res = await call('POST', '/api/auth/login', { username: email, password: OWN })
  expect(res.status).toBe(200)
  return { identity, member, token: res.body.token as string }
}

/** The org's own backup run, and the invitation's stand-in as the bundle holds it. */
async function backedUp(orgId: string, date: string) {
  const outcome = await runBackupForOrg(orgId, date, { kind: 'full' })
  expect(outcome?.status).toBe('completed')
  const run: any = await BackupRun.findOne({ orgId }).sort({ createdAt: -1 }).lean().exec()
  const codes: string[] = []
  let cur = ''
  for (const line of iterateBundleLines(await readBundlePlain(`${bundleDir(orgId)}/${run.filename}`))) {
    if (line.startsWith('{"$collection":')) {
      cur = JSON.parse(line).$collection
      continue
    }
    if (cur === 'Invite') codes.push(JSON.parse(line).code)
  }
  return { run, codes }
}

async function restore(orgId: string, runId: string, actor: { userId: string; email: string }, mode: 'merge' | 'replace', slug?: string) {
  const inspection: any = await inspectBundle(orgId, { type: 'run', runId }, actor)
  const applied: any = await applyRestore(orgId, { type: 'run', runId }, {
    mode, inspectionId: String(inspection._id), actor, ...(mode === 'replace' ? { confirmSlug: slug } : {}),
  } as any)
  expect(applied.status).toBe('completed')
  return applied
}

describe('#1411 mend 4: a restored invitation never takes the bundle\'s stand-in as its code', () => {
  it('probe F: after a trusted restore, the stand-in admits nobody; the invitation has a fresh code, which its administrator sees', async () => {
    const org: any = await createTestOrg({ name: next('Victim Org') } as any)
    const orgId = String(org._id)
    const admin = await signedIn(org._id, 'adm')
    const invite: any = await inviteDao.createInvite({ orgId, inviterId: String(admin.member._id), maxUses: 50 } as any)
    const { run, codes } = await backedUp(orgId, '2026-10-07')
    const standIn = codes[0]
    expect(standIn).toBe(withheldInviteCode(invite.code))

    // The invitation is lost; the operator restores the org's own (trusted) bundle.
    await Invite.deleteOne({ _id: invite._id }).exec()
    await restore(orgId, String(run._id), { userId: String(admin.member._id), email: admin.identity.email }, 'merge')
    const restored: any = await Invite.findById(invite._id).lean().exec()
    expect(restored.status).toBe('active')
    expect(restored.code).toMatch(/^[A-Za-z0-9_-]{21}$/)
    expect([restored.code === standIn, restored.code === invite.code]).toEqual([false, false])

    // A stranger who holds the bundle file opens nothing with it.
    const other: any = await createTestOrg({ name: next('Strangers own') } as any)
    const stranger = await signedIn(other._id, 'stranger')
    expect((await call('GET', `/api/invite/${standIn}`)).status).toBe(404)
    const acc = await call('POST', `/api/invite/${standIn}/accept`, {}, stranger.token)
    expect(acc.status).toBe(400)
    expect(await User.exists({ orgId, identityId: stranger.identity._id })).toBeNull()

    // The administrator's list shows the invitation's new code, the one way it reaches anyone.
    const listed = await call('GET', `/api/org/${orgId}/invite`, undefined, admin.token)
    expect(listed.status).toBe(200)
    expect(listed.body.items.find((i: any) => String(i._id) === String(invite._id))?.code).toBe(restored.code)
  })

  it('a replace keeps the live code of an invitation the org still holds; one it lost gets a fresh code', async () => {
    const org: any = await createTestOrg({ name: next('Replace Org') } as any)
    const orgId = String(org._id)
    const admin = await signedIn(org._id, 'adm-r')
    const kept: any = await inviteDao.createInvite({ orgId, inviterId: String(admin.member._id), maxUses: 5 } as any)
    const lost: any = await inviteDao.createInvite({ orgId, inviterId: String(admin.member._id), maxUses: 5 } as any)
    const { run } = await backedUp(orgId, '2026-10-08')
    await Invite.deleteOne({ _id: lost._id }).exec()
    await restore(orgId, String(run._id), { userId: String(admin.member._id), email: admin.identity.email }, 'replace', org.slug)
    expect(((await Invite.findById(kept._id).lean().exec()) as any).code).toBe(kept.code)
    const back: any = await Invite.findById(lost._id).lean().exec()
    expect(back.code).not.toBe(lost.code)
    expect(back.code.startsWith('withheld-')).toBe(false)
  })

  it('a row that holds a stand-in (a restore before mend 4) is found by no lookup, and listed without it', async () => {
    const org: any = await createTestOrg({ name: next('Old Restore Org') } as any)
    const orgId = String(org._id)
    const admin = await signedIn(org._id, 'adm-o')
    const invite: any = await inviteDao.createInvite({ orgId, inviterId: String(admin.member._id), maxUses: 5 } as any)
    const standIn = withheldInviteCode(invite.code)
    await Invite.updateOne({ _id: invite._id }, { $set: { code: standIn } }).exec()
    expect(await inviteDao.findByCode(standIn)).toBeNull()
    const listed = await call('GET', `/api/org/${orgId}/invite`, undefined, admin.token)
    const row = listed.body.items.find((i: any) => String(i._id) === String(invite._id))
    expect(row).toBeTruthy()
    expect(row.code).toBeUndefined()
    expect(JSON.stringify(listed.body)).not.toContain(standIn)
  })
})
