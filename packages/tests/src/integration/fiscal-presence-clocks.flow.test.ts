import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { mongoose } from 'db/connection'
import { FiscalDevice, FiscalPresence } from 'db/models'
import { devicesBeingLetGo, devicesHeldBy } from 'services/biz/desktop/till-bridges.service'
import { DEAD_MS, claimPresence, heartbeatPresence, livePresence, livePresenceByDevice, markUnheldDevicesOffline, releasePresence, watchDevice } from 'services/biz/fiscal-presence.service'
import { STALE_HOLDER_MS, yesParts } from '../../../api/src/lib/till-turn.js'
import { createTestFiscalDevice, createTestOrg, createTestWarehouse } from '../helpers/factories'
import { beatenAgo, setClock } from '../helpers/wall-clock'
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
afterEach(async () => { setClock(0); setSystemTime(); await clearCollections() }, 30_000)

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
    await beatenAgo(k, DEAD_MS - 5_000)
    expect([!!await livePresence(k), (await claim(k, 'another tab', 'conn-2')).ok]).toEqual([true, false])
    await beatenAgo(k, DEAD_MS + 500)
    expect([await livePresence(k), (await claim(k, 'another tab', 'conn-2')).ok]).toEqual([null, true])
  })

  it('and one that nobody keeps is swept, as before', async () => {
    const k = key()
    await claim(k)
    await beatenAgo(k, 301_000)
    await swept()
    expect(await rowOf(k)).toBeNull()
  }, 30_000)

  /** Its last heartbeat is of now, by the database's clock: neither old, nor of a moment to come, which would hold the device long after its process died. */
  const ofNow = async (k: Key) => !!await FiscalPresence.exists({ ...k, $expr: { $lt: [{ $abs: { $subtract: ['$$NOW', '$heartbeatAt'] } }, 5_000] } }).exec()
  for (const by of APART) it(`by ${by / 60_000} min: a claim, one of its next connection, one asked again and a heartbeat are each written by the database's`, async () => {
    setClock(by)
    const k = key()
    const each: Record<string, boolean> = {}
    for (const [name, go] of [
      ['its next connection', () => claim(k, 'tab', 'conn-1')], ['asked again', () => claim(k)], ['a heartbeat', () => beat(k)],
    ] as const) {
      if (name === 'its next connection') { await claim(k, 'tab', 'conn-0'); each['a claim'] = await ofNow(k) }
      await beatenAgo(k, 10_000)
      await go()
      each[name] = await ofNow(k)
    }
    expect(each).toEqual({ 'a claim': true, 'its next connection': true, 'asked again': true, 'a heartbeat': true })
  })

  // 30 s: between what a live row, one that went stale only just now and a dead one are apart by.
  const NEAR = [-3_600_000, -30_000, 0, 30_000, 3_600_000]
  const AGES = { live: 2_000, 'stale lately': 30_000, dead: 45_000 }
  /** What `ask` says of a row of each age, with this process's clock `by` off. */
  async function ofEach(by: number, k: Record<string, unknown>, ask: () => Promise<unknown>) {
    const said: Record<string, unknown> = {}
    for (const [name, ms] of Object.entries(AGES)) {
      await beatenAgo(k, ms)
      setClock(by)
      try { said[name] = await ask() } finally { setClock(0) }
    }
    return said
  }

  for (const by of NEAR) it(`by ${by / 1000} s: which devices a till's bridges hold, for its update and for the page, is the same`, async () => {
    const k = key()
    const deviceId = String(new mongoose.Types.ObjectId())
    const desktopId = String(new mongoose.Types.ObjectId())
    await claimPresence({ ...k, deviceId }, { kind: 'desktop', label: 'till', desktopId }, { connId: 'conn-1' })
    expect(await ofEach(by, k, () => devicesHeldBy(k.orgId, desktopId))).toEqual({ live: [deviceId], 'stale lately': [deviceId], dead: [] })
    const page = async () => (await devicesBeingLetGo(k.orgId, [{ _id: desktopId, fiscalDeviceIds: [] }])).get(desktopId) ?? []
    expect(await ofEach(by, k, page)).toEqual({ live: [deviceId], 'stale lately': [], dead: [] })
  })

  for (const by of NEAR) it(`by ${by / 1000} s: no yes to a till's update for a device that another process held only just now`, async () => {
    expect(STALE_HOLDER_MS).toBe(40_000)
    const org = await createTestOrg()
    const d = await createTestFiscalDevice(org._id, (await createTestWarehouse(org._id))._id)
    const k = { orgId: String(org._id), deviceNumber: d.deviceNumber }
    await claimPresence({ ...k, deviceId: String(d._id) }, { kind: 'user', label: 'x', instanceId: 'tab' }, { connId: 'conn-1' })
    await FiscalPresence.updateOne(k, { $set: { podId: 'another#1' } }).exec()
    const part = async () => {
      const r = await yesParts.give(k.orgId, [String(d._id)], 'turn-1', () => 3_000)
      await yesParts.takeBack(k.orgId, [String(d._id)], 'turn-1')
      return r.ok || r.reason
    }
    expect(await ofEach(by, k, part)).toEqual({ live: 'busy', 'stale lately': 'busy', dead: true })
  })

  for (const by of NEAR) it(`by ${by / 1000} s: a device marked online is marked offline once its row is dead, and not before`, async () => {
    const org = await createTestOrg()
    const d = await createTestFiscalDevice(org._id, (await createTestWarehouse(org._id))._id, { status: 'online' } as any)
    const k = { orgId: String(org._id), deviceNumber: d.deviceNumber }
    await claimPresence({ ...k, deviceId: String(d._id) }, { kind: 'user', label: 'x', instanceId: 'tab' }, { connId: 'conn-1' })
    const marked = async () => { await markUnheldDevicesOffline(); return (await FiscalDevice.findById(d._id).lean() as any).status }
    expect(await ofEach(by, k, marked)).toEqual({ live: 'online', 'stale lately': 'offline', dead: 'offline' })
  })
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
    await beatenAgo(k, DEAD_MS + 500)
    expect((await claim(k)).ok).toBe(true)
    expect(await livePresence(k)).toBeTruthy() // before anything else beats it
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

/** The next write of a row that makes a claim lands at once, and is answered when `answer` is called. */
function slowClaim(k: Key) {
  const the = FiscalPresence as any
  const real = the.updateOne
  let answer!: () => void
  const wait = new Promise<void>(r => { answer = r })
  let landed!: () => void
  const there = new Promise<void>(r => { landed = r })
  // The insert of a device that has a row is refused at once: the slow one is the write after it.
  the.updateOne = (...a: any[]) => ({ exec: async () => { const r = await real.apply(the, a).exec(); the.updateOne = real; landed(); await wait; return r } })
  const done = claim(k)
  return { there, done, letCome: () => answer(), answer: async () => { answer(); expect((await done).ok).toBe(true) } }
}

describe('what memory keeps of a claim (#1630)', () => {
  /** Its row went, it is claimed back, that answer is slower than one heartbeat, and a print begins in between. */
  async function claimedBackSlowly() {
    const k = key()
    await claim(k)
    const before = watchDevice(k)
    await FiscalPresence.deleteOne(k).exec()
    expect((await beat(k))[0].reason).toBe('released')
    await Bun.sleep(5)
    const back = slowClaim(k)
    await back.there
    expect(await beat(k)).toEqual([])
    const print = watchDevice(k)
    expect([before.lost(), print.lost(), await print.alone()]).toEqual([true, false, true])
    return { k, before, print, back }
  }

  it('a print begun before the slow answer to the claim it stands on is not cut by that answer', async () => {
    const { k, before, print, back } = await claimedBackSlowly()
    await back.answer()
    expect([print.lost(), await print.alone(), before.lost()]).toEqual([false, true, true])
    expect(await beat(k)).toEqual([])
    expect(print.lost()).toBe(false)
  })

  for (const [how, reason, goes] of [
    ['went again', 'released', (k: Key) => FiscalPresence.deleteOne(k).exec()],
    ['was taken by another', 'taken_over', (k: Key) => FiscalPresence.updateOne(k, { $set: { connId: 'theirs', podId: 'another#1' } }).exec()],
  ] as const) {
    it(`and where its row ${how} before that answer: lost at the next heartbeat, and a print is told before it asks for more`, async () => {
      const { k, print, back } = await claimedBackSlowly()
      await goes(k)
      await back.answer()
      expect(await print.alone()).toBe(false)
      expect((await beat(k))[0].reason).toBe(reason)
      expect([print.lost(), watchDevice(k).lost()]).toEqual([true, true])
    })
    it(`and where a heartbeat has heard that its row ${how}: the answer that comes after does not make it held again`, async () => {
      const { k, print, back } = await claimedBackSlowly()
      await goes(k)
      expect((await beat(k))[0].reason).toBe(reason)
      await back.answer()
      expect([print.lost(), watchDevice(k).lost(), (await beat(k))[0].reason]).toEqual([true, true, reason])
    })
  }

  it('its row went again and it was claimed back once more, and only then the first answer comes: the later claim stands', async () => {
    const { k, print, back } = await claimedBackSlowly()
    await FiscalPresence.deleteOne(k).exec()
    expect((await beat(k))[0].reason).toBe('released')
    await Bun.sleep(5)
    expect((await claim(k)).ok).toBe(true)
    const next = watchDevice(k)
    await back.answer()
    expect([print.lost(), next.lost(), await next.alone()]).toEqual([true, false, true])
  })

  it('a claim that takes over what another connection claimed here while it was asking stands as its own', async () => {
    const k = key()
    const the = FiscalPresence as any
    const real = the.updateOne
    the.updateOne = (...a: any[]) => ({ exec: async () => { the.updateOne = real; await claim(k, 'tab', 'conn-2'); return real.apply(the, a).exec() } })
    try { expect((await claim(k)).ok).toBe(true) } finally { the.updateOne = real }
    expect((await rowOf(k)).connId).toBe('conn-1')
    expect(await watchDevice(k).alone()).toBe(true)
  })

  for (const from of ['a free device', 'its own row of a connection before']) it(`#1637: the answer to a claim of ${from} that comes after a later one of another connection: the later one stands, and prints`, async () => {
    const k = key()
    if (from !== 'a free device') await claim(k, 'tab', 'conn-0')
    const old = slowClaim(k)
    await old.there
    expect((await claim(k, 'tab', 'conn-2')).ok).toBe(true)
    const print = watchDevice(k)
    old.letCome()
    const said = await old.done
    expect([said.ok, (said as any).holder?.connId]).toEqual([false, 'conn-2'])
    expect([print.lost(), await print.alone(), await watchDevice(k).alone()]).toEqual([false, true, true])
    expect(await heartbeatPresence([{ ...k, connId: 'conn-2' }])).toEqual([])
    expect(await watchDevice(k).alone()).toBe(true)
  })

  it('#1637: the old connection asks again, its row still its own, and the answer comes after the new one claimed: the new one stands', async () => {
    const k = key()
    await claim(k)
    const the = FiscalPresence as any
    const real = the.updateOne
    let writes = 0
    the.updateOne = (...a: any[]) => ({ exec: async () => {
      const r = await real.apply(the, a).exec().catch((e: unknown) => { if (++writes) throw e })
      // The insert was refused, and the heartbeat of its own row has landed.
      the.updateOne = real
      expect((await claim(k, 'tab', 'conn-2')).ok).toBe(true)
      return r
    } })
    const said = await claim(k).finally(() => { the.updateOne = real })
    expect([writes, said.ok, (said as any).holder?.connId, await watchDevice(k).alone()]).toEqual([1, false, 'conn-2', true])
  })

  it('#1637: nor does a heartbeat of the old connection, answered after the new one claimed, put the old one back', async () => {
    const k = key()
    await claim(k)
    await FiscalPresence.deleteOne(k).exec()
    expect((await beat(k))[0].reason).toBe('released')
    // Its row is its own again, unknown to memory, and the heartbeat that finds it so is slow.
    await FiscalPresence.collection.insertOne({ orgId: new mongoose.Types.ObjectId(k.orgId), deviceNumber: k.deviceNumber, deviceId: new mongoose.Types.ObjectId(), kind: 'user', label: 'tab', instanceId: 'tab', podId: 'x', connId: 'conn-1', connectedAt: new Date(), heartbeatAt: new Date() } as any)
    const the = FiscalPresence as any
    const real = the.updateOne
    let writes = 0
    the.updateOne = (...a: any[]) => ({ exec: async () => {
      const r = await real.apply(the, a).exec()
      if (++writes === 2) { the.updateOne = real; expect((await claim(k, 'tab', 'conn-2')).ok).toBe(true) }
      return r
    } })
    try { await beat(k) } finally { the.updateOne = real }
    expect(writes).toBe(2)
    expect((await rowOf(k)).connId).toBe('conn-2')
    expect(await watchDevice(k).alone()).toBe(true)
  })

  it('a claim is another one though the clock, set back, gives it the moment of the one before', async () => {
    const k = key()
    setSystemTime(new Date())
    await claim(k)
    const before = watchDevice(k)
    await FiscalPresence.deleteOne(k).exec()
    await claim(k)
    expect([before.lost(), watchDevice(k).lost()]).toEqual([true, false])
  })

  it('and one of that moment whose answer was lost, after its row was seen to be gone, is its own again', async () => {
    const k = key()
    setSystemTime(new Date())
    await claim(k)
    const before = watchDevice(k)
    await FiscalPresence.deleteOne(k).exec()
    await beat(k)
    const back = slowClaim(k)
    await back.there // its answer never comes
    expect(await beat(k)).toEqual([])
    const after = watchDevice(k)
    expect([before.lost(), after.lost(), await after.alone()]).toEqual([true, false, true])
    await back.answer()
  })

  it('its row went unseen, its claim back was not answered, and its page asks again before any heartbeat: the print from before is lost, a new one is not', async () => {
    const k = key()
    await claim(k)
    const before = watchDevice(k)
    await Bun.sleep(5)
    await FiscalPresence.deleteOne(k).exec()
    const back = slowClaim(k)
    await back.there // its answer never comes
    expect((await claim(k)).ok).toBe(true)
    const after = watchDevice(k)
    expect([before.lost(), after.lost(), await after.alone()]).toEqual([true, false, true])
    await back.answer()
  })

  it('a row taken by another between its read and its heartbeat is not answered ok', async () => {
    const k = key()
    await claim(k)
    const the = FiscalPresence as any
    const real = the.findOne
    the.findOne = (...a: any[]) => {
      the.findOne = real
      return { lean: () => ({ exec: async () => {
        const row = await real.apply(the, a).lean().exec()
        await FiscalPresence.updateOne(k, { $set: { connId: 'theirs', instanceId: 'their tab', podId: 'another#1' } }).exec()
        return row
      } }) }
    }
    try { expect((await claim(k)).ok).toBe(false) } finally { the.findOne = real }
    expect((await rowOf(k)).connId).toBe('theirs')
  })

  it('who takes a device over inherits nothing of the row before: no word to let go, no till, no address', async () => {
    const k = key()
    const deviceId = String(new mongoose.Types.ObjectId())
    await claimPresence({ ...k, deviceId }, { kind: 'desktop', label: 'till', desktopId: 'its-till' }, { connId: 'conn-0', podAddr: 'http://pod-b:4001' })
    await FiscalPresence.updateOne(k, { $set: { evict: { reason: 'desktop_revoked', at: new Date() } } }).exec()
    expect((await claimPresence({ ...k, deviceId }, { kind: 'user', label: 'boss', userId: 'u', instanceId: 'tab' }, { connId: 'conn-1' }, { takeover: true })).ok).toBe(true)
    const row = await rowOf(k)
    expect([row.evict, row.desktopId, row.podAddr, row.kind]).toEqual([undefined, undefined, undefined, 'user'])
    expect(await beat(k)).toEqual([])
    expect(await watchDevice(k).alone()).toBe(true)
  })
})
