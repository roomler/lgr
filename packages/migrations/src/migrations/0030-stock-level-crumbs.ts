import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A stock level keeps six decimal places: the crumbs its running sum gathered go (#1245).
 *
 * The database worked a level out in binary floating point and never rounded it, where a decimal quantity is not
 * exact. A level of 1040.74 less a dispatch of 1000 was stored as 40.74000000000001, an adjustment of −40.74 then left
 * 7.1e-15, and the movement form printed that where the shop meant 0. From this release every write rounds a level to
 * six places (`config/price-precision#LEVEL_DECIMALS`, `services/biz/warehouse.service#moveLevel`, the reservations'
 * sums). This rounds what is stored the same way: `quantity`, `availableQuantity` and `reservedQuantity` of every level
 * of this node's orgs (`orgFilter`) whose figure is a number its rounding changes. Six places as `LEVEL_DECIMALS` is at
 * this release, written here, so a later change of that constant does not change what this did. -0 is written as 0.
 *
 * Measured on global before the release: 26 levels of two orgs, and the same 26 in their test copies, held a crumb in
 * `quantity` and `availableQuantity`. No movement line holds more than three places, and the finest real level five.
 *
 * One update, conditional in itself (`$expr`: a figure its rounding changes), so a level a booking wrote meanwhile,
 * rounded, is not matched. Idempotent and convergent: a second run matches nothing, and a level the release before
 * writes meanwhile, unrounded, is rounded like the rest by a later run. Not a contract step: the release before reads a
 * rounded level as it read any. Nothing to take back: every figure moves by less than a millionth.
 */

const PLACES = 6
const FIELDS = ['quantity', 'availableQuantity', 'reservedQuantity'] as const

/** The field to {@link PLACES} places, never -0 (`$add` 0 makes it 0). */
const rounded = (field: string) => ({ $add: [{ $round: [`$${field}`, PLACES] }, 0] })
/** A number that its rounding changes. Null, missing or no number is left as it is. */
const off = (field: string) => ({ $and: [{ $isNumber: `$${field}` }, { $ne: [`$${field}`, rounded(field)] }] })
const crumbed = (orgFilter: Record<string, unknown>) => ({ ...orgFilter, $expr: { $or: FIELDS.map(off) } })

interface OrgPlan {
  orgId: unknown
  levels: number
  /** The first few, as they are stored and as they will be. */
  examples: Array<{ field: string; from: number; to: number }>
}

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<OrgPlan[]> {
  const rows: any[] = await db.collection('stocklevels').aggregate([
    { $match: crumbed(orgFilter) },
    { $project: { orgId: 1, ...Object.fromEntries(FIELDS.flatMap(f => [[f, 1], [`${f}To`, rounded(f)]])) } },
  ]).toArray()
  const orgs = new Map<string, OrgPlan>()
  for (const r of rows) {
    const key = String(r.orgId)
    if (!orgs.has(key)) orgs.set(key, { orgId: r.orgId, levels: 0, examples: [] })
    const o = orgs.get(key)!
    o.levels++
    for (const f of FIELDS) {
      if (o.examples.length >= 3 || typeof r[f] !== 'number' || Object.is(r[f], r[`${f}To`])) continue
      o.examples.push({ field: f, from: r[f], to: r[`${f}To`] })
    }
  }
  return [...orgs.values()].sort((a, b) => String(a.orgId).localeCompare(String(b.orgId)))
}

async function slugs(db: Db, orgs: OrgPlan[]): Promise<(orgId: unknown) => string> {
  const rows: any[] = await db.collection('orgs').find({ _id: { $in: orgs.map(o => o.orgId) } }, { projection: { slug: 1 } }).toArray()
  const bySlug = new Map(rows.map(o => [String(o._id), String(o.slug)]))
  return (orgId: unknown) => bySlug.get(String(orgId)) ?? String(orgId)
}

const planLine = (slug: string, o: OrgPlan) =>
  `${slug}: ${o.levels} level(s) to round to ${PLACES} places, e.g. ${o.examples.map(e => `${e.field} ${e.from} → ${e.to}`).join('; ')}`

export const stockLevelCrumbs: Migration = {
  id: '0030-stock-level-crumbs',
  description: 'A stock level keeps six decimal places: quantity, availableQuantity and reservedQuantity lose the floating-point crumbs their running sums gathered',
  async preview({ db, orgFilter }: MigrationContext) {
    const orgs = await plan(db, orgFilter)
    if (!orgs.length) return ['nothing to change']
    const slug = await slugs(db, orgs)
    return orgs.map(o => planLine(slug(o.orgId), o))
  },
  async up({ db, log, orgFilter }) {
    const orgs = await plan(db, orgFilter)
    const slug = await slugs(db, orgs)
    for (const o of orgs) log(planLine(slug(o.orgId), o))
    if (!orgs.length) return
    const set = Object.fromEntries(FIELDS.map(f => [f, { $cond: [{ $isNumber: `$${f}` }, rounded(f), `$${f}`] }]))
    const res = await db.collection('stocklevels').updateMany(crumbed(orgFilter), [{ $set: set }])
    log(`stock levels rounded to ${PLACES} places: ${res.modifiedCount} of ${res.matchedCount}`)
  },
}
