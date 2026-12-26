import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { AuditLog, Desktop, DesktopRollout, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { takeCrashReport } from 'services/biz/desktop/till-turn-crash.service'
import { nameFirstTill, rolloutPage, stopRollout } from 'services/biz/desktop/till-turn-page.service'
import { readStop } from 'services/biz/desktop/till-turn-stop'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'

/**
 * #1506 and #1494: the Desktops page's *Stop* and *Release again*. On the cloud the version on offer has its card, and
 * *Stop* its record, before anything failed; a stop that stands is not taken over by an admin's; *Release again* wins
 * only on the rollout the page read; a crash report from a till with a dead clock battery names no moment.
 *
 * ⚠ No `.rejects` / `.resolves` (CLAUDE.md).
 */

const V = '1.2.3'
const DAY = 24 * 60 * 60_000
const OFFER = { version: V, minVersion: null }
const signer = (new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt
const saved = { role: config.node.role, id: config.node.id, version: config.desktop.releaseVersion }
let app: any

beforeAll(async () => {
  await setupTestDB()
  app = createApiApp()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  Object.assign(config.node, { role: saved.role, id: saved.id })
  config.desktop.releaseVersion = saved.version
  forgetAllHomes()
  await clearCollections()
}, 30_000)

/** An org on lgrai.app, which offers 1.2.3: its admin, a seller, and a till for each version given. */
async function cloud(...versions: Array<string | undefined>) {
  config.desktop.releaseVersion = V
  const org = await createTestOrg()
  const orgId = String(org._id)
  const token = async (role: 'admin' | 'sales') => {
    const u: any = await createTestUser(org._id, { role, email: `${role}-${orgId}@t.test`, operatorCode: role === 'admin' ? '0001' : '0002' } as any)
    return signer.sign({
      id: String(u._id), orgId, email: u.email, username: u.username, firstName: 'T', lastName: 'S',
      role, operatorCode: u.operatorCode, permissions: DEFAULT_ROLE_PERMISSIONS[role], ownRecordsModules: [],
    })
  }
  const admin = await token('admin')
  const seller = await token('sales')
  const till = async (appVersion: string | undefined, status = 'active'): Promise<any> => Desktop.create({
    orgId: org._id, name: `TILL-${Math.random()}`, installationId: `i-${Math.random()}`, machineId: `m-${Math.random()}`, publicKey: 'x'.repeat(60),
    status, ...(appVersion ? { appVersion } : {}), lastSeenAt: new Date(),
  })
  const tills: any[] = []
  for (const v of versions) tills.push(await till(v))
  const call = async (path: string, body?: unknown, who = admin) => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/desktops/rollout${path}`, {
      method: path ? 'POST' : 'GET', headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    return { status: res.status as number, body: await res.json() as any }
  }
  return { org, orgId, seller, till, tills, call }
}
type Cloud = Awaited<ReturnType<typeof cloud>>

const record = (w: Cloud, version = V): Promise<any> => DesktopRollout.findOne({ orgId: w.orgId, version }).lean()
const crash = (w: Cloud, till: any, occurredAt: Date) =>
  takeCrashReport(w.orgId, till, { kind: 'crash_loop', version: V, reason: 'no_rollback_kept', occurredAt, reportedAt: new Date() }, OFFER)

describe('#1506: the version on offer has its card, and its Stop, before anything failed', () => {
  it('on the cloud: the card, a read that writes nothing; Stop makes the record and holds the version back; Release again gives it back', async () => {
    const w = await cloud('1.2.2', '1.2.2', V)
    expect((await w.call('')).body).toMatchObject({ offered: V, rollouts: [{ version: V, rev: null, behind: 2, state: 'open', turn: null }] })
    expect(await DesktopRollout.countDocuments()).toBe(0)

    // Who may: as before.
    expect((await w.call('', undefined, w.seller)).status).toBe(403)
    expect((await w.call(`/${V}/stop`, {}, w.seller)).status).toBe(403)
    expect(await DesktopRollout.countDocuments()).toBe(0)

    expect(await w.call(`/${V}/stop`, {})).toMatchObject({ status: 200, body: { ok: true, stopped: true } })
    expect(await record(w)).toMatchObject({ state: 'stopped', stoppedBy: 'admin', stopReason: 'admin' })
    expect(await readStop(w.orgId, V)).toBe('stopped')
    const { rollouts } = (await w.call('')).body
    expect(rollouts).toHaveLength(1)
    expect(rollouts[0]).toMatchObject({ version: V, state: 'stopped', stoppedBy: 'admin' })
    expect(rollouts[0].behind).toBeUndefined()

    expect((await w.call(`/${V}/release`, { rev: rollouts[0].rev })).status).toBe(200)
    expect(await readStop(w.orgId, V)).toBe('open')
  })

  it('no card where there is nothing to stop: no version on offer, no active till, every till on it or on a newer one; one that says no version counts', async () => {
    const w = await cloud(V, '1.3.0')
    await w.till('1.2.2', 'revoked')
    expect((await w.call('')).body).toEqual({ offered: V, cloud: true, rollouts: [] })
    await w.till(undefined)
    expect((await w.call('')).body.rollouts).toMatchObject([{ version: V, behind: 1 }])
    config.desktop.releaseVersion = ''
    expect((await w.call('')).body).toEqual({ offered: null, cloud: true, rollouts: [] })
    expect((await (await cloud()).call('')).body).toEqual({ offered: V, cloud: true, rollouts: [] })
  })

  it('a record is shown in the card\'s place, however many newer ones there are; an earlier version\'s stays beside the card', async () => {
    const w = await cloud('1.2.2')
    await DesktopRollout.create({ orgId: w.org._id, version: '1.2.2' })
    expect((await w.call('')).body.rollouts.map((r: any) => [r.version, r.behind])).toEqual([[V, 1], ['1.2.2', undefined]])
    await DesktopRollout.create({ orgId: w.org._id, version: V, state: 'stopped', createdAt: new Date(Date.now() - DAY) })
    for (const version of ['1.2.4', '1.2.5', '1.2.6']) await DesktopRollout.create({ orgId: w.org._id, version, createdAt: new Date(Date.now() + 1000) })
    const shown = (await w.call('')).body.rollouts.filter((r: any) => r.version === V)
    expect(shown).toMatchObject([{ state: 'stopped', rev: 0 }])
    expect(shown[0].behind).toBeUndefined()
  })

  it('an org\'s own server keeps its page as it is; a server that is not the org\'s home shows no card, and its Stop is refused, nothing written', async () => {
    const w = await cloud('1.2.2')
    expect(await rolloutPage(w.orgId, V, false)).toEqual({ offered: V, cloud: false, rollouts: [] })
    await OrgHome.collection.insertOne({ orgId: w.org._id, home: 'node-of-the-shop', epoch: 1, state: 'active', since: new Date() } as any)
    forgetAllHomes()
    expect(await rolloutPage(w.orgId, V, true)).toEqual({ offered: V, cloud: true, rollouts: [] })
    expect((await w.call(`/${V}/stop`, {})).status).toBe(409)
    expect(await DesktopRollout.countDocuments()).toBe(0)
  })

  it('a version neither on offer nor recorded is not stopped into being', async () => {
    const w = await cloud('1.2.2')
    expect(await w.call('/1.2.1/stop', {})).toMatchObject({ status: 404, body: { code: 'rollout_not_found' } })
    expect(await DesktopRollout.countDocuments()).toBe(0)
  })

  it('at the same moment as a crash report, a first till named and another Stop: one record, stopped, with all of them on it', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await cloud('1.2.2', '1.2.2')
      const [a, b] = w.tills
      const [one, two, taken] = await Promise.all([
        stopRollout(w.orgId, V, V), stopRollout(w.orgId, V, V), crash(w, a, new Date()), nameFirstTill(w.orgId, V, String(b._id)),
      ])
      expect(await DesktopRollout.countDocuments({ orgId: w.orgId })).toBe(1)
      const r = await record(w)
      expect(taken.taken).toBe(true)
      expect(r).toMatchObject({ state: 'stopped', firstTillId: b._id, failed: [{ desktopId: a._id }] })
      // One of the three stopped it, and the record says which.
      expect([one, two].filter(Boolean)).toHaveLength(r.stoppedBy === 'admin' ? 1 : 0)
    }
  })
})

describe('#1494: Stop and Release again act on the rollout as it is', () => {
  it('an admin\'s Stop from a page not read again leaves a failure\'s stop as it was, and is not audited as one', async () => {
    const w = await cloud('1.2.2')
    await crash(w, w.tills[0], new Date())
    const failure = await record(w)
    expect(failure).toMatchObject({ state: 'stopped', stoppedBy: 'failure' })
    expect(await w.call(`/${V}/stop`, {})).toMatchObject({ status: 200, body: { ok: true, stopped: false } })
    expect(await record(w)).toEqual(failure)
    // The audit's writes are not awaited by the route: the release's, made after it, is waited for, and stands alone.
    expect((await w.call(`/${V}/release`, { rev: failure.rev })).status).toBe(200)
    const audited = async () => (await AuditLog.find({ orgId: w.orgId, entityName: `rollout ${V}` }).lean()).map(a => a.changes?.[0]?.newValue)
    for (let i = 0; i < 100 && !(await audited()).includes('open'); i++) await Bun.sleep(20)
    expect(await audited()).toEqual(['open'])
  })

  it('Release again on the rollout the page read only: a crash loop recorded since, under the admin\'s stop, is not cleared', async () => {
    const w = await cloud('1.2.2')
    await w.call(`/${V}/stop`, {})
    const seen = (await w.call('')).body.rollouts[0].rev
    await crash(w, w.tills[0], new Date())
    const now = await record(w)
    expect(await w.call(`/${V}/release`, { rev: seen })).toMatchObject({ status: 409, body: { code: 'rollout_changed' } })
    expect(await record(w)).toEqual(now)
    expect(now).toMatchObject({ state: 'stopped', failed: [{ desktopId: w.tills[0]._id }] })
    // Read again, it is released.
    expect((await w.call(`/${V}/release`, { rev: (await w.call('')).body.rollouts[0].rev })).status).toBe(200)
    expect(await record(w)).toMatchObject({ state: 'open', failed: [] })
  })

  it('a crash loop between the release\'s own read and its write is not cleared either', async () => {
    const w = await cloud('1.2.2')
    await stopRollout(w.orgId, V, V)
    const { rev } = await record(w)
    const original = DesktopRollout.updateOne
    let between = 0
    ;(DesktopRollout as any).updateOne = function (...args: any[]) {
      if (args[1]?.$set?.state !== 'open' || between++) return (original as any).apply(DesktopRollout, args)
      return crash(w, w.tills[0], new Date()).then(() => (original as any).apply(DesktopRollout, args))
    }
    try {
      expect(await w.call(`/${V}/release`, { rev })).toMatchObject({ status: 409, body: { code: 'rollout_changed' } })
    } finally {
      ;(DesktopRollout as any).updateOne = original
    }
    expect(between).toBe(1)
    expect(await record(w)).toMatchObject({ state: 'stopped', failed: [{ desktopId: w.tills[0]._id }] })
  })

  it('a page open since before it sends no `rev`: refused in words, never a silent release', async () => {
    const w = await cloud('1.2.2')
    await w.call(`/${V}/stop`, {})
    const before = await record(w)
    for (const body of [{}, undefined]) {
      const res = await w.call(`/${V}/release`, body)
      expect(res).toMatchObject({ status: 409, body: { code: 'rollout_page_outdated' } })
      expect(res.body.message).toMatch(/Reload it/)
    }
    expect(await record(w)).toEqual(before)
  })

  it('the page has words, in every language, for each refusal it can get and for the card', async () => {
    for (const lang of ['bg', 'en', 'de', 'mk']) {
      const words = (await import(`../../../ui-shared/src/locales/${lang}.json`)).default.desktops.rollout
      for (const text of [words.refusal.rollout_changed, words.refusal.rollout_not_found, words.alreadyStopped, words.onOffer, words.openCloud, words.behind]) expect(text).toMatch(/\S+ \S+/)
      expect(words.behind).toContain('{count}')
    }
  })

  it('an `at` more than a day before the record was made is no moment: two crash loops of a dead clock battery are two', async () => {
    const release = async (w: Cloud) => w.call(`/${V}/release`, { rev: (await record(w)).rev })
    const w = await cloud('1.2.2')
    const battery = new Date('2009-01-01T00:00:40Z')
    await crash(w, w.tills[0], battery)
    const first = await record(w)
    expect(first).toMatchObject({ state: 'stopped', crashes: [{ desktopId: w.tills[0]._id }] })
    expect(first.crashes[0].at).toBeUndefined()
    // Counted once per release: said again under the stop it changes nothing of it; after the release it stops again.
    await crash(w, w.tills[0], battery)
    expect((await record(w)).crashes).toHaveLength(1)
    expect((await release(w)).status).toBe(200)
    await crash(w, w.tills[0], battery)
    expect((await record(w)).state).toBe('stopped')

    // Within the day it is one, and said again it does not stop a rollout released since.
    const w2 = await cloud('1.2.2')
    const made = await DesktopRollout.create({ orgId: w2.org._id, version: V })
    const zoneOff = new Date(made.createdAt.getTime() - DAY + 60_000)
    await crash(w2, w2.tills[0], zoneOff)
    expect((await release(w2)).status).toBe(200)
    await crash(w2, w2.tills[0], zoneOff)
    expect((await record(w2)).state).toBe('open')
  })

  it('#1507: a report 25 hours before the record is no moment: after a release it is a new crash loop, and stops again', async () => {
    const w = await cloud('1.2.2')
    const made = await DesktopRollout.create({ orgId: w.org._id, version: V })
    const at = new Date(made.createdAt.getTime() - 25 * 60 * 60_000)
    await crash(w, w.tills[0], at)
    expect((await record(w)).crashes[0].at).toBeUndefined()
    expect((await w.call(`/${V}/release`, { rev: (await record(w)).rev })).status).toBe(200)
    await crash(w, w.tills[0], at)
    expect((await record(w)).state).toBe('stopped')
  })

  it('#1507: Stop and Release again touch their own org\'s record only, whichever was made first', async () => {
    const orgs = [await cloud('1.2.2'), await cloud('1.2.2')]
    for (const w of orgs) await DesktopRollout.create({ orgId: w.org._id, version: V })
    for (const [mine, other] of [[orgs[0], orgs[1]], [orgs[1], orgs[0]]]) {
      const before = await record(other)
      expect((await mine.call(`/${V}/stop`, {})).body).toEqual({ ok: true, stopped: true })
      expect(await record(other)).toEqual(before)
      expect([await readStop(mine.orgId, V), await readStop(other.orgId, V)]).toEqual(['stopped', 'open'])

      // Both stopped, at the same `rev`: the release of one leaves the other stopped.
      expect((await other.call(`/${V}/stop`, {})).status).toBe(200)
      const stopped = await record(other)
      expect((await record(mine)).rev).toBe(stopped.rev)
      expect((await mine.call(`/${V}/release`, { rev: stopped.rev })).status).toBe(200)
      expect(await record(other)).toEqual(stopped)
      expect([await readStop(mine.orgId, V), await readStop(other.orgId, V)]).toEqual(['open', 'stopped'])
      expect((await other.call(`/${V}/release`, { rev: stopped.rev })).status).toBe(200)
    }
  })

  it('#1507: a first till named changes the rollout: Release again from a page read before it is refused', async () => {
    const w = await cloud('1.2.2')
    await w.call(`/${V}/stop`, {})
    const { rev } = await record(w)
    expect((await w.call(`/${V}/first`, { desktopId: String(w.tills[0]._id) })).status).toBe(200)
    expect((await record(w)).rev).toBe(rev + 1)
    expect(await w.call(`/${V}/release`, { rev })).toMatchObject({ status: 409, body: { code: 'rollout_changed' } })
    expect((await record(w)).state).toBe('stopped')
  })
})
