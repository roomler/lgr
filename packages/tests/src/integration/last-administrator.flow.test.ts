import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB } from '../setup'
import { builtinRoleIdOf, createTestOrg, createTestUser } from '../helpers/factories'
import { openMailbox, type Mailbox } from '../helpers/mailbox'
import { createApiApp } from '../../../api/src/api'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { AuditLog, BackupRun, FencedImportItem, Identity, Org, OrgHome, ProductCategory, Role, User } from 'db/models'
import { forgetAllHomes, HomeElsewhereError } from 'db/home/home'
import { administratorIsLeft, assignRole, deleteRole } from 'services/biz/access/role.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { changeOwnName } from 'services/biz/identity/account.service'
import * as identities from 'services/biz/identity/identity.service'
import { adminActivated } from 'services/biz/auth.service'
import { codeDao } from 'services/dao/code.dao'
import { importPlain } from 'services/biz/move/fenced-import.service'

/**
 * #1835: an organisation never loses its last Administrator, whichever way two people take each other away at one moment;
 * and what a save beside another save leaves (a name, an activation link), over the real routes.
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const ROUNDS = Number(process.env.LAST_ADMIN_ROUNDS) || 12
const PASSWORD = 'a-long-password-1'
const UPLOADS = config.upload.dir
let app: any, box: Mailbox, dir = ''
let seq = 0
const n = () => ++seq

interface Admin { id: string; token: string }
async function signedIn(orgId: string, user: any): Promise<Admin> {
  const token = await (signer as any).decorator.jwt.sign({ id: String(user._id), orgId, email: user.email, username: user.username, firstName: 'A', lastName: 'B' })
  return { id: String(user._id), token }
}
/** An org with this many Administrators, each with a session, and its Seller role. */
async function world(admins = 2) {
  const org = await createTestOrg({ slug: `last-${n()}` } as any), orgId = String(org._id)
  const people: Admin[] = []
  for (let i = 0; i < admins; i++) people.push(await signedIn(orgId, await createTestUser(orgId, { role: 'admin', email: `a${n()}@last.test`, username: `adm${n()}` } as any)))
  return { orgId, people, seller: await builtinRoleIdOf(orgId, 'seller') }
}
type World = Awaited<ReturnType<typeof world>>
async function call(w: { orgId: string }, by: Admin, method: string, path: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${by.token}` }, body: body === undefined ? undefined : JSON.stringify(body),
  }))
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status as number, json, text }
}
const WAYS: Record<string, (w: World, by: Admin, whom: Admin) => ReturnType<typeof call>> = {
  demoted: (w, by, whom) => call(w, by, 'PUT', `/user/${whom.id}`, { roleId: w.seller }),
  'switched off': (w, by, whom) => call(w, by, 'PUT', `/user/${whom.id}`, { isActive: false }),
  deleted: (w, by, whom) => call(w, by, 'DELETE', `/user/${whom.id}`),
}
async function administrators(orgId: string): Promise<number> {
  const role: any = await Role.findOne({ orgId, all: true }).lean()
  return User.countDocuments({ orgId, roleId: role?._id, isActive: { $ne: false } })
}
const adminRole = async (orgId: string) => (await Role.findOne({ orgId, all: true }).lean()) as any
const LAST = 'This is the last active Administrator of the organization: give another person the Administrator role first.'
/** Does this once, between what the route read of the member and what it writes. */
function between(meanwhile: () => Promise<unknown>) {
  const real = identities.planAdminIdentityEdit
  const spy = spyOn(identities, 'planAdminIdentityEdit').mockImplementationOnce(async (...a: Parameters<typeof real>) => {
    await meanwhile()
    return real(...a)
  })
  return () => { expect(spy).toHaveBeenCalled(); spy.mockRestore() }
}

beforeAll(async () => {
  await setupTestDB()
  dir = config.upload.dir = mkdtempSync(join(tmpdir(), 'lgr-last-admin-'))
  box = openMailbox()
  app = new Elysia().onError(spaErrorHandler({})).use(createApiApp())
}, 60_000)
afterAll(async () => {
  box.close()
  config.upload.dir = UPLOADS
  if (dir) rmSync(dir, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)

describe('two Administrators who take each other away at the same moment', () => {
  const names = Object.keys(WAYS)
  for (const [i, one] of names.entries()) for (const other of names.slice(i)) {
    it(`${one} and ${other}: one is, the other is refused in words, and one Administrator is left`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const w = await world(), [a, b] = w.people as [Admin, Admin]
        const said = await Promise.all([WAYS[one]!(w, a, b), WAYS[other]!(w, b, a)])
        expect([said.map(r => r.status).sort(), await administrators(w.orgId)]).toEqual([[200, 409], 1])
        const lost = said.find(r => r.status === 409)!
        expect(lost.json).toEqual({ code: 'last_administrator', message: LAST })
      }
    }, 120_000)
  }

  it('three in a ring, each its own way: two are taken away, the third stays', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world(3), [a, b, c] = w.people as [Admin, Admin, Admin]
      const said = await Promise.all([WAYS.demoted!(w, a, b), WAYS['switched off']!(w, b, c), WAYS.deleted!(w, c, a)])
      expect([said.map(r => r.status).sort(), await administrators(w.orgId)]).toEqual([[200, 200, 409], 1])
    }
  }, 120_000)

  it('three, of whom two go at once: both go', async () => {
    const w = await world(3), [a, b, c] = w.people as [Admin, Admin, Admin]
    const said = await Promise.all([WAYS.demoted!(w, a, b), WAYS.deleted!(w, a, c)])
    expect([said.map(r => r.status), await administrators(w.orgId)]).toEqual([[200, 200], 1])
  })

  it('the refused one changed nothing, and the trail names only what was done', async () => {
    const w = await world(), [a, b] = w.people as [Admin, Admin]
    const said = await Promise.all([call(w, a, 'PUT', `/user/${b.id}`, { roleId: w.seller, position: 'x' }), call(w, b, 'PUT', `/user/${a.id}`, { roleId: w.seller, position: 'x' })])
    const [won, lost] = said[0].status === 200 ? [b, a] : [a, b]
    const [gone, stays]: any[] = [await User.findById(won.id).lean(), await User.findById(lost.id).lean()]
    expect([gone.position, String(gone.roleId), stays.position, stays.isActive]).toEqual(['x', w.seller, undefined, true])
    for (let i = 0; i < 200 && await AuditLog.countDocuments({ orgId: w.orgId }) < 2; i++) await new Promise(done => setTimeout(done, 10))
    expect((await AuditLog.find({ orgId: w.orgId }).lean()).map((l: any) => String(l.entityId))).toEqual([won.id, won.id])
  })

  it('a form that says "off", read while the person was off, and written once they are the only one who is on', async () => {
    const w = await world(), [a, b] = w.people as [Admin, Admin]
    await User.updateOne({ _id: b.id }, { $set: { isActive: false, deactivatedAt: new Date() } })
    const done = between(async () => {
      await User.updateOne({ _id: b.id }, { $set: { isActive: true, deactivatedAt: null } })
      await User.updateOne({ _id: a.id }, { $set: { isActive: false } })
    })
    const r = await call(w, a, 'PUT', `/user/${b.id}`, { isActive: false })
    done()
    expect([r.status, r.json.code, await administrators(w.orgId)]).toEqual([409, 'last_administrator', 1])
  })

  it('a role given below the routes, as "Add now" does, each to the other', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world(), [a, b] = w.people as [Admin, Admin]
      const actor = (who: Admin) => ({ id: who.id, orgId: w.orgId, access: { all: true, caps: new Set() } }) as any
      const said = await Promise.allSettled([assignRole(actor(a), w.orgId, b.id, w.seller), assignRole(actor(b), w.orgId, a.id, w.seller)])
      expect([said.map(s => s.status).sort(), await administrators(w.orgId)]).toEqual([['fulfilled', 'rejected'], 1])
    }
  }, 120_000)

  it('a role that is deleted while it is given: nobody who counts as an Administrator is left on it', async () => {
    // No screen makes a second role of every capability; the rule holds for one all the same.
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world(), [a, b] = w.people as [Admin, Admin]
      const second: any = await Role.create({ orgId: w.orgId, name: 'Owner', all: true, isBuiltin: false } as any)
      const actor = { id: a.id, orgId: w.orgId, access: { all: true, caps: new Set() } } as any
      const said = await Promise.allSettled([deleteRole(actor, w.orgId, String(second._id)), assignRole(actor, w.orgId, b.id, String(second._id)), WAYS.deleted!(w, b, a)])
      expect(said.filter(s => s.status === 'rejected').map((s: any) => s.reason?.body?.code ?? String(s.reason)).filter(c => !['role_in_use', 'role_not_found', 'last_administrator'].includes(c))).toEqual([])
      expect(await administrators(w.orgId) + await User.countDocuments({ orgId: w.orgId, roleId: second._id, isActive: true })).toBeGreaterThanOrEqual(1)
      expect(await User.countDocuments({ orgId: w.orgId, isActive: true, roleId: { $in: (await Role.find({ orgId: w.orgId, all: true }).lean()).map(r => r._id) } })).toBeGreaterThanOrEqual(1)
    }
  }, 120_000)
})

describe('the row that both write', () => {
  it('is written when an Administrator goes, and by nothing else; no tab is told that its role changed', async () => {
    const w = await world(3), [a, b, c] = w.people as [Admin, Admin, Admin]
    const seller: any = await createTestUser(w.orgId, { role: 'seller', email: `s${n()}@last.test`, username: `sel${n()}` } as any)
    const before = await adminRole(w.orgId)
    expect((await call(w, a, 'PUT', `/user/${seller._id}`, { roleKey: 'manager' })).status).toBe(200)
    expect((await call(w, a, 'PUT', `/user/${b.id}`, { firstName: 'Renamed', position: 'boss' })).status).toBe(200)
    expect((await call(w, a, 'DELETE', `/user/${seller._id}`)).status).toBe(200)
    expect((await call(w, a, 'PUT', `/user/${seller._id}`, { roleKey: 'admin', isActive: true })).status).toBe(200)
    expect(await adminRole(w.orgId)).toEqual(before)
    expect((await WAYS.demoted!(w, a, b)).status).toBe(200)
    expect((await WAYS.deleted!(w, a, c)).status).toBe(200)
    expect(await adminRole(w.orgId)).toEqual({ ...before, adminChanges: 2 })
    // One switched off already is no Administrator to lose.
    expect((await WAYS.deleted!(w, a, c)).status).toBe(200)
    expect((await adminRole(w.orgId)).adminChanges).toBe(2)
  })

  it('an organisation\'s changes never wait for another\'s', async () => {
    const [w, v] = [await world(), await world()]
    const said = await Promise.all([WAYS.demoted!(w, w.people[0]!, w.people[1]!), WAYS.demoted!(v, v.people[0]!, v.people[1]!)])
    expect([said.map(r => r.status), await administrators(w.orgId), await administrators(v.orgId)]).toEqual([[200, 200], 1, 1])
  })
})

describe('a restore that replaces the people', () => {
  const actor = { userId: undefined, email: 'op@last.test' } as any
  async function backupOf(orgId: string, date: string) {
    expect((await runBackupForOrg(orgId, date, { kind: 'full' }))?.status).toBe('completed')
    const run: any = await BackupRun.findOne({ orgId, date }).lean()
    return { type: 'run', runId: String(run._id) } as any
  }
  async function replaceWith(orgId: string, source: any) {
    const slug = ((await Org.findById(orgId).lean()) as any).slug
    const inspection: any = await inspectBundle(orgId, source, actor)
    return applyRestore(orgId, source, { mode: 'replace', confirmSlug: slug, inspectionId: String(inspection._id), actor } as any).then(() => null, (e: any) => e)
  }

  it('by a backup with no active Administrator: undone, said in words, and the one there stays', async () => {
    const w = await world(1), me = { _id: w.people[0]!.id }
    await User.updateOne(me, { $set: { isActive: false } })
    const source = await backupOf(w.orgId, '2026-09-11')
    await User.updateOne(me, { $set: { isActive: true, position: 'now' } })
    const e = await replaceWith(w.orgId, source)
    expect([e?.code, e?.rolledBack, e?.message]).toEqual(['restore_no_administrator', true, 'This backup holds no active Administrator, and the organisation would be left without one'])
    expect([await administrators(w.orgId), ((await User.findOne(me).lean()) as any).position]).toEqual([1, 'now'])
  }, 60_000)

  it('by one that has an Administrator: done; and where the org had none before, done as well', async () => {
    const w = await world(1), me = { _id: w.people[0]!.id }
    const source = await backupOf(w.orgId, '2026-09-12')
    expect([await replaceWith(w.orgId, source), await administrators(w.orgId)]).toEqual([null, 1])
    await User.updateOne(me, { $set: { isActive: false } })
    const none = await backupOf(w.orgId, '2026-09-13')
    expect([await replaceWith(w.orgId, none), await administrators(w.orgId)]).toEqual([null, 0])
  }, 60_000)

  it('its last look and a change of one person at the same moment: never both, with none left', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world(), [a, b] = w.people as [Admin, Admin]
      const [left, one, two] = await Promise.all([administratorIsLeft(w.orgId), WAYS.demoted!(w, a, b), WAYS.deleted!(w, b, a)])
      expect([left, [one.status, two.status].sort(), await administrators(w.orgId)]).toEqual([true, [200, 409], 1])
    }
  }, 120_000)
})

describe('a name beside a rename', () => {
  const names = async (id: string) => {
    const row: any = await User.findById(id).lean(), who: any = await Identity.findById(row.identityId).lean()
    return [[row.firstName, row.lastName], [who.firstName, who.lastName]]
  }
  async function member(w: World) {
    const r = await call(w, w.people[0]!, 'POST', '/user', { email: `p${n()}@last.test`, username: `person${n()}`, password: PASSWORD, firstName: 'Ana', lastName: 'Old', roleKey: 'seller' })
    expect(r.status).toBe(200)
    return { id: String(r.json.user._id), identityId: String(r.json.user.identityId) }
  }

  it('a form with the old name, written after the person renamed themselves: the new name stays on both', async () => {
    const w = await world(1), p = await member(w)
    let done = between(() => changeOwnName(p.identityId, { firstName: 'Eva', lastName: 'New' }))
    let r = await call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { firstName: 'Ana', middleName: '', lastName: 'Old', position: 'boss' })
    done()
    expect([r.status, await names(p.id), r.json.user.position]).toEqual([200, [['Eva', 'New'], ['Eva', 'New']], 'boss'])
    // One of the names is the admin's change: that one is written, on both.
    done = between(() => changeOwnName(p.identityId, { firstName: 'Iva', lastName: 'Third' }))
    r = await call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { firstName: 'Eva', lastName: 'Fixed' })
    done()
    expect([r.status, await names(p.id)]).toEqual([200, [['Iva', 'Fixed'], ['Iva', 'Fixed']]])
  })

  it('an admin\'s save while the person\'s own rename is half written: one name on both', async () => {
    const w = await world(1), p = await member(w), real = User.updateMany.bind(User) as any
    let saved: ReturnType<typeof call> | undefined
    const spy = spyOn(User, 'updateMany').mockImplementationOnce(((...a: unknown[]) => ({
      exec: async () => {
        saved = call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { firstName: 'Admin', lastName: 'A' })
        await new Promise(done => setTimeout(done, 400))
        return real(...a).exec()
      },
    })) as any)
    await changeOwnName(p.identityId, { firstName: 'Own', lastName: 'O' })
    const r = await saved!
    spy.mockRestore()
    expect([r.status, await names(p.id)]).toEqual([200, [['Admin', 'A'], ['Admin', 'A']]])
  })

  it('both at once, many times: the person and the membership have one name', async () => {
    const w = await world(1), p = await member(w)
    for (let round = 0; round < ROUNDS * 2; round++) {
      const [r] = await Promise.all([call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { firstName: `Admin${round}`, lastName: 'A' }), changeOwnName(p.identityId, { firstName: `Own${round}`, lastName: 'O' })])
      const [row, who] = await names(p.id)
      expect([r.status, row]).toEqual([200, who])
    }
  }, 60_000)
})

describe('the activation mail of a waiting person', () => {
  /** Registered at `email`, never activated: the membership and the person wait, with a link mailed to that address. */
  async function waiting(w: World, email: string) {
    const identity: any = await Identity.create({ email, firstName: 'W', lastName: 'Aits', password: await Bun.password.hash(PASSWORD), passwordSetBy: 'registration', emailVerified: false, isActive: false } as any)
    const row: any = await createTestUser(w.orgId, { role: 'seller', email, username: `wait${n()}`, identityId: identity._id, isActive: false } as any)
    const { token } = await codeDao.createActivationCode(String(row._id), w.orgId, 30, email)
    return { id: String(row._id), token: token as string }
  }
  const mails = (id: string) => box.sent.filter(m => box.html(m).includes(`userId=${id}`)).map(m => box.to(m))
  const opens = async (id: string, token: string) => (await app.handle(new Request('http://localhost/api/auth/activate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: id, token, newPassword: 'chosen-by-the-reader-1' }),
  }))).status

  it('switched on with a new address in one save: the link goes to the new one and works, the old one gets none', async () => {
    const w = await world(1), was = `old${n()}@last.test`, now = `new${n()}@last.test`, p = await waiting(w, was)
    expect((await call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { email: now, isActive: true })).status).toBe(200)
    expect(mails(p.id)).toEqual([now])
    expect(await opens(p.id, p.token)).not.toBe(200)
    expect(await opens(p.id, box.activationCode(p.id)!)).toBe(200)
    expect((await Identity.findOne({ email: now }).lean() as any).emailVerified).toBe(true)
  })

  it('switched on alone: the address they have gets it', async () => {
    const w = await world(1), at = `same${n()}@last.test`, p = await waiting(w, at)
    // Past the first minute, in which a second link is not mailed.
    await mongoose.connection.collection('codes').updateMany({ userId: new mongoose.Types.ObjectId(p.id) }, { $set: { createdAt: new Date(Date.now() - 120_000) } })
    expect((await call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { email: at, isActive: true })).status).toBe(200)
    expect(mails(p.id)).toEqual([at])
    expect(await opens(p.id, box.activationCode(p.id)!)).toBe(200)
  })

  it('switched on by one save, and moved by another before the link is made: the address they have gets it', async () => {
    const w = await world(1), was = `s0${n()}@last.test`, now = `s1${n()}@last.test`, p = await waiting(w, was)
    await User.updateOne({ _id: p.id }, { $set: { isActive: true } })
    const asSaved: any = await User.findById(p.id)
    expect((await call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { email: now })).status).toBe(200)
    await adminActivated(asSaved, w.orgId)
    expect(mails(p.id)).toEqual([now])
    expect(await opens(p.id, box.activationCode(p.id)!)).toBe(200)
  })

  it('the address changed again by another save at that moment: whoever gets a link, it is the address they have', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const w = await world(1), p = await waiting(w, `r0${n()}@last.test`), to = [`r1${n()}@last.test`, `r2${n()}@last.test`]
      await Promise.all(to.map(email => call(w, w.people[0]!, 'PUT', `/user/${p.id}`, { email, isActive: true })))
      const row: any = await User.findById(p.id).lean()
      const link = box.activationCode(p.id)
      expect(mails(p.id).every(a => to.includes(a))).toBe(true)
      if (link && mails(p.id).at(-1) !== row.email) expect(await opens(p.id, link)).not.toBe(200)
    }
  }, 60_000)
})

describe('an answer never names the organisation\'s id or the driver\'s text', () => {
  it('an organisation that moves away during the request: 409 in words', async () => {
    const w = await world(1)
    const p: any = await createTestUser(w.orgId, { role: 'seller', email: `m${n()}@last.test`, username: `mov${n()}` } as any)
    const done = between(async () => {
      await Org.collection.updateOne({ _id: new mongoose.Types.ObjectId(w.orgId) }, { $set: { homeEpochHighWater: 1 } })
      await OrgHome.create({ orgId: w.orgId, home: 'master-abcdefgh23456777', epoch: 1, state: 'active' } as any)
      forgetAllHomes()
    })
    const r = await call(w, w.people[0]!, 'PUT', `/user/${p._id}`, { position: 'x' })
    done()
    expect([r.status, r.json.code, r.json.message, r.text.includes(w.orgId)]).toEqual([409, 'org_home_elsewhere', 'This organization is not written here: its home is another server.', false])
    expect(new HomeElsewhereError(w.orgId, { home: 'global', state: 'frozen', epoch: 1 } as any).message).not.toContain(w.orgId)
    await OrgHome.deleteMany({ orgId: w.orgId })
    forgetAllHomes()
  })

  it('a document of an import that clashes: its row says which name, and nothing of the database', async () => {
    const w = await world(1), org = new mongoose.Types.ObjectId(w.orgId), runId = new mongoose.Types.ObjectId()
    await ProductCategory.create({ orgId: org, name: 'Болтове' } as any)
    const o = await importPlain({ orgId: w.orgId, org, runId, source: { kind: 'cloud_kept', runId, nodeId: 'x' }, by: w.people[0]!.id, at: new Date() } as any, 'productcategories', { _id: new mongoose.Types.ObjectId(), orgId: org, name: 'Болтове' })
    expect(o).toEqual({ outcome: 'skipped', reason: 'unique_conflict', detail: 'Not saved: another record already has the same "name": Болтове' })
    expect(await FencedImportItem.countDocuments({ exportId: runId })).toBe(0)
  })
})
