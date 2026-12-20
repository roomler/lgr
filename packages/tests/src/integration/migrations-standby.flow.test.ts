import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { mongoose } from 'db/connection'
import { runMigrations, checksumOf, COLLECTION, WRITE_LAG_MS, MigrationChecksumError } from 'migrations/runner'
import { besideNow, forgetStartMigrations, migrateAtStart, runMarkedAgain, startMigrationsHealth } from 'migrations/start'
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
const recorded = async () => (await db().collection(COLLECTION).find({ _id: { $ne: '__lock__' as any } }).sort({ _id: 1 }).toArray()).map(r => String(r._id))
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
  it('runs the marked steps only: a contract step is held, a step not marked waits, and every step after it with it', async () => {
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
    // What it writes: the lock, and the records of the marked steps it ran (the stream sees writes: the next test's [] is no blind spot).
    const writes = await writesDuring(async () => { res = await runMigrations({ db: db(), migrations, standby: true, appVersion: '0.1.20' }) })
    expect(writes).toEqual(expect.arrayContaining(['insert _migrations', 'update _migrations', 'delete _migrations']))
    expect(writes.every(w => w.endsWith(' _migrations'))).toBe(true)
    expect(ran.map(r => r.id)).toEqual(['0001-mark', '0003-mark'])
    expect(ran.every(r => r.since === undefined)).toBe(true)
    expect(res.applied).toEqual(['0001-mark', '0003-mark'])
    expect(res.held).toEqual(['0002-drop'])
    // 0005 is marked, but may rely on what 0004 would have done: it waits with it.
    expect(res.waiting).toEqual(['0004-other', '0005-mark', '0006-other'])
    expect(await recorded()).toEqual(['0001-mark', '0003-mark'])
    const rec = await record('0001-mark')
    expect(rec.appVersion).toBe('0.1.20')
    expect(rec.ranFrom).toBeInstanceOf(Date)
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

  it('says what it ran and what waits; its run again is the marked steps once more; a start that is no standby has none', async () => {
    const ran: Array<{ id: string; since?: Date }> = []
    const migrations = [counting('0001-mark', ran, { beside: true }), counting('0002-drop', ran, { contract: true }), counting('0003-other', ran)]
    await migrateAtStart(o(migrations, true))
    const h = startMigrationsHealth()!
    expect(h.standby).toMatchObject({ applied: ['0001-mark'], caughtUp: [], waiting: ['0003-other'] })
    expect(h.held).toEqual(['0002-drop'])
    expect(h.heldBecause).toBe('confirmation')

    ran.length = 0
    const again = await runMarkedAgain()
    expect(again.caughtUp).toEqual(['0001-mark'])
    expect(ran.map(r => r.id)).toEqual(['0001-mark'])
    expect(ran[0].since).toBeInstanceOf(Date)
    expect(startMigrationsHealth()!.standby).toMatchObject({ applied: ['0001-mark'], caughtUp: ['0001-mark'], waiting: ['0003-other'] })

    forgetStartMigrations()
    await clearCollections()
    await migrateAtStart(o([counting('0001-a', ran)], false))
    expect(startMigrationsHealth()!.standby).toBeUndefined()
    const err = await captureRejection(runMarkedAgain())
    expect(String(err?.message)).toContain('did not start as a standby')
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
