import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { config } from 'config'
import { appNameOf, mongoose } from 'db/connection'
import { SchedulerLease } from 'db/models'
import { takeOverFromGone } from 'services/scheduler/dead-holders'
import { setupTestDB, teardownTestDB, testDbUri } from '../setup'

/**
 * FR-20.127 (B52): the leases of an API whose end the supervisor read are taken over at once, and no other's; and never
 * while a write of that API can still land. With a real database: connections that carry a name, one of them gone in the
 * middle of a write. Two real APIs: `two-real/handover.test.ts`.
 */
const OWN = 'a'.repeat(32)
const GONE = 'b'.repeat(32)
const OTHER = 'c'.repeat(32)
const HOUR = 3_600_000

const clients: mongoose.mongo.MongoClient[] = []
/** ⚠ The test's own database: `config.mongodb.uri` is the shared one of this machine. An API's connections, as `connectDB` names them. */
async function api(instance: string) {
  const c = new mongoose.mongo.MongoClient(testDbUri(), { appName: appNameOf(instance), maxPoolSize: 2 })
  clients.push(c)
  await c.connect()
  await c.db().command({ ping: 1 })
  return c
}
const lease = (job: string, holder: string) => SchedulerLease.create({ _id: job, holder, leaseUntil: new Date(Date.now() + HOUR), takenAt: new Date() })
const free = async () => (await SchedulerLease.find({ leaseUntil: { $lt: new Date() } }).lean().exec()).map(l => l._id).sort()

const role = config.node.role
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
beforeEach(async () => {
  ;(config.node as { role: string }).role = 'master'
  await SchedulerLease.deleteMany({})
  await api(OWN)
})
afterEach(async () => {
  ;(config.node as { role: string }).role = role
  await Promise.all(clients.splice(0).map(c => c.close(true)))
})

describe('the leases of an API that is gone (FR-20.127)', () => {
  it('are free at once, and nobody else\'s: not a live one\'s with the same process number, not one\'s with no name', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    await lease('outbox', `shop#4711#${GONE}`)
    await lease('seal-key', `shop#4711#${OTHER}`)
    await lease('move-worker', 'shop#4711')
    expect((await takeOverFromGone([GONE], { own: OWN })).sort()).toEqual(['outbox', 'retention'])
    expect(await free()).toEqual(['outbox', 'retention'])
  })

  it('stay on global, with no name of one\'s own, and when nobody is named', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    expect(await takeOverFromGone([], { own: OWN })).toEqual([])
    expect(await takeOverFromGone([GONE])).toEqual([])
    ;(config.node as { role: string }).role = 'global'
    expect(await takeOverFromGone([GONE], { own: OWN })).toEqual([])
    expect(await free()).toEqual([])
  })

  it('a write that is still on its way when its API is gone is ended first: it never lands after the takeover', async () => {
    const rows = mongoose.connection.db!.collection('late_writes')
    await rows.deleteMany({})
    await rows.insertOne({ _id: 'row' as any, by: 'before' })
    await lease('retention', `shop#4711#${GONE}`)
    const dead = await api(GONE)
    // It takes 3 s to reach its write, and as long again when the row has changed meanwhile.
    const late = dead.db().collection('late_writes').updateOne({ $where: 'sleep(3000) || true' }, { $set: { by: 'the one that is gone' } }).catch(() => undefined)
    await Bun.sleep(300)
    await dead.close(true)
    await late
    const at = Date.now()
    expect(await takeOverFromGone([GONE], { own: OWN })).toEqual(['retention'])
    expect(Date.now() - at).toBeLessThan(2_500)
    await rows.updateOne({ _id: 'row' as any }, { $set: { by: 'the new one' } })
    await Bun.sleep(9_000)
    expect((await rows.findOne({}))!.by).toBe('the new one')
    await rows.drop()
  }, 30_000)

  it('stay while a connection of its name stays, idle too, and when the database does not show one\'s own', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    const stays = await api(GONE)
    const at = Date.now()
    expect(await takeOverFromGone([GONE], { own: OWN, withinMs: 600 })).toEqual([])
    expect(Date.now() - at).toBeLessThan(1_500)
    await stays.close(true)
    expect(await takeOverFromGone([GONE], { own: OTHER })).toEqual([])
    expect(await free()).toEqual([])
    expect(await takeOverFromGone([GONE], { own: OWN })).toEqual(['retention'])
  }, 30_000)
})
