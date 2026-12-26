import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mongoose } from 'db/connection'
import { FiscalDevice, FiscalPresence } from 'db/models'
import { devicesBeingLetGo, devicesHeldBy } from 'services/biz/desktop/till-bridges.service'
import { DEAD_MS, claimPresence, heartbeatPresence, livePresence, livePresenceByDevice, markUnheldDevicesOffline, nextConnId, noteTwoPcs, releasePresence, watchDevice } from 'services/biz/fiscal-presence.service'
import { moment } from 'services/biz/hot-path-key'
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

/** While `go` writes for the first time: `before` it is done, and `after` it is done but not answered. */
async function aroundItsWrite<T>(go: () => Promise<T>, { before, after }: { before?: () => Promise<unknown>; after?: () => Promise<unknown> }): Promise<T> {
  const the = FiscalPresence as any
  const real = the.updateOne
  the.updateOne = (...a: any[]) => ({ exec: async () => {
    the.updateOne = real
    await before?.()
    const r = await real.apply(the, a).exec()
    await after?.()
    return r
  } })
  try { return await go() } finally { the.updateOne = real }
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

  /** The next read of a row is done, and `meanwhile` runs before it is answered. */
  function atTheNextRead(meanwhile: () => Promise<unknown>) {
    const the = FiscalPresence as any
    const real = the.findOne
    the.findOne = (...a: any[]) => {
      the.findOne = real
      return { lean: () => ({ exec: async () => { const r = await real.apply(the, a).lean().exec(); await meanwhile(); return r } }) }
    }
  }

  it('#1641: the row goes while the claim asks whose it is: it claims again, and is no failed registration', async () => {
    const k = key()
    const said = await aroundItsWrite(() => claim(k), { after: async () => { await claim(k, 'tab', 'conn-2'); await FiscalPresence.deleteOne(k).exec() } })
    expect([said.ok, (await rowOf(k)).connId, await watchDevice(k).alone()]).toEqual([true, 'conn-1', true])
  })

  it('#1641: and a print begun on the claim whose row went stays lost', async () => {
    const k = key()
    setSystemTime(new Date())
    const its: Date[] = []
    await aroundItsWrite(() => claim(k), { after: async () => { its.push((await rowOf(k)).connectedAt); await claim(k, 'tab', 'conn-2'); await FiscalPresence.deleteOne(k).exec() } })
    expect(+(await rowOf(k)).connectedAt).not.toBe(+its[0])
  })

  it('#1641: nor is it held by a line of its own that came meanwhile, for a row that went too', async () => {
    const k = key()
    const said = await aroundItsWrite(() => claim(k), { after: async () => {
      await claim(k, 'tab', 'conn-2')
      await FiscalPresence.deleteOne(k).exec()
      atTheNextRead(async () => { await claim(k); await FiscalPresence.deleteOne(k).exec() })
    } })
    expect([said.ok, await watchDevice(k).alone()]).toEqual([true, true])
  })

  it('#1641: whose device it took over is still said after it had to claim again', async () => {
    const k = key()
    await claim(k, 'their tab', 'theirs')
    await FiscalPresence.updateOne(k, { $set: { podId: 'another#1' } }).exec()
    const boss = (connId: string) => claimPresence({ ...k, deviceId: String(new mongoose.Types.ObjectId()) }, { kind: 'user', label: 'boss', instanceId: 'boss' }, { connId }, { takeover: true })
    const the = FiscalPresence as any
    const real = the.updateOne
    let writes = 0
    the.updateOne = (...a: any[]) => ({ exec: async () => {
      writes++
      const r = await real.apply(the, a).exec() // the first one is refused: the device has a row
      the.updateOne = real
      await boss('conn-2')
      await FiscalPresence.deleteOne(k).exec()
      return r
    } })
    const said = await boss('conn-1').finally(() => { the.updateOne = real })
    expect([writes, said.ok, (said as any).previous?.connId]).toEqual([2, true, 'theirs'])
  })

  it('#1641: another connection\'s claim of the very same moment is told by its connection', async () => {
    const k = key()
    setSystemTime(new Date())
    const said = await aroundItsWrite(() => claim(k), { after: () => claim(k, 'tab', 'conn-2') })
    expect([said.ok, (said as any).holder?.connId, await watchDevice(k).alone()]).toEqual([false, 'conn-2', true])
  })

  it('#1641: the row is its own by a later claim, not answered yet: it stands by that one', async () => {
    const k = key()
    let again!: ReturnType<typeof slowClaim>
    const said = await aroundItsWrite(() => claim(k), { after: async () => {
      await claim(k, 'tab', 'conn-2')
      await Bun.sleep(5)
      again = slowClaim(k)
      await again.there
    } })
    expect([said.ok, await watchDevice(k).alone()]).toEqual([true, true])
    await again.answer()
    expect(await watchDevice(k).alone()).toBe(true)
  })

  it('#1641: one more connection claims while the row is read: the row is read again', async () => {
    const k = key()
    const said = await aroundItsWrite(() => claim(k), {
      before: async () => { await claim(k, 'tab', 'conn-2'); await FiscalPresence.deleteOne(k).exec() },
      after: async () => atTheNextRead(() => claim(k, 'tab', 'conn-3')),
    })
    expect([said.ok, (said as any).holder?.connId, (await rowOf(k)).connId, await watchDevice(k).alone()]).toEqual([false, 'conn-3', 'conn-3', true])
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

describe('a connection never takes a device from a later one of the same page or till (#1641)', () => {
  /** The row as the tab's other connection wrote it, `ms` ago by the database's clock; `null`: as an older version did. */
  async function rowOfTheOther(k: Key, connId: string, ms: number | null, over: Record<string, unknown> = {}) {
    await FiscalPresence.collection.insertOne({ orgId: new mongoose.Types.ObjectId(k.orgId), deviceNumber: k.deviceNumber, deviceId: new mongoose.Types.ObjectId(), kind: 'user', label: 'tab', instanceId: 'tab', podId: 'another#1', connId, connectedAt: new Date(), heartbeatAt: new Date(), ...over } as any)
    if (ms !== null) await FiscalPresence.updateOne(k, [{ $set: { takenAt: { $subtract: ['$$NOW', ms] } } }] as any).exec()
  }
  const ask = (k: Key, conn: Parameters<typeof claimPresence>[2], opts = {}) =>
    claimPresence({ ...k, deviceId: String(new mongoose.Types.ObjectId()) }, { kind: 'user', label: 'tab', instanceId: 'tab' }, conn, opts)
  const openedAgo = (ms: number) => { const m = moment(); return { wall: m.wall - ms, steady: m.steady - ms } }

  it('here: by the order they were opened in, though the later one\'s claim is not answered yet', async () => {
    const [older, later] = [nextConnId(), nextConnId()]
    const k = key()
    await rowOfTheOther(k, later, null)
    const said = await ask(k, { connId: older })
    expect([said.ok, (said as any).holder.connId, (await rowOf(k)).connId]).toEqual([false, later, later])
    const other = key()
    await rowOfTheOther(other, older, 0)
    expect((await ask(other, { connId: later, openedAt: openedAgo(60_000) })).ok).toBe(true)
  })

  it('here: nor where the later one\'s row has gone, and it holds the device again at once', async () => {
    const [older, later] = [nextConnId(), nextConnId()]
    const k = key()
    expect((await ask(k, { connId: later })).ok).toBe(true)
    await FiscalPresence.deleteOne(k).exec()
    expect((await ask(k, { connId: older })).ok).toBe(false)
    expect(await rowOf(k)).toBeNull()
    expect((await ask(k, { connId: later }, { back: true })).ok).toBe(true)
    expect(await watchDevice(k).alone()).toBe(true)
  })

  it('here: a row that it put in where the later one\'s had just gone is taken out again, or the device is held by nobody', async () => {
    const [older, later] = [nextConnId(), nextConnId()]
    const k = key()
    const said = await aroundItsWrite(() => ask(k, { connId: older }), { before: async () => { await ask(k, { connId: later }); await FiscalPresence.deleteOne(k).exec() } })
    expect([said.ok, (said as any).holder.connId, await rowOf(k)]).toEqual([false, later, null])
  })

  it('here: only of the same page or till. An admin takes over from a page that was opened after his', async () => {
    const [older, later] = [nextConnId(), nextConnId()]
    for (const instanceId of ['boss', undefined]) {
      const k = key()
      const by = (connId: string, tab?: string) => claimPresence({ ...k, deviceId: String(new mongoose.Types.ObjectId()) }, { kind: 'user', label: 'x', instanceId: tab }, { connId }, { takeover: true })
      expect((await by(later, instanceId && 'tab')).ok).toBe(true)
      expect([(await by(older, instanceId)).ok, (await rowOf(k)).connId]).toEqual([true, older])
    }
  })

  it('here: the earlier one\'s row, found while the later one asks whose the device is, is taken', async () => {
    const [older, later] = [nextConnId(), nextConnId()]
    const k = key()
    const said = await aroundItsWrite(() => ask(k, { connId: later }), { after: async () => { await FiscalPresence.deleteOne(k).exec(); await ask(k, { connId: older }) } })
    expect([said.ok, (await rowOf(k)).connId, await watchDevice(k).alone()]).toEqual([true, later, true])
  })

  for (const [what, ms, opened, opts, ok] of [
    ['taken since this one opened: the later one\'s', 1_000, 5_000, {}, false],
    ['taken before this one opened: this one is the later', 5_000, 1_000, {}, true],
    ['of a moment to come, by a clock that was set back: not kept off by it', -3_600_000, 5_000, {}, true],
    ['of an older version, which does not say: taken, as before', null, 5_000, {}, true],
    ['and one that only takes its own row back takes none from another process', 5_000, 1_000, { back: true }, false],
  ] as const) it(`in another process, ${what}`, async () => {
    const k = key()
    await rowOfTheOther(k, 'theirs', ms)
    expect((await ask(k, { connId: nextConnId(), openedAt: openedAgo(opened) }, opts)).ok).toBe(ok)
    expect((await rowOf(k)).connId === 'theirs').toBe(!ok)
  })

  // ── #1649 ──
  /** While `go` asks since when the row is taken: each question is `there` ms on its way, and each of the first `slow` answers `back` ms. */
  async function overASlowLine<T>(go: () => Promise<T>, { there = 0, back = 0, slow = Infinity }): Promise<T> {
    const the = FiscalPresence as any
    const real = { findOne: the.findOne, exists: the.exists }
    let asked = 0
    for (const m of ['findOne', 'exists'] as const) the[m] = (...a: any[]) => {
      const q = real[m].apply(the, a)
      if (m === 'findOne' ? !a[1]?.now : !JSON.stringify(a[0]).includes('takenAt')) return q
      const exec = q.exec.bind(q)
      q.exec = async () => { await Bun.sleep(there); const r = await exec(); if (asked++ < slow) await Bun.sleep(back); return r }
      return q
    }
    try { return await go() } finally { Object.assign(the, real) }
  }

  it('#1649, in another process: taken since this one opened, and the question is slow on its way: refused all the same', async () => {
    const k = key()
    const openedAt = moment()
    await Bun.sleep(50)
    await rowOfTheOther(k, 'theirs', 0)
    const said = await overASlowLine(() => ask(k, { connId: nextConnId(), openedAt }), { there: 600 })
    expect([said.ok, (await rowOf(k)).connId]).toEqual([false, 'theirs'])
  })

  it('#1649, in another process: taken just before this one opened, and one answer is slow: asked again, and this one has the device', async () => {
    const k = key()
    await rowOfTheOther(k, 'theirs', 300)
    expect((await overASlowLine(() => ask(k, { connId: nextConnId(), openedAt: moment() }), { back: 600, slow: 1 })).ok).toBe(true)
  })

  it('#1649, in another process: and where every answer is slow, it is refused once, and the next one it opens is not', async () => {
    const k = key()
    await rowOfTheOther(k, 'theirs', 300)
    const slowly = () => overASlowLine(() => ask(k, { connId: nextConnId(), openedAt: moment() }), { back: 600 })
    const from = performance.now()
    expect((await slowly()).ok).toBe(false)
    expect(performance.now() - from).toBeLessThan(10_000)
    await Bun.sleep(1_000)
    expect((await slowly()).ok).toBe(true)
  })

  it('#1649, in another run of this process: its number says nothing of the order here, however high', async () => {
    const k = key()
    await rowOfTheOther(k, `${randomUUID()}:9999999`, 5_000)
    expect((await ask(k, { connId: nextConnId(), openedAt: openedAgo(1_000) })).ok).toBe(true)
  })

  it('#1649, in another process: the row is another page\'s by the time it is asked: that page is said, not this one\'s own', async () => {
    const k = key()
    await rowOfTheOther(k, 'theirs', 5_000)
    const the = FiscalPresence as any
    const real = the.findOne
    // The row as it was read, and another page has the device before the question goes out.
    the.findOne = (...a: any[]) => {
      the.findOne = real
      const q = real.apply(the, a), exec = q.exec.bind(q)
      q.exec = async () => { const read = await exec(); await FiscalPresence.updateOne(k, { $set: { connId: 'a guest', instanceId: 'guest' }, $currentDate: { takenAt: true, heartbeatAt: true } }).exec(); return read }
      return q
    }
    const said = await ask(k, { connId: nextConnId(), openedAt: openedAgo(1_000) }).finally(() => { the.findOne = real })
    expect([said.ok, (said as any).holder.instanceId]).toEqual([false, 'guest'])
  })

  it('#1649, here: a later one whose answer was lost, and that memory has by its row, is known for the page\'s own', async () => {
    const [older, later] = [nextConnId(), nextConnId()]
    const k = key()
    await rowOfTheOther(k, later, 0)
    expect((await ask(k, { connId: later })).ok).toBe(true)
    await FiscalPresence.deleteOne(k).exec()
    expect([(await ask(k, { connId: older })).ok, await rowOf(k)]).toEqual([false, null])
  })

  it('#1649: that two PCs want a device is kept on its row alone, and only while it is that till\'s', async () => {
    const [mine, theirs] = [key(), key()]
    for (const k of [mine, theirs]) await rowOfTheOther(k, 'x', 0, { kind: 'desktop', desktopId: 'till' })
    await noteTwoPcs(theirs, 'another till')
    expect((await rowOf(theirs)).twinAt).toBeUndefined()
    await noteTwoPcs(theirs, 'till')
    expect([!!(await rowOf(mine)).twinAt, !!(await rowOf(theirs)).twinAt]).toEqual([false, true])
  })

  it('#1649: a connection lets go of its row in its own organisation alone', async () => {
    const [mine, theirs] = [key(), key()]
    for (const k of [mine, theirs]) await rowOfTheOther(k, 'same', 0)
    expect([await releasePresence(theirs, 'same'), await rowOf(theirs), !!await rowOf(mine)]).toEqual([true, null, true])
  })

  it('each claim says since when, by the database\'s clock, and a heartbeat does not change it', async () => {
    setClock(-3_600_000)
    const k = key()
    await ask(k, { connId: 'conn-0' })
    const ofNow = () => FiscalPresence.exists({ ...k, takenAt: { $exists: true }, $expr: { $lt: [{ $abs: { $subtract: ['$$NOW', '$takenAt'] } }, 5_000] } }).exec()
    expect(await ofNow()).toBeTruthy()
    await FiscalPresence.updateOne(k, [{ $set: { takenAt: { $subtract: ['$$NOW', 60_000] } } }] as any).exec()
    await heartbeatPresence([{ ...k, connId: 'conn-0' }])
    expect(await ofNow()).toBeNull()
    await ask(k, { connId: 'conn-1' })
    expect(await ofNow()).toBeTruthy()
  })
})
