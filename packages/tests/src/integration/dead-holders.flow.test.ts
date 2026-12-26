import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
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
/** What a dead API's writes are seen on. */
const ROWS = 'late_writes'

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
const by = async () => (await mongoose.connection.db!.collection(ROWS).findOne({}))!.by
/** A write of an API that takes `ms` to reach its row, and the end of that API while it is on its way. */
async function diesWriting(ms: number, after: number): Promise<void> {
  const dead = await api(GONE)
  const late = dead.db().collection(ROWS).updateOne({ $where: `sleep(${ms}) || true` }, { $set: { by: 'the one that is gone' } }).catch(() => undefined)
  await Bun.sleep(after)
  await dead.close(true)
  await late
}
const free = async () => (await SchedulerLease.find({ leaseUntil: { $lt: new Date() } }).lean().exec()).map(l => l._id).sort()

const role = config.node.role
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
beforeEach(async () => {
  ;(config.node as { role: string }).role = 'master'
  await SchedulerLease.deleteMany({})
  await mongoose.connection.db!.collection(ROWS).deleteMany({})
  await mongoose.connection.db!.collection(ROWS).insertOne({ _id: 'row' as any, by: 'before' })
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

  // Ruling 30: a sale's `printed` that is a moment late is worth more than the moment.
  it('a write of it that ends within a second lands, and then they are free', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    await diesWriting(1_500, 800)
    expect(await by()).toBe('before')
    expect(await takeOverFromGone([GONE], { own: OWN })).toEqual(['retention'])
    expect(await by()).toBe('the one that is gone')
  }, 30_000)

  it('a write that takes longer is ended: it never lands after the takeover', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    // As long again when the row has changed meanwhile.
    await diesWriting(3_000, 300)
    const at = Date.now()
    expect(await takeOverFromGone([GONE], { own: OWN })).toEqual(['retention'])
    expect(Date.now() - at).toBeGreaterThan(950)
    expect(Date.now() - at).toBeLessThan(2_500)
    await mongoose.connection.db!.collection(ROWS).updateOne({ _id: 'row' as any }, { $set: { by: 'the new one' } })
    await Bun.sleep(9_000)
    expect(await by()).toBe('the new one')
  }, 30_000)

  it('a transaction it left open is ended with it, and holds nothing', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    // A process of its own: a client that is closed ends its transactions itself.
    const child = Bun.spawn([process.execPath, '-e', `
      const { mongoose } = await import('db/connection')
      const c = await new mongoose.mongo.MongoClient(${JSON.stringify(testDbUri())}, { appName: ${JSON.stringify(appNameOf(GONE))} }).connect()
      const s = c.startSession(); s.startTransaction()
      await c.db().collection('${ROWS}').updateOne({ _id: 'row' }, { $set: { by: 'the one that is gone' } }, { session: s })
      console.log('open'); setInterval(() => {}, 1000)`], { stdout: 'pipe', stderr: 'inherit', cwd: import.meta.dir })
    expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toContain('open')
    child.kill('SIGKILL')
    await child.exited
    expect(await takeOverFromGone([GONE], { own: OWN })).toEqual(['retention'])
    await mongoose.connection.db!.collection(ROWS).updateOne({ _id: 'row' as any }, { $set: { by: 'the new one' } }, { maxTimeMS: 1_000 })
    expect(await by()).toBe('the new one')
  }, 60_000)

  it('leases that cannot be written hold nobody up: they stay, and lapse', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    const holds = await mongoose.startSession()
    holds.startTransaction()
    await SchedulerLease.updateOne({ _id: 'retention' }, { $set: { takenAt: new Date(0) } }, { session: holds })
    const at = Date.now()
    const answer = await Promise.race([takeOverFromGone([GONE], { own: OWN }), Bun.sleep(6_000).then(() => 'still waits')])
    await holds.abortTransaction()
    await holds.endSession()
    expect(answer).toEqual([])
    expect(Date.now() - at).toBeLessThan(3_500)
    await Bun.sleep(300)
    expect(await free()).toEqual([])
  }, 30_000)

  it('stay when the look fails, and when it never answers', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    const client = mongoose.connection.getClient()
    for (const answer of [() => Promise.reject(new Error('not authorized')), () => new Promise(() => {})]) {
      const admin = spyOn(client, 'db').mockImplementation((() => ({ aggregate: () => ({ toArray: answer }) })) as any)
      const at = Date.now()
      expect(await takeOverFromGone([GONE], { own: OWN, withinMs: 500 })).toEqual([])
      expect(Date.now() - at).toBeLessThan(2_000)
      admin.mockRestore()
    }
    expect(await free()).toEqual([])
  }, 30_000)

  it('one another process has taken meanwhile is not taken from it; and an API is never gone to itself', async () => {
    await lease('retention', `shop#4711#${GONE}`)
    await lease('outbox', `shop#4711#${GONE}`)
    await lease('seal-key', `shop#4711#${OWN}`)
    const stays = await api(GONE)
    const taken = takeOverFromGone([GONE, OWN], { own: OWN })
    await Bun.sleep(300)
    await SchedulerLease.updateOne({ _id: 'outbox' }, { $set: { holder: `shop#4712#${OTHER}` } })
    await stays.close(true)
    expect(await taken).toContain('retention')
    expect(await free()).toEqual(['retention'])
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
