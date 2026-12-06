import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { mongoose } from 'db/connection'
import { LeaveBalance } from 'db/models'
import { verifyIndexes } from 'db/indexes/verify'
import { CONTRACT, MIGRATIONS } from 'migrations/registry'
import { leaveBalanceYearKey, LEAVE_ARCHIVE } from 'migrations/migrations/0025-leave-balance-year-key'
import { requireUniqueIndexes } from '../../../../scripts/lib/require-indexes'

/**
 * Migration 0025: a database older than the first HR module's removal (2026-03-23) still holds its leave rows, one per
 * person, year and leave type, under that module's unique key. `LeaveBalance` has been one row per person and year
 * since FR-25, so its declared key cannot be built over them: it failed at every start of lgrai.app, and a script that
 * requires the key refused the collection.
 *
 * Over what such a database holds: several rows for a person and a year, a second org, rows of the new shape beside
 * them. Each old row moves into `leavebalances_archive` as it was, the declared key is built and the old one dropped,
 * a node moves only its own orgs' rows, and a second run changes nothing.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
const db = () => mongoose.connection.db!
const live = () => db().collection('leavebalances')
const archive = () => db().collection(LEAVE_ARCHIVE)
const ctx = (said: string[] = [], orgFilter: Record<string, unknown> = {}) => ({ db: db(), log: (m: string) => { said.push(m) }, orgFilter })

const KEY = 'orgId_1_employeeId_1_year_1'
const OLD_KEY = 'orgId_1_employeeId_1_leaveTypeId_1_year_1'

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => {
  // The collection as the model declares it, and no archive, for whatever runs next on this database.
  await live().deleteMany({})
  await archive().drop().catch(() => {})
  await LeaveBalance.syncIndexes()
  await teardownTestDB()
}, 60_000)
afterEach(async () => { await clearCollections() })

/** The unique keys of `leavebalances`, by name (`_id_` does not say `unique`). */
const uniqueKeys = async () => (await live().indexes()).filter(i => i.unique).map(i => i.name).sort()
const rows = (c: ReturnType<typeof live>) => c.find({}).sort({ _id: 1 }).toArray()
/** Each row as the database holds it: its fields in their order, every value in its own type (an Int32 is not a Double). */
const exact = async (c: ReturnType<typeof live>, filter: Record<string, unknown> = {}): Promise<string[]> =>
  (await c.find(filter, { promoteValues: false, projection: { archivedAt: 0 } }).sort({ _id: 1 }).toArray()).map(d => mongoose.mongo.BSON.EJSON.stringify(d, { relaxed: false }))
/** In the order `rows` reads them. */
const byId = <T extends { _id: unknown }>(docs: T[]): T[] => [...docs].sort((x, y) => (String(x._id) < String(y._id) ? -1 : 1))

/** The rows, the archive and the indexes, as comparable text. */
async function snapshot(): Promise<string> {
  const indexes = (await live().indexes()).map(i => `${i.name}:${JSON.stringify(i.key)}:${i.unique === true}`).sort()
  return JSON.stringify({ live: await rows(live()), archive: await rows(archive()), indexes })
}

/** The collection as a database older than the removal has it: the old key, and not the declared one. */
async function asBefore(o: { oldKey?: boolean } = {}): Promise<void> {
  await live().deleteMany({})
  await archive().deleteMany({})
  const names = (await live().indexes()).map(i => i.name)
  if (names.includes(KEY)) await live().dropIndex(KEY)
  const wanted = o.oldKey ?? true
  if (wanted && !names.includes(OLD_KEY)) await live().createIndex({ orgId: 1, employeeId: 1, leaveTypeId: 1, year: 1 }, { unique: true })
  if (!wanted && names.includes(OLD_KEY)) await live().dropIndex(OLD_KEY)
}

const SEEDED = new Date('2026-02-28T00:30:02.033Z')
/** A row of the first module: one per leave type. */
const byType = (orgId: unknown, employeeId: unknown, leaveTypeId: unknown, extra: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(), orgId, employeeId, leaveTypeId, year: 2025, entitled: 20, taken: 5, pending: 1, remaining: 14, carriedOver: 0,
  createdAt: SEEDED, updatedAt: SEEDED, __v: 0, ...extra,
})
/** A row as FR-25 keeps it: one per person and year. */
const perYear = (orgId: unknown, employeeId: unknown, year: number, extra: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(), orgId, employeeId, year, entitled: 20, carried: 2, taken: 3, createdAt: SEEDED, updatedAt: SEEDED, __v: 0, ...extra,
})

async function world() {
  await asBefore()
  const a = await createTestOrg({ slug: 'leave-a' } as any)
  const b = await createTestOrg({ slug: 'leave-b' } as any)
  const [annual, sick, unpaid] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()]
  const [e1, e2, e3, e4] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()]
  const old = {
    a: [
      byType(a._id, e1, annual),
      byType(a._id, e1, sick, { entitled: 10, taken: 0, pending: 0, remaining: 10 }),
      byType(a._id, e1, unpaid, { entitled: 5, taken: 1, pending: 0, remaining: 4 }),
      // A value the first module's code wrote as a Double: the archive keeps it one.
      byType(a._id, e2, annual, { carriedOver: new mongoose.mongo.Double(3), remaining: 17 }),
    ],
    b: [byType(b._id, e4, annual), byType(b._id, e4, sick)],
  }
  // Beside them, what FR-25 writes: the old key takes a row without a leave type too.
  const now = [perYear(a._id, e1, 2026), perYear(a._id, e3, 2025)]
  await live().insertMany([...old.a, ...old.b, ...now] as any[])
  return { a, b, e1, e2, e3, e4, annual, old, now }
}

describe('0025-leave-balance-year-key', () => {
  it('is registered right after 0024, and is named a contract step', () => {
    const ids = MIGRATIONS.map(m => m.id)
    expect(ids.indexOf('0025-leave-balance-year-key')).toBe(ids.indexOf('0024-invoice-number-parts') + 1)
    expect(CONTRACT.has('0025-leave-balance-year-key')).toBe(true)
  })

  it('what it is for: over the old rows the declared key does not build and a writing script refuses; after it both do', async () => {
    await world()
    const build = await captureRejection(live().createIndex({ orgId: 1, employeeId: 1, year: 1 }, { unique: true }))
    expect(build?.code).toBe(11000)
    const refused = await captureRejection(requireUniqueIndexes([LeaveBalance]))
    expect(String(refused?.message)).toContain('unique index missing (leavebalances {"orgId":1,"employeeId":1,"year":1})')
    // What a server does at every start: the model's own build, and then the check that reads what is there.
    expect((await captureRejection(LeaveBalance.createIndexes()))?.code).toBe(11000)
    expect((await verifyIndexes({ models: ['LeaveBalance'] })).failures.map(f => `${f.model} ${f.index}`)).toEqual([`LeaveBalance ${KEY}`])

    await leaveBalanceYearKey.up(ctx())
    expect(await captureRejection(requireUniqueIndexes([LeaveBalance]))).toBeNull()
    expect(await uniqueKeys()).toEqual([KEY])
    // The model's build finds the key this made and takes it for its own (its options differ only in `background`).
    expect(await captureRejection(LeaveBalance.createIndexes())).toBeNull()
    expect((await verifyIndexes({ models: ['LeaveBalance'] })).failures).toEqual([])
    expect(await uniqueKeys()).toEqual([KEY])
  })

  it('a key the model\'s own build made first is kept: this builds none over it, and drops the old one', async () => {
    // `bun run migrate` connects with the models' index builds running beside it: once the old rows are out, either may
    // be the one that builds the key.
    await world()
    await live().deleteMany({ leaveTypeId: { $exists: true } })
    await LeaveBalance.createIndexes()
    expect(await uniqueKeys()).toEqual([KEY, OLD_KEY].sort())
    const said: string[] = []
    await leaveBalanceYearKey.up(ctx(said))
    expect(said).toEqual([`leavebalances: the old key ${OLD_KEY} dropped`])
    expect(await uniqueKeys()).toEqual([KEY])
    // And the other way round: the build this makes, asked for again by hand, is the same index and no error.
    expect(await captureRejection(live().createIndex({ orgId: 1, employeeId: 1, year: 1 }, { unique: true }))).toBeNull()
  })

  it('each old row moves into the archive as it was; the declared key is built, the old one dropped; rows of the new shape stay', async () => {
    const w = await world()
    const before = await exact(live(), { leaveTypeId: { $exists: true } })
    expect(before).toHaveLength(6)
    expect(before.filter(row => row.includes('"carriedOver":{"$numberDouble":"3.0"}'))).toHaveLength(1)
    const said: string[] = []
    await leaveBalanceYearKey.up(ctx(said))

    // Field for field, in the same order and of the same types: the archive adds `archivedAt` and nothing else.
    expect(await exact(archive())).toEqual(before)
    const archived = await rows(archive())
    expect(archived.map(d => Object.keys(d).at(-1))).toEqual(Array(6).fill('archivedAt'))
    // One moment for the whole run.
    expect(archived.every(d => d.archivedAt instanceof Date)).toBe(true)
    expect(new Set(archived.map(d => d.archivedAt.getTime())).size).toBe(1)
    expect(await rows(live())).toEqual(byId(w.now) as any[])

    expect(await uniqueKeys()).toEqual([KEY])
    expect((await live().indexes()).map(i => i.name)).not.toContain(OLD_KEY)
    expect(said).toEqual([
      `leavebalances: 6 row(s) kept per leave type moved into ${LEAVE_ARCHIVE}`,
      `leavebalances: the key ${KEY} built`,
      `leavebalances: the old key ${OLD_KEY} dropped`,
    ])
  })

  it('after it the key guards: a second row for a person and a year is refused, and the API\'s own upsert keeps one', async () => {
    const w = await world()
    await leaveBalanceYearKey.up(ctx())
    const second = await captureRejection(live().insertOne(perYear(w.a._id, w.e3, 2025) as any))
    expect(second?.code).toBe(11000)
    // `PUT /payroll/leave-balance`, for a person whose old rows are gone from the collection.
    for (const entitled of [22, 24]) {
      await LeaveBalance.findOneAndUpdate({ orgId: w.a._id, employeeId: w.e2, year: 2025 }, { $set: { entitled } }, { new: true, upsert: true }).lean().exec()
    }
    const held = await live().find({ orgId: w.a._id, employeeId: w.e2, year: 2025 }).toArray()
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ entitled: 24, carried: 0, taken: 0 })
    expect(held[0].leaveTypeId).toBeUndefined()
  })

  it('a node moves only its own orgs\' rows, and leaves the keys while another org\'s old rows are in the collection', async () => {
    const w = await world()
    const mine = { orgId: { $in: [w.a._id] } }
    const said: string[] = []
    await leaveBalanceYearKey.up(ctx(said, mine))

    expect((await rows(archive())).map(d => String(d._id)).sort()).toEqual(w.old.a.map(r => String(r._id)).sort())
    expect(await live().countDocuments({ orgId: w.b._id, leaveTypeId: { $exists: true } })).toBe(2)
    expect(await uniqueKeys()).toEqual([OLD_KEY])
    const elsewhere = 'leavebalances: 2 row(s) kept per leave type belong to orgs whose home is elsewhere, so the keys stay as they are'
    expect(said).toEqual([`leavebalances: 4 row(s) kept per leave type moved into ${LEAVE_ARCHIVE}`, elsewhere])
    expect(await leaveBalanceYearKey.preview!(ctx([], mine))).toEqual([elsewhere])

    // The other org's home runs it for its own, and with no old row left the keys change.
    await leaveBalanceYearKey.up(ctx([], { orgId: { $in: [w.b._id] } }))
    expect(await archive().countDocuments({})).toBe(6)
    expect(await uniqueKeys()).toEqual([KEY])
  })

  it('a second run changes nothing; an old row written since is archived like the rest; a row archived once keeps its first archive', async () => {
    const w = await world()
    await leaveBalanceYearKey.up(ctx())
    const once = await snapshot()
    const again: string[] = []
    await leaveBalanceYearKey.up(ctx(again))
    expect(again).toEqual([])
    expect(await snapshot()).toBe(once)

    // A row of the old shape for a person with none yet, and one put back by hand under its old id with other figures.
    const late = byType(w.a._id, new Types.ObjectId(), w.annual, { year: 2024 })
    const first = (await archive().findOne({ _id: w.old.a[3]._id }))!
    await live().insertMany([late, { ...w.old.a[3], taken: 19, remaining: 1 }] as any[])
    expect(await leaveBalanceYearKey.preview!(ctx())).toEqual([`leavebalances: 2 row(s) kept per leave type to move into ${LEAVE_ARCHIVE}`])

    const said: string[] = []
    await leaveBalanceYearKey.up(ctx(said))
    expect(said).toEqual([`leavebalances: 2 row(s) kept per leave type moved into ${LEAVE_ARCHIVE}`])
    expect(await live().countDocuments({ leaveTypeId: { $exists: true } })).toBe(0)
    expect(await archive().findOne({ _id: late._id })).toEqual({ ...late, archivedAt: expect.any(Date) } as any)
    expect(await archive().findOne({ _id: w.old.a[3]._id })).toEqual(first)
    expect(await uniqueKeys()).toEqual([KEY])
  })

  it('two rows of the new shape for a person and a year: the key is not built, nothing of theirs is touched, and it says so', async () => {
    // No key at all: the old one would have refused the second row too.
    await asBefore({ oldKey: false })
    const a = await createTestOrg({ slug: 'leave-clash' } as any)
    const e1 = new Types.ObjectId()
    const twice = [perYear(a._id, e1, 2026), perYear(a._id, e1, 2026, { taken: 9 })]
    const old = byType(a._id, e1, new Types.ObjectId())
    await live().insertMany([...twice, old] as any[])

    const clash = `leavebalances: 1 person-year(s) have more than one row, so the key ${KEY} cannot be built and the keys stay as they are`
    expect(await leaveBalanceYearKey.preview!(ctx())).toEqual([`leavebalances: 1 row(s) kept per leave type to move into ${LEAVE_ARCHIVE}`, clash])
    const said: string[] = []
    await leaveBalanceYearKey.up(ctx(said))
    expect(said).toEqual([`leavebalances: 1 row(s) kept per leave type moved into ${LEAVE_ARCHIVE}`, clash])
    expect(await uniqueKeys()).toEqual([])
    expect(await rows(live())).toEqual(byId(twice) as any[])
    expect(await archive().countDocuments({ _id: old._id })).toBe(1)
  })

  it('the dry run says what a run would do and writes nothing; after the run there is nothing to change', async () => {
    await world()
    const before = await snapshot()
    expect(await leaveBalanceYearKey.preview!(ctx())).toEqual([
      `leavebalances: 6 row(s) kept per leave type to move into ${LEAVE_ARCHIVE}`,
      `leavebalances: would build the key ${KEY}`,
      `leavebalances: would drop the old key ${OLD_KEY}`,
    ])
    expect(await snapshot()).toBe(before)

    await leaveBalanceYearKey.up(ctx())
    expect(await leaveBalanceYearKey.preview!(ctx())).toEqual(['nothing to change'])
  })

  it('a database as the model declares it (a master, a new one) is left as it is, and one with no such collection too', async () => {
    await live().deleteMany({})
    await archive().deleteMany({})
    await LeaveBalance.syncIndexes()
    const a = await createTestOrg({ slug: 'leave-new' } as any)
    await live().insertMany([perYear(a._id, new Types.ObjectId(), 2026), perYear(a._id, new Types.ObjectId(), 2026)] as any[])
    const before = await snapshot()
    const said: string[] = []
    expect(await leaveBalanceYearKey.preview!(ctx(said))).toEqual(['nothing to change'])
    await leaveBalanceYearKey.up(ctx(said))
    expect(said).toEqual([])
    expect(await snapshot()).toBe(before)

    // A database that never held the collection: nothing is made in it.
    const empty = mongoose.connection.getClient().db(`lgr_test_no_leave_${process.pid}`)
    expect(await leaveBalanceYearKey.preview!({ db: empty, log: () => {}, orgFilter: {} })).toEqual(['nothing to change'])
    await leaveBalanceYearKey.up({ db: empty, log: (m: string) => { said.push(m) }, orgFilter: {} })
    expect(said).toEqual([])
    expect(await empty.listCollections({}, { nameOnly: true }).toArray()).toEqual([])
  })
})
