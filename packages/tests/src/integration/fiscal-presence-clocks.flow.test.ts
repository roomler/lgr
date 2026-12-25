import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mongoose } from 'db/connection'
import { FiscalPresence } from 'db/models'
import { DEAD_MS, claimPresence, heartbeatPresence, livePresence, livePresenceByDevice, releasePresence, watchDevice } from 'services/biz/fiscal-presence.service'
import { setClock } from '../helpers/wall-clock'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'

/**
 * #1630: the row that says who holds a fiscal device, where the clock of this process and the database's differ, and where the
 * answer to a claim is lost. The database deletes a row 5 minutes after its last heartbeat, by its own clock.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const admin = (command: Record<string, unknown>) => mongoose.connection.db!.admin().command(command)
let sweepEvery: number
beforeAll(async () => {
  await setupTestDB()
  await FiscalPresence.init()
  sweepEvery = (await admin({ getParameter: 1, ttlMonitorSleepSecs: 1 })).ttlMonitorSleepSecs
  await admin({ setParameter: 1, ttlMonitorSleepSecs: 1 })
}, 120_000)
afterAll(async () => {
  setClock(0)
  await admin({ setParameter: 1, ttlMonitorSleepSecs: sweepEvery })
  await teardownTestDB()
}, 60_000)
afterEach(async () => { setClock(0); await clearCollections() }, 30_000)

const key = () => ({ orgId: String(new mongoose.Types.ObjectId()), deviceNumber: 'ED123456' })
type Key = ReturnType<typeof key>
const claim = (k: Key, instanceId = 'tab', connId = 'conn-1') =>
  claimPresence({ ...k, deviceId: String(new mongoose.Types.ObjectId()) }, { kind: 'user', label: instanceId, instanceId }, { connId })
const beat = (k: Key) => heartbeatPresence([{ ...k, connId: 'conn-1' }])
const rowOf = (k: Key): Promise<any> => FiscalPresence.findOne(k).lean().exec() as any
/** Two sweeps of the database, at least. It counts them itself. */
async function swept() {
  const passes = async () => Number((await admin({ serverStatus: 1 })).metrics.ttl.passes)
  const from = await passes()
  while (await passes() < from + 2) await Bun.sleep(100)
}

const APART = [-3_600_000, -360_000, 360_000, 3_600_000]
describe('the clock of this process and the database\'s differ (#1630)', () => {
  for (const by of APART) it(`by ${by / 60_000} min: the row it claims and keeps is not deleted under it, and its device stays its own`, async () => {
    setClock(by)
    const k = key()
    expect((await claim(k)).ok).toBe(true)
    const its = await rowOf(k)
    const held = watchDevice(k)
    await swept()
    expect(await beat(k)).toEqual([])
    await swept()
    expect((await rowOf(k))._id).toEqual(its._id)
    expect([held.lost(), await held.alone()]).toEqual([false, true])
    await swept()
    expect(await livePresence(k)).toBeTruthy()
    expect((await livePresenceByDevice(k.orgId)).size).toBe(1)
  }, 60_000)

  for (const by of [0, ...APART]) it(`by ${by / 60_000} min: a dead process's row frees the device after ${DEAD_MS / 1000} s, and not before`, async () => {
    const k = key()
    await claim(k)
    await beat(k)
    setClock(by)
    // Its last heartbeat, by the database's clock.
    const ago = (ms: number) => FiscalPresence.collection.updateOne({ deviceNumber: k.deviceNumber }, [{ $set: { heartbeatAt: { $subtract: ['$$NOW', ms] } } }])
    await ago(DEAD_MS - 5_000)
    expect([!!await livePresence(k), (await claim(k, 'another tab', 'conn-2')).ok]).toEqual([true, false])
    await ago(DEAD_MS + 500)
    expect([await livePresence(k), (await claim(k, 'another tab', 'conn-2')).ok]).toEqual([null, true])
  })

  it('and one that nobody keeps is swept, as before', async () => {
    const k = key()
    await claim(k)
    await FiscalPresence.collection.updateOne({ deviceNumber: k.deviceNumber }, [{ $set: { heartbeatAt: { $subtract: ['$$NOW', 301_000] } } }])
    await swept()
    expect(await rowOf(k)).toBeNull()
  }, 30_000)
})

describe('the answer to a claim is lost, and its row stands (#1630)', () => {
  /** The first write of `go` lands, whichever way it is written, and its answer does not come. */
  async function unanswered(go: () => Promise<unknown>) {
    const the = FiscalPresence as any
    const real = { create: the.create, updateOne: the.updateOne, replaceOne: the.replaceOne }
    let lost = false
    const answer = async (sent: any) => { const r = await (sent.exec ? sent.exec() : sent); if (lost) return r; lost = true; throw new Error('the connection was closed') }
    the.create = (...a: any[]) => answer(real.create.apply(the, a))
    for (const op of ['updateOne', 'replaceOne'] as const) the[op] = (...a: any[]) => ({ exec: () => answer(real[op].apply(the, a)) })
    const said = await go().then(() => 'answered', (e: any) => e.message).finally(() => Object.assign(the, real))
    expect(said).toBe('the connection was closed')
  }

  it('claimed back after its row went: its heartbeat makes the device its own again, and a print from before stays lost', async () => {
    const k = key()
    await claim(k)
    const before = watchDevice(k)
    await FiscalPresence.deleteOne(k).exec()
    expect((await beat(k))[0].reason).toBe('released')
    await unanswered(() => claim(k))
    expect(watchDevice(k).lost()).toBe(true)
    expect(await beat(k)).toEqual([])
    const after = watchDevice(k)
    expect([after.lost(), after.late(), await after.alone()]).toEqual([false, false, true])
    expect([before.lost(), await before.alone()]).toEqual([true, false])
  })

  it('and so does its page, asking again on the same connection', async () => {
    const k = key()
    await claim(k)
    const before = watchDevice(k)
    await FiscalPresence.deleteOne(k).exec()
    await beat(k)
    await unanswered(() => claim(k))
    expect((await claim(k)).ok).toBe(true)
    const after = watchDevice(k)
    expect([after.lost(), await after.alone(), before.lost()]).toEqual([false, true, true])
  })

  it('of its first claim: it stands in memory once it is answered ok, and grows old like any other', async () => {
    const k = key()
    await unanswered(() => claim(k))
    expect((await claim(k)).ok).toBe(true)
    const d = watchDevice(k)
    expect(await d.alone()).toBe(true)
    const steady = performance.now
    performance.now = () => steady.call(performance) + 20_000
    try { expect(d.late()).toBe(true) } finally { performance.now = steady }
  })

  it('its row went unseen and its own claim back was not answered: what is kept of the old one is no word for the new', async () => {
    const k = key()
    await claim(k)
    const before = watchDevice(k)
    await Bun.sleep(5)
    await FiscalPresence.deleteOne(k).exec()
    await unanswered(() => claim(k))
    await beat(k)
    const after = watchDevice(k)
    expect([after.lost(), await after.alone(), before.lost()]).toEqual([false, true, true])
  })

  it('a page that asks again while it holds the device is answered, its row is fresh, and a print in progress goes on', async () => {
    const k = key()
    await claim(k)
    const d = watchDevice(k)
    await FiscalPresence.collection.updateOne({ deviceNumber: k.deviceNumber }, [{ $set: { heartbeatAt: { $subtract: ['$$NOW', DEAD_MS + 500] } } }])
    expect((await claim(k)).ok).toBe(true)
    expect([d.lost(), await d.alone()]).toEqual([false, true])
    expect((await claim(k, 'another tab', 'conn-2')).ok).toBe(false)
  })

  it('one told to let go, or let go here, is not brought back by it', async () => {
    const k = key()
    await claim(k)
    await FiscalPresence.updateOne(k, { $set: { evict: { reason: 'desktop_revoked', at: new Date() } } }).exec()
    expect((await claim(k)).ok).toBe(true)
    expect([watchDevice(k).lost(), (await beat(k))[0].reason]).toEqual([true, 'desktop_revoked'])

    const gone = key()
    await claimPresence({ ...gone, deviceId: String(new mongoose.Types.ObjectId()) }, { kind: 'server', label: 'here' }, { connId: 'conn-1' })
    const real = FiscalPresence.deleteOne
    ;(FiscalPresence as any).deleteOne = () => ({ exec: async () => { throw new Error('the database is away') } })
    try { await releasePresence(gone, 'conn-1').catch(() => {}) } finally { (FiscalPresence as any).deleteOne = real }
    await beat(gone) // one that was on its way
    expect(watchDevice(gone).lost()).toBe(true)
  })

  it('a claim that finds no row to take and none to answer for is not answered ok', async () => {
    const k = key()
    const the = FiscalPresence as any
    const real = { create: the.create, updateOne: the.updateOne }
    const taken = async () => { throw Object.assign(new Error('E11000'), { code: 11000 }) }
    the.create = taken
    the.updateOne = () => ({ exec: taken })
    const r = await claim(k).then(c => c.ok, (e: any) => e.message).finally(() => Object.assign(the, real))
    expect(r).toContain('came and went')
    expect(await rowOf(k)).toBeNull()
  })
})
