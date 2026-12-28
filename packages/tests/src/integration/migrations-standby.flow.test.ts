import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { mongoose } from 'db/connection'
import { runMigrations, checksumOf, COLLECTION, WRITE_LAG_MS, MigrationChecksumError, MigrationLockError, finishMarked } from 'migrations/runner'
import { besideNow, finishMarkedSteps, forgetStartMigrations, migrateAtStart, runMarkedAgain, startMigrationsHealth } from 'migrations/start'
import type { Migration, MigrationContext } from 'migrations/types'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * B51 (FR-20.20, `docs/architecture/updates-without-a-gap.md`, "The database across the handover"): the run of an API
 * that stands by beside the version that serves. Only the steps marked as safe beside it run (`registry.ts#BESIDE`);
 * a contract step is held; any other step that waits is said and not run, with every step after it (the update is
 * then a restart, row 7). The same run once more, as the API begins to serve, takes each marked step again over only
 * what the version before wrote since its last run began: by an index, never a scan of the collection, so it takes
 * seconds of the hold however long the first took. The last test times that over a large collection.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => {
  await db().collection(BIG).drop().catch(() => undefined)
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  forgetStartMigrations()
  await clearCollections()
})

const db = () => mongoose.connection.db!
const recorded = async () => (await db().collection(COLLECTION).find({ _id: { $nin: ['__lock__', '__beside_lock__'] as any } }).sort({ _id: 1 }).toArray()).map(r => String(r._id))
const record = (id: string) => db().collection(COLLECTION).findOne({ _id: id as any }) as Promise<any>

/** A migration that counts its runs, and keeps the `since` each was given. */
function counting(id: string, sink: Array<{ id: string; since?: Date }>, extra: Partial<Migration> = {}): Migration {
  return { id, description: `test ${id}`, async up(ctx: MigrationContext) { sink.push({ id, since: ctx.since }) }, ...extra }
}

/**
 * Every change the database records while `run` runs, a write of the lock included: read from a change stream opened,
 * and its cursor made on the server, before it.
 */
async function writesDuring(run: () => Promise<unknown>): Promise<string[]> {
  const stream = db().watch([], { showExpandedEvents: true })
  const seen: string[] = []
  try {
    const early: any = await stream.tryNext()
    if (early) seen.push(`before the run: ${early.operationType}`)
    await run()
    for (let quiet = 0; quiet < 3;) {
      const e: any = await stream.tryNext()
      if (e) seen.push(`${e.operationType} ${e.ns?.coll ?? ''}`.trim())
      else quiet++
    }
  } finally {
    await stream.close()
  }
  return seen
}

describe('B51: the runner of a standby', () => {
  it('runs the marked steps only, under a lock of their own, and holds a contract step', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const locks: string[] = []
    const migrations = [
      counting('0001-mark', ran, { beside: true }),
      counting('0002-drop', ran, { contract: true }),
      // What the database holds of the locks while a marked step runs.
      { ...counting('0003-mark', ran, { beside: true }), async up(ctx: MigrationContext) { ran.push({ id: '0003-mark', since: ctx.since }); locks.push(...(await ctx.db.collection(COLLECTION).find({ _id: { $in: ['__lock__', '__beside_lock__'] } }).toArray()).map((l: any) => String(l._id))) } },
    ]
    let res!: Awaited<ReturnType<typeof runMigrations>>
    // What it writes: its lock, and the records of the marked steps it ran (the stream sees writes: the next test's [] is no blind spot).
    const writes = await writesDuring(async () => { res = await runMigrations({ db: db(), migrations, standby: true, appVersion: '0.1.20' }) })
    expect(writes).toEqual(expect.arrayContaining(['insert _migrations', 'update _migrations', 'delete _migrations']))
    expect(writes.every(w => w.endsWith(' _migrations'))).toBe(true)
    expect(ran.map(r => r.id)).toEqual(['0001-mark', '0003-mark'])
    expect(ran.every(r => r.since === undefined)).toBe(true)
    expect(res.applied).toEqual(['0001-mark', '0003-mark'])
    expect(res.held).toEqual(['0002-drop'])
    expect(res.waiting).toEqual([])
    // Its own lock, never the migrations' lock, which the version that serves takes at every start.
    expect(locks).toEqual(['__beside_lock__'])
    expect(await recorded()).toEqual(['0001-mark', '0003-mark'])
    const rec = await record('0001-mark')
    expect(rec.appVersion).toBe('0.1.20')
    expect(rec.ranFrom).toBeInstanceOf(Date)
    expect(rec.finishedAt).toBeUndefined()
    expect(await record('__lock__')).toBeNull()
    expect(await record('__beside_lock__')).toBeNull()
  })

  it('says which marked step runs, only while it runs: not while it waits for the lock, nor for one that failed', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const said: Array<string | null> = []
    const at: string[] = []
    const migrations = [
      { ...counting('0001-mark', ran, { beside: true }), async up() { at.push(`up after ${said.join()}`) } },
      { ...counting('0002-mark', ran, { beside: true }), async up() { throw new Error('the step failed') } },
    ]
    await db().collection(COLLECTION).insertOne({ _id: '__beside_lock__' as any, owner: 'another-machine:1', expiresAt: new Date(Date.now() + 60_000) })
    const run = captureRejection(runMigrations({ db: db(), migrations, standby: true, appVersion: '0.1.20', markedStep: id => { said.push(id) } }))
    await Bun.sleep(1500)
    expect(said).toEqual([])
    await db().collection(COLLECTION).deleteOne({ _id: '__beside_lock__' as any })
    expect(String((await run)?.message)).toContain('the step failed')
    expect(at).toEqual(['up after 0001-mark'])
    expect(said).toEqual(['0001-mark', null, '0002-mark', null])
  })

  it('runs NOTHING while a step waits that is not marked: not the marked steps before it, nor any after it', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const migrations = [
      counting('0001-mark', ran, { beside: true }),
      counting('0002-drop', ran, { contract: true }),
      counting('0003-mark', ran, { beside: true }),
      counting('0004-other', ran),
      counting('0005-mark', ran, { beside: true }),
      counting('0006-other', ran),
    ]
    let res!: Awaited<ReturnType<typeof runMigrations>>
    const writes = await writesDuring(async () => { res = await runMigrations({ db: db(), migrations, standby: true, appVersion: '0.1.20' }) })
    expect(writes).toEqual([])
    expect(ran).toEqual([])
    expect(res.applied).toEqual([])
    expect(res.held).toEqual(['0002-drop'])
    // The update is a restart (row 7), whose run applies them all: every one this run would have run is said.
    expect(res.waiting).toEqual(['0001-mark', '0003-mark', '0004-other', '0005-mark', '0006-other'])
    expect(await besideNow({ db: db(), env: {}, migrations })).toEqual({ run: [], held: ['0002-drop'], waiting: res.waiting })
  })

  it('never waits for the migrations\' lock that the version that serves holds at its start', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    // A live run of another machine holds the migrations' lock: the version that serves, starting again.
    await db().collection(COLLECTION).insertOne({ _id: '__lock__' as any, owner: 'other-host:4242:00000000-0000-4000-8000-000000000000', expiresAt: new Date(Date.now() + 600_000) })
    const res = await runMigrations({ db: db(), migrations: [counting('0001-mark', ran, { beside: true })], standby: true, lockWaitMs: 500 })
    expect(res.applied).toEqual(['0001-mark'])
    expect((await record('__lock__')).owner).toBe('other-host:4242:00000000-0000-4000-8000-000000000000')
    // A normal run of this version waits for the marked steps' lock, which a live standby holds.
    await db().collection(COLLECTION).deleteOne({ _id: '__lock__' as any })
    await db().collection(COLLECTION).insertOne({ _id: '__beside_lock__' as any, owner: 'other-host:4243:00000000-0000-4000-8000-000000000000', expiresAt: new Date(Date.now() + 600_000) })
    const err = await captureRejection(runMigrations({ db: db(), migrations: [counting('0001-mark', ran, { beside: true })], lockWaitMs: 500 }))
    expect(err).toBeInstanceOf(MigrationLockError)
    expect(await record('__lock__')).toBeNull()
  })

  it('with no marked step to run, it writes nothing at all, not even the lock, and says what waits', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const migrations = [counting('0001-a', ran), counting('0002-drop', ran, { contract: true }), counting('0003-b', ran)]
    await runMigrations({ db: db(), migrations: migrations.slice(0, 2), contract: 'try' })
    ran.length = 0
    let res: Awaited<ReturnType<typeof runMigrations>> | undefined
    const writes = await writesDuring(async () => { res = await runMigrations({ db: db(), migrations, standby: true }) })
    expect(writes).toEqual([])
    expect(ran).toEqual([])
    expect(res!.alreadyApplied).toEqual(['0001-a', '0002-drop'])
    expect(res!.waiting).toEqual(['0003-b'])
    // What its check of itself reads, the same, read only.
    expect(await besideNow({ db: db(), env: {}, migrations })).toEqual({ run: [], held: [], waiting: ['0003-b'] })
  })

  it('a changed checksum stops it as it stops any run, and a record is never re-recorded or accepted', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    await runMigrations({ db: db(), migrations: [counting('0001-a', ran)] })
    await db().collection(COLLECTION).updateOne({ _id: '0001-a' as any }, { $set: { checksum: 'another' } })
    const err = await captureRejection(runMigrations({ db: db(), migrations: [counting('0001-a', ran), counting('0002-mark', ran, { beside: true })], standby: true, acceptChanged: ['0001-a'] }))
    expect(err).toBeInstanceOf(MigrationChecksumError)
    expect((await record('0001-a')).checksum).toBe('another')
    expect(await recorded()).toEqual(['0001-a'])
  })

  it('a marked step a version that failed its confirmation applied runs again whole, and keeps its earlier run', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const mark = counting('0001-mark', ran, { beside: true })
    await runMigrations({ db: db(), migrations: [mark], appVersion: '0.1.19' })
    ran.length = 0
    const res = await runMigrations({ db: db(), migrations: [mark], standby: true, appVersion: '0.1.21', failedVersions: ['0.1.19'] })
    expect(res.reapplied).toEqual(['0001-mark'])
    expect(ran).toEqual([{ id: '0001-mark', since: undefined }])
    const rec = await record('0001-mark')
    expect(rec.appVersion).toBe('0.1.21')
    expect(rec.earlier.map((e: any) => e.appVersion)).toEqual(['0.1.19'])
  })

  it('its run again takes each marked step once more, from its last run\'s beginning less the margin, and keeps the new beginning', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const migrations = [counting('0001-a', ran), counting('0002-mark', ran, { beside: true })]
    await runMigrations({ db: db(), migrations: migrations.slice(0, 1) })
    const before = Date.now()
    await runMigrations({ db: db(), migrations, standby: true })
    const first = (await record('0002-mark')).ranFrom as Date
    expect(first.getTime()).toBeGreaterThanOrEqual(before - 5)

    ran.length = 0
    const again = await runMigrations({ db: db(), migrations, standby: true })
    expect(again.caughtUp).toEqual(['0002-mark'])
    expect(again.applied).toEqual([])
    expect(ran).toEqual([{ id: '0002-mark', since: new Date(first.getTime() - WRITE_LAG_MS) }])
    const second = (await record('0002-mark')).ranFrom as Date
    expect(second.getTime()).toBeGreaterThanOrEqual(first.getTime())
    expect((await record('0002-mark')).checksum).toBe(checksumOf(migrations[1]))
  })

  it('a normal start (not a standby) runs as it always did: every step, the marks change nothing', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const migrations = [counting('0001-mark', ran, { beside: true }), counting('0002-other', ran), counting('0003-drop', ran, { contract: true })]
    const res = await runMigrations({ db: db(), migrations })
    expect(res).toEqual({ applied: ['0001-mark', '0002-other', '0003-drop'], alreadyApplied: [], held: [], reapplied: [], deferred: [] })
    expect(ran.map(r => r.id)).toEqual(['0001-mark', '0002-other', '0003-drop'])
    expect((await record('0001-mark')).ranFrom).toBeUndefined()
    // Finished at once: the API of a normal run serves after it.
    expect((await record('0001-mark')).finishedAt).toBeInstanceOf(Date)
    ran.length = 0
    expect((await runMigrations({ db: db(), migrations })).applied).toEqual([])
    expect(ran).toEqual([])
  })
})

describe('B51: the start of a standby (migrations/start.ts)', () => {
  const env = { LGR_SERVER_VERSION: '0.1.21', LGR_MIGRATIONS_CONTRACT: 'hold' }
  const o = (migrations: Migration[], standby: boolean) => ({
    db: db(), scope: async () => ({}), log: () => {}, warn: () => {}, env, migrations, standby,
  })

  it('says what it ran and what waits; its run again is the marked steps once more, finished after it serves; a start that is no standby has none', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const migrations = [counting('0001-mark', ran, { beside: true }), counting('0002-drop', ran, { contract: true })]
    await migrateAtStart(o(migrations, true))
    const h = startMigrationsHealth()!
    expect(h.standby).toMatchObject({ applied: ['0001-mark'], caughtUp: [], waiting: [] })
    expect(h.held).toEqual(['0002-drop'])
    expect(h.heldBecause).toBe('confirmation')

    ran.length = 0
    const again = await runMarkedAgain()
    expect(again.caughtUp).toEqual(['0001-mark'])
    expect(ran.map(r => r.id)).toEqual(['0001-mark'])
    expect(ran[0].since).toBeInstanceOf(Date)
    expect(startMigrationsHealth()!.standby).toMatchObject({ applied: ['0001-mark'], caughtUp: ['0001-mark'], waiting: [] })
    // Unfinished until the API says that it serves; finished then, and never run again.
    expect((await record('0001-mark')).finishedAt).toBeUndefined()
    expect(await finishMarkedSteps({ db: db(), migrations })).toEqual(['0001-mark'])
    expect((await record('0001-mark')).finishedAt).toBeInstanceOf(Date)
    expect(startMigrationsHealth()!.standby!.finished).toEqual(['0001-mark'])
    ran.length = 0
    expect((await runMarkedAgain()).caughtUp).toEqual([])
    expect(ran).toEqual([])

    // A step that waits and is not marked at the start: nothing ran, and its run again runs nothing either.
    forgetStartMigrations()
    await clearCollections()
    await migrateAtStart(o([...migrations, counting('0003-other', ran)], true))
    expect(startMigrationsHealth()!.standby).toMatchObject({ applied: [], caughtUp: [], waiting: ['0001-mark', '0003-other'] })
    expect((await runMarkedAgain()).waiting).toEqual(['0001-mark', '0003-other'])
    expect(ran).toEqual([])
    expect(await recorded()).toEqual([])

    forgetStartMigrations()
    await clearCollections()
    await migrateAtStart(o([counting('0001-a', ran)], false))
    expect(startMigrationsHealth()!.standby).toBeUndefined()
    const err = await captureRejection(runMarkedAgain())
    expect(String(err?.message)).toContain('did not start as a standby')
  })
})

/**
 * B51, the finish of a marked step (the review of steps 1 and 2): a marked step is finished only when an API carrying it
 * begins to serve. A record with the mark is never run again, by anyone; one a standby ran and left without it is taken
 * again from its `ranFrom` by ANY later run, a normal one too: a version switched to by a restart, after its handover
 * was called off, fills what the version before wrote meanwhile.
 */
describe('B51: a marked step is finished only when an API carrying it serves', () => {
  const C = 'b51_finish_fill'
  const fill = (sink: Array<Date | undefined>): Migration => ({
    id: '0001-fill-b', description: 'b from a', beside: true,
    async up(ctx) {
      sink.push(ctx.since)
      await ctx.db.collection(C).updateMany({ b: { $exists: false }, ...(ctx.since ? ctx.sinceFilter!() : {}) }, [{ $set: { b: { $multiply: ['$a', 2] } } }])
    },
  })
  afterEach(async () => { await db().collection(C).drop().catch(() => undefined) })

  it('one a normal start applied, long ago, is never run again by a standby (the review\'s probe A)', async () => {
    const sink: Array<Date | undefined> = []
    await runMigrations({ db: db(), migrations: [fill(sink)], appVersion: '1.0' })
    await db().collection(COLLECTION).updateOne({ _id: '0001-fill-b' as any }, { $set: { appliedAt: new Date(Date.now() - 200 * 86400_000) } })
    sink.length = 0
    const r = await runMigrations({ db: db(), migrations: [fill(sink)], appVersion: '1.5', standby: true })
    expect(sink).toEqual([])
    expect(r.caughtUp).toEqual([])
    expect(r.alreadyApplied).toEqual(['0001-fill-b'])
    // And a record from before the mark, a normal run's (no `ranFrom`), reads as finished too.
    await db().collection(COLLECTION).updateOne({ _id: '0001-fill-b' as any }, { $unset: { finishedAt: '' } })
    expect((await runMigrations({ db: db(), migrations: [fill(sink)], standby: true })).caughtUp).toEqual([])
    expect(sink).toEqual([])
  })

  it('one a standby ran, whose handover was called off, is filled by the restart that switches to its version (the review\'s probe B)', async () => {
    await db().collection(C).createIndex({ updatedAt: 1 })
    await db().collection(C).insertMany(Array.from({ length: 10 }, (_, i) => ({ a: i, updatedAt: new Date(Date.now() - 86400_000) })))
    const sink: Array<Date | undefined> = []
    await runMigrations({ db: db(), migrations: [fill(sink)], appVersion: '1.1', standby: true })
    expect(await db().collection(C).countDocuments({ b: { $exists: false } })).toBe(0)
    // The version before goes on writing in the old shape (an insert that stamps no time field among them); the handover is called off.
    await db().collection(C).insertMany(Array.from({ length: 5 }, (_, i) => ({ a: 100 + i, updatedAt: new Date() })))
    await db().collection(C).insertOne({ a: 200 })
    const ranFrom = (await record('0001-fill-b')).ranFrom as Date
    // The version is switched to by a restart at the quiet gate: a normal start of 1.1.
    sink.length = 0
    const r = await runMigrations({ db: db(), migrations: [fill(sink)], appVersion: '1.1', contract: 'hold' })
    expect(r.caughtUp).toEqual(['0001-fill-b'])
    expect(sink).toEqual([new Date(ranFrom.getTime() - WRITE_LAG_MS)])
    expect(await db().collection(C).countDocuments({ b: { $exists: false } })).toBe(0)
    expect((await record('0001-fill-b')).finishedAt).toBeInstanceOf(Date)
    // Finished: no later run, normal or standby, takes it again.
    sink.length = 0
    await runMigrations({ db: db(), migrations: [fill(sink)], appVersion: '1.1' })
    await runMigrations({ db: db(), migrations: [fill(sink)], appVersion: '1.2', standby: true })
    expect(sink).toEqual([])
  })

  it('one a standby ran and finished as its API began to serve is never run again; one left unfinished, by the next standby', async () => {
    const sink: Array<Date | undefined> = []
    await runMigrations({ db: db(), migrations: [fill(sink)], standby: true })
    // An API ended before its word: unfinished, and the next standby takes it again.
    sink.length = 0
    expect((await runMigrations({ db: db(), migrations: [fill(sink)], standby: true })).caughtUp).toEqual(['0001-fill-b'])
    expect(sink.length).toBe(1)
    // The word, then the mark.
    expect(await finishMarked({ db: db(), migrations: [fill(sink)] })).toEqual(['0001-fill-b'])
    expect(await finishMarked({ db: db(), migrations: [fill(sink)] })).toEqual([])
    sink.length = 0
    const standby = await runMigrations({ db: db(), migrations: [fill(sink)], standby: true })
    const normal = await runMigrations({ db: db(), migrations: [fill(sink)] })
    expect([standby.caughtUp, normal.caughtUp]).toEqual([[], undefined])
    expect(sink).toEqual([])
  })
})

/**
 * The second run, timed, over a large collection: the version before wrote in the old shape after the first run, and
 * the second takes only what it wrote. Measured twice: by the time each run took, and, what does not depend on the
 * machine, by the documents the database examined for it (the profiler's `docsExamined`): a scan of the collection
 * examines every one of them.
 */
const BIG = 'b51_standby_fill'
const DOCS = 100_000
const WRITTEN = 1_000

describe('FR-20.140: a version that served and was left with no failure', () => {
  // The supervisor names it among the failed ones at its own next start (`migration_hold.rs#decide_after`, `servedAndLeft`).
  const docs = () => db().collection('t_left')
  const fill: Migration = {
    id: '0001-fill', description: 'fills b', beside: true,
    async up(ctx) {
      const since = ctx.sinceFilter?.('createdAt') ?? {}
      await ctx.db.collection('t_left').updateMany({ b: { $exists: false }, ...since } as any, [{ $set: { b: { $multiply: ['$a', 2] } } }])
    },
  }
  afterEach(async () => { await docs().drop().catch(() => undefined) })

  for (const by of ['a handover', 'a restart']) {
    it(`by ${by}, what the version before wrote after it was left is filled at its next start`, async () => {
      const standsBy = (failedVersions: string[] = []) => runMigrations({ db: db(), migrations: [fill], standby: true, appVersion: '0.1.20', failedVersions })
      await docs().insertOne({ a: 1, createdAt: new Date() })
      await standsBy()
      await standsBy()
      await finishMarked({ db: db(), migrations: [fill] })
      // It served; its pointer did not move, so the version before sells on.
      await docs().insertOne({ a: 2, createdAt: new Date() })
      // Not named, no run of it would take the step again: the reason it is.
      await standsBy()
      expect(await docs().countDocuments({ b: { $exists: false } })).toBe(1)

      if (by === 'a handover') {
        await standsBy(['0.1.20'])
        await docs().insertOne({ a: 3, createdAt: new Date() })
        await standsBy(['0.1.20'])
        await finishMarked({ db: db(), migrations: [fill] })
      } else {
        await runMigrations({ db: db(), migrations: [fill], appVersion: '0.1.20', failedVersions: ['0.1.20'] })
      }
      expect(await docs().countDocuments({ b: { $exists: false } })).toBe(0)
      expect((await record('0001-fill')).finishedAt).toBeInstanceOf(Date)
    })
  }
})

describe('FR-20.140: a version named for its next start runs its marked steps whole once, before the hold', () => {
  const docs = () => db().collection('t_hold')
  afterEach(async () => { await docs().drop().catch(() => undefined) })

  // Else the hold's run keeps every till waiting for as long as the whole collection takes.
  for (const named of ['0.1.20', '0.1.19']) {
    it(`the run in the hold takes what was written since the standby's, of ${named} named to 0.1.20`, async () => {
      const runs: Array<{ since?: Date; matched: number }> = []
      const fill: Migration = {
        id: '0001-fill', description: 'fills b', beside: true,
        async up(ctx) {
          const r = await ctx.db.collection('t_hold').updateMany({ ...ctx.sinceFilter?.('updatedAt') } as any, [{ $set: { b: { $multiply: ['$a', 2] } } }])
          runs.push({ since: ctx.since, matched: r.matchedCount })
        },
      }
      const old = new Date(Date.now() - 30 * 86_400_000)
      const id = (n: number) => new mongoose.Types.ObjectId(Math.floor(old.getTime() / 1000).toString(16).padStart(8, '0') + n.toString(16).padStart(16, '0'))
      await docs().insertMany(Array.from({ length: 500 }, (_, n) => ({ _id: id(n), a: n, updatedAt: old })))
      // It stood by, served, and was left.
      await runMigrations({ db: db(), migrations: [fill], standby: true, appVersion: named })
      await finishMarked({ db: db(), migrations: [fill] })
      runs.length = 0

      const env = { LGR_MIGRATIONS_CONTRACT: 'hold', LGR_SERVER_VERSION: '0.1.20', LGR_MIGRATIONS_FAILED_VERSIONS: named }
      const standsBy = () => migrateAtStart({ db: db(), env, scope: async () => ({}), log: () => {}, warn: () => {}, migrations: [fill], standby: true })
      await standsBy()
      await docs().insertMany([{ a: 1, updatedAt: new Date() }, { a: 2, updatedAt: new Date() }])
      expect((await besideNow({ db: db(), env, migrations: [fill] })).run).toEqual(['0001-fill'])
      await runMarkedAgain()
      expect(runs.map(r => [r.since instanceof Date, r.matched])).toEqual([[false, 500], [true, 2]])
      expect(await docs().countDocuments({ b: { $exists: false } })).toBe(0)
      // Started again before it served: only what was written since.
      await standsBy()
      expect(runs.at(-1)!.since).toBeInstanceOf(Date)
      await finishMarkedSteps({ db: db(), migrations: [fill] })
      expect((await record('0001-fill')).finishedAt).toBeInstanceOf(Date)
    })
  }
})

describe('FR-20.140: a step a failed version left unfinished is the version\'s that finishes it', () => {
  const docs = () => db().collection('t_taken')
  afterEach(async () => { await docs().drop().catch(() => undefined) })

  // Named to it still, the record would have the next start run the step whole, with the shop closed for it.
  it('its next start runs nothing', async () => {
    const runs: Array<Date | undefined> = []
    const fill: Migration = { id: '0001-fill', description: 'fills b', beside: true, async up(ctx) { runs.push(ctx.since) } }
    const failed = { LGR_MIGRATIONS_FAILED_VERSIONS: '0.1.19' }
    const start = (v: string, env: Record<string, string>, standby: boolean) => {
      forgetStartMigrations()
      return migrateAtStart({ db: db(), env: { LGR_MIGRATIONS_CONTRACT: 'hold', LGR_SERVER_VERSION: v, ...env }, scope: async () => ({}), log: () => {}, warn: () => {}, migrations: [fill], ...(standby ? { standby: true } : {}) })
    }
    // Told to serve, and exited: never finished, and failed.
    await start('0.1.19', {}, true)
    await runMarkedAgain()
    // Of a version that did not fail it stays, whoever runs it again.
    await start('0.1.21', {}, true)
    expect((await record('0001-fill')).appVersion).toBe('0.1.19')

    await start('0.1.20', failed, true)
    await runMarkedAgain()
    await finishMarkedSteps({ db: db(), migrations: [fill] })
    expect(runs.slice(1).every(since => since instanceof Date)).toBe(true)
    expect(await record('0001-fill')).toMatchObject({ appVersion: '0.1.20', finishedAt: expect.any(Date) })
    runs.length = 0
    await start('0.1.20', failed, false)
    expect(runs).toEqual([])
  })
})

describe('B51: the second run of a marked step is bounded by what was written since the first', () => {
  /** A fill the version before cannot write: `b`, from `a`. Found by `updatedAt`, the time field its index holds. */
  const fill: Migration = {
    id: '0001-fill-b',
    description: 'b from a',
    beside: true,
    async up(ctx) {
      await ctx.db.collection(BIG).updateMany(
        { b: { $exists: false }, ...(ctx.since ? { updatedAt: { $gte: ctx.since } } : {}) },
        [{ $set: { b: { $multiply: ['$a', 2] } } }],
      )
    },
  }

  /** The documents the database examined for `run`'s writes to the collection. */
  async function examined(run: () => Promise<unknown>): Promise<{ docs: number; ms: number }> {
    await db().command({ profile: 0 })
    await db().collection('system.profile').drop().catch(() => undefined)
    await db().command({ profile: 2 })
    const t = Date.now()
    try {
      await run()
    } finally {
      await db().command({ profile: 0 })
    }
    const ms = Date.now() - t
    const ops = await db().collection('system.profile').find({ ns: `${db().databaseName}.${BIG}`, op: 'update' }).toArray()
    await db().collection('system.profile').drop().catch(() => undefined)
    return { docs: ops.reduce((n, op: any) => n + (op.docsExamined ?? 0), 0), ms }
  }

  it(`takes the ${WRITTEN} documents the version before wrote, of ${DOCS}, and examines no other`, async () => {
    const coll = db().collection(BIG)
    await coll.drop().catch(() => undefined)
    await coll.createIndex({ updatedAt: 1 })
    // Written by the version before, a day ago, in the old shape.
    const old = new Date(Date.now() - 24 * 3600_000)
    for (let i = 0; i < DOCS; i += 10_000) {
      await coll.insertMany(Array.from({ length: 10_000 }, (_, k) => ({ i: i + k, a: i + k, updatedAt: old })), { ordered: false })
    }

    const first = await examined(() => runMigrations({ db: db(), migrations: [fill], standby: true }))
    expect(await coll.countDocuments({ b: { $exists: false } })).toBe(0)
    expect(first.docs).toBeGreaterThanOrEqual(DOCS)

    // The version before goes on writing in the old shape: new documents, and old ones it rewrote.
    const now = new Date()
    await coll.insertMany(Array.from({ length: WRITTEN / 2 }, (_, k) => ({ i: DOCS + k, a: DOCS + k, updatedAt: now })))
    await coll.updateMany({ i: { $lt: WRITTEN / 2 } }, { $unset: { b: '' }, $set: { updatedAt: now } })
    expect(await coll.countDocuments({ b: { $exists: false } })).toBe(WRITTEN)

    const second = await examined(() => runMigrations({ db: db(), migrations: [fill], standby: true }))
    console.log(`B51 second run: ${second.docs} documents examined in ${second.ms} ms; the first ${first.docs} in ${first.ms} ms (${DOCS + WRITTEN / 2} documents)`)
    expect(await coll.countDocuments({ b: { $exists: false } })).toBe(0)
    expect(await coll.countDocuments({ $expr: { $ne: ['$b', { $multiply: ['$a', 2] }] } })).toBe(0)
    // Only what was written since: never the collection.
    expect(second.docs).toBeLessThanOrEqual(WRITTEN * 2)
    expect(second.ms).toBeLessThan(first.ms)
  }, 300_000)
})
