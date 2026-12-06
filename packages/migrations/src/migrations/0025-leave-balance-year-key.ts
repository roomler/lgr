import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A person's leave for a year is one row, and the key that says so can be built (FR-25 §3.10).
 *
 * The first HR module kept one row per person, year AND leave type (`leaveTypeId`, with `pending`, `remaining` and
 * `carriedOver`), unique on `{orgId, employeeId, leaveTypeId, year}`. It was removed on 2026-03-23, model and all, and
 * its rows and its key stayed where they were. FR-25 brought `LeaveBalance` back as one row per person and year
 * (`entitled`, `carried`, `taken`), unique on `{orgId, employeeId, year}`. On a database older than the removal,
 * several of the old rows share a person and a year, so the declared key fails to build at every start (E11000,
 * "A declared index did not build"), and a script that requires it (`requireUniqueIndexes`) refuses the collection.
 * Nothing reads `leaveTypeId`.
 *
 * In every org of this node (`orgFilter`), each row that still has a `leaveTypeId` is copied, as it is, into
 * `leavebalances_archive` with `archivedAt`, and deleted from `leavebalances` only once the archive holds it. No row
 * of the new shape is made from them: which leave type was the paid annual one is not something the data says.
 * The copy is made by the server and as an insert, so a row keeps its fields in their order and every value its type:
 * an upsert (`$merge` told to keep what is there) writes the fields sorted by name.
 *
 * Then the keys, collection-wide like any index, and only once no row of the old shape is left in the collection (a
 * node that does not take every org leaves the others to their home) and no person has two rows for a year: the
 * declared key is built, and then the old one dropped. The new one first, so there is no moment without one. A run
 * by hand connects with the models' own index builds going on beside it, so with the old rows out the model's build
 * may be the one that makes the key: this then builds none, says nothing of it, and drops the old one.
 *
 * No server release ever declared the old key or wrote the old shape (the first is of 2026-10-27), so a master has
 * neither, and this finds nothing to do there. It is named in `registry.ts#CONTRACT` all the same, by the letter: it
 * drops an index and takes rows out of a collection.
 *
 * Idempotent and convergent: a row archived once keeps its first archive (by `_id`), a row of the old shape written
 * since is archived like the rest, a key that is there is not built again and one that is gone is not dropped again.
 * A collection that is not there is left alone. Rollback: the rows are in the archive as they were, and go back by
 * hand, after the declared key is dropped (it refuses them).
 */
export const LEAVE_ARCHIVE = 'leavebalances_archive'
const COLLECTION = 'leavebalances'
const KEY = { orgId: 1, employeeId: 1, year: 1 }
const OLD_KEY = { orgId: 1, employeeId: 1, leaveTypeId: 1, year: 1 }
/** A row of the first module's shape: one per leave type. */
const BY_TYPE = { leaveTypeId: { $exists: true } }
const BATCH = 500

const nameOf = (key: Record<string, unknown>) => Object.entries(key).map(([k, v]) => `${k}_${v}`).join('_')
const sameKey = (a: Record<string, unknown>, b: Record<string, unknown>) => JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b))

async function isThere(db: Db): Promise<boolean> {
  return (await db.listCollections({ name: COLLECTION }, { nameOnly: true }).toArray()).length > 0
}

interface Found {
  /** Rows of the old shape in this node's orgs, and in the others'. */
  mine: number
  others: number
  /** The declared key is built, unique. */
  hasKey: boolean
  /** The old key's index, by whatever name it has. */
  oldKeys: string[]
  /** A person and a year with more than one row of the NEW shape: the declared key cannot be built over them. */
  clashes: number
}

async function look(db: Db, orgFilter: Record<string, unknown>): Promise<Found> {
  const coll = db.collection(COLLECTION)
  const mine = await coll.countDocuments({ ...orgFilter, ...BY_TYPE })
  const indexes: Array<{ name: string; key: Record<string, unknown>; unique?: boolean }> = await coll.indexes()
  const clashes = await coll.aggregate([
    { $match: { leaveTypeId: { $exists: false } } },
    { $group: { _id: { orgId: '$orgId', employeeId: '$employeeId', year: '$year' }, rows: { $sum: 1 } } },
    { $match: { rows: { $gt: 1 } } },
    { $count: 'n' },
  ]).toArray()
  return {
    mine,
    others: (await coll.countDocuments(BY_TYPE)) - mine,
    hasKey: indexes.some(i => sameKey(i.key, KEY) && i.unique === true),
    oldKeys: indexes.filter(i => sameKey(i.key, OLD_KEY)).map(i => i.name),
    clashes: clashes[0]?.n ?? 0,
  }
}

const elsewhere = (rows: number) => `${COLLECTION}: ${rows} row(s) kept per leave type belong to orgs whose home is elsewhere, so the keys stay as they are`
const clash = (people: number) => `${COLLECTION}: ${people} person-year(s) have more than one row, so the key ${nameOf(KEY)} cannot be built and the keys stay as they are`

export const leaveBalanceYearKey: Migration = {
  id: '0025-leave-balance-year-key',
  description: 'Leave rows kept per leave type (the first HR module) move into leavebalances_archive, the key {orgId, employeeId, year} is built and the old one dropped',
  async preview({ db, orgFilter }: MigrationContext) {
    if (!(await isThere(db))) return ['nothing to change']
    const f = await look(db, orgFilter)
    const lines: string[] = []
    if (f.mine) lines.push(`${COLLECTION}: ${f.mine} row(s) kept per leave type to move into ${LEAVE_ARCHIVE}`)
    if (f.others) lines.push(elsewhere(f.others))
    else if (f.clashes) lines.push(clash(f.clashes))
    else {
      if (!f.hasKey) lines.push(`${COLLECTION}: would build the key ${nameOf(KEY)}`)
      for (const name of f.oldKeys) lines.push(`${COLLECTION}: would drop the old key ${name}`)
    }
    return lines.length ? lines : ['nothing to change']
  },
  async up({ db, log, orgFilter }) {
    if (!(await isThere(db))) return
    const coll = db.collection(COLLECTION)
    const at = new Date()

    let moved = 0
    for (;;) {
      const ids = (await coll.find({ ...orgFilter, ...BY_TYPE }, { projection: { _id: 1 } }).limit(BATCH).toArray()).map((d: { _id: unknown }) => d._id)
      if (!ids.length) break
      // What the archive holds already keeps its first copy.
      const have = new Set((await db.collection(LEAVE_ARCHIVE).find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map((d: { _id: unknown }) => String(d._id)))
      const fresh = ids.filter((id: unknown) => !have.has(String(id)))
      if (fresh.length) {
        await coll.aggregate([
          { $match: { _id: { $in: fresh } } },
          { $set: { archivedAt: { $literal: at } } },
          { $merge: { into: LEAVE_ARCHIVE, on: '_id', whenMatched: 'fail', whenNotMatched: 'insert' } },
        ]).toArray()
      }
      // A row leaves only once the archive holds it.
      const held = await db.collection(LEAVE_ARCHIVE).countDocuments({ _id: { $in: ids } })
      if (held !== ids.length) throw new Error(`${LEAVE_ARCHIVE} holds ${held} of the ${ids.length} row(s) just copied into it: none of them was deleted`)
      moved += (await coll.deleteMany({ _id: { $in: ids } })).deletedCount
    }
    if (moved) log(`${COLLECTION}: ${moved} row(s) kept per leave type moved into ${LEAVE_ARCHIVE}`)

    const f = await look(db, orgFilter)
    if (f.others) {
      log(elsewhere(f.others))
      return
    }
    if (f.clashes) {
      log(clash(f.clashes))
      return
    }
    if (!f.hasKey) {
      await coll.createIndex(KEY, { unique: true })
      log(`${COLLECTION}: the key ${nameOf(KEY)} built`)
    }
    for (const name of f.oldKeys) {
      await coll.dropIndex(name)
      log(`${COLLECTION}: the old key ${name} dropped`)
    }
  },
}
