import { movementPricesOf } from 'config/movement-prices'
import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * A stock movement keeps its articles' prices from the moment it happened (owner, 2026-12-10).
 *
 * „Print Stock Movement" prints a movement with one or more price levels (the selling price, the named slots), and a
 * reprint must print the same figures. From this release a movement takes them when it is booked, and again when it is
 * edited or the document that holds it is saved (`services/biz/movement-prices.service.ts`). Nothing kept them before,
 * and nothing can rebuild them: a product's price changes are audited without their values. So every movement booked
 * before this release takes them from the catalogue AS IT STANDS when this runs: each line's `prices`
 * (`config/movement-prices#movementPricesOf`), `pricesAt` the run's moment, `pricesFrom: 'backfill'`. The print says
 * „Цени към <date>" wherever that is another day than the movement's.
 *
 * In every org of this node (`orgFilter`): each booked movement (`completed`, or the older `confirmed`) with no
 * `pricesAt`. Drafts and cancelled ones stay without: nothing happened, and a draft prints the catalogue as it is.
 * Per org, {@link BATCH} movements at a time in `_id` order, reading only the articles a batch names. Each write is
 * conditional on the movement as its batch read it (still booked, still no `pricesAt`, the same `revision`): a booking,
 * an edit or a document's save meanwhile took them itself, and wins.
 *
 * Idempotent and convergent: a second run finds nothing, and a movement the release before books meanwhile is taken
 * like the rest. Not a contract step: it only adds fields the release before never reads. To take it back:
 * `$unset` `pricesAt`, `pricesFrom` and `lines.$[].prices` where `pricesFrom: 'backfill'`.
 */

const BOOKED = ['completed', 'confirmed']
const BATCH = 500
const PRICE_FIELDS = { sellingPrice: 1, 'priceTiers.name': 1, 'priceTiers.finalPrice': 1 }

/** Booked, and no prices kept yet (`null` is no prices too: `hasMovementPrices`). */
const unpriced = (orgFilter: Record<string, unknown>) => ({ ...orgFilter, status: { $in: BOOKED }, pricesAt: null })

interface OrgPlan {
  orgId: unknown
  /** Booked movements without prices: what the run fills. */
  movements: number
  lines: number
  articles: number
  /** Booked movements that already keep theirs (booked since the release): left alone. */
  priced: number
}

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<OrgPlan[]> {
  const coll = db.collection('stockmovements')
  const counts: any[] = await coll.aggregate([
    { $match: unpriced(orgFilter) },
    { $group: { _id: '$orgId', movements: { $sum: 1 }, lines: { $sum: { $size: { $ifNull: ['$lines', []] } } } } },
  ]).toArray()
  const articles: any[] = await coll.aggregate([
    { $match: unpriced(orgFilter) },
    { $unwind: '$lines' },
    { $group: { _id: { org: '$orgId', product: '$lines.productId' } } },
    { $group: { _id: '$_id.org', articles: { $sum: 1 } } },
  ]).toArray()
  const priced: any[] = await coll.aggregate([
    { $match: { ...orgFilter, status: { $in: BOOKED }, pricesAt: { $ne: null } } },
    { $group: { _id: '$orgId', n: { $sum: 1 } } },
  ]).toArray()
  const articlesOf = new Map(articles.map(a => [String(a._id), Number(a.articles)]))
  const pricedOf = new Map(priced.map(p => [String(p._id), Number(p.n)]))
  const orgs = new Map<string, OrgPlan>()
  for (const c of counts) {
    orgs.set(String(c._id), { orgId: c._id, movements: Number(c.movements), lines: Number(c.lines), articles: articlesOf.get(String(c._id)) ?? 0, priced: pricedOf.get(String(c._id)) ?? 0 })
  }
  for (const p of priced) {
    if (!orgs.has(String(p._id))) orgs.set(String(p._id), { orgId: p._id, movements: 0, lines: 0, articles: 0, priced: Number(p.n) })
  }
  return [...orgs.values()].sort((a, b) => String(a.orgId).localeCompare(String(b.orgId)))
}

/** The orgs' slugs, for the log: an id where there is none. */
async function slugs(db: Db, orgs: OrgPlan[]): Promise<(id: unknown) => string> {
  const names = new Map<string, string>()
  if (orgs.length) {
    const rows: any[] = await db.collection('orgs').find({ _id: { $in: orgs.map(o => o.orgId) } }, { projection: { slug: 1 } }).toArray()
    for (const o of rows) names.set(String(o._id), String(o.slug ?? o._id))
  }
  return id => names.get(String(id)) ?? String(id)
}

const planLine = (slug: string, o: OrgPlan) =>
  `${slug}: ${o.movements} booked movement(s) take their articles' prices (${o.lines} line(s), ${o.articles} article(s)); ${o.priced} keep their own`

interface Filled { read: number; written: number; lines: number; articles: number }

/** One org's movements without prices, a batch at a time: each line takes its article's prices of now. */
async function fillOrg(db: Db, orgFilter: Record<string, unknown>, orgId: unknown, at: Date): Promise<Filled> {
  const coll = db.collection('stockmovements')
  const done: Filled = { read: 0, written: 0, lines: 0, articles: 0 }
  let after: unknown = null
  for (;;) {
    const batch: any[] = await coll
      .find({ ...unpriced(orgFilter), orgId, ...(after ? { _id: { $gt: after } } : {}) }, { projection: { revision: 1, 'lines.productId': 1, 'lines.prices': 1 } })
      .sort({ _id: 1 })
      .limit(BATCH)
      .toArray()
    if (!batch.length) return done
    after = batch[batch.length - 1]._id
    const ids = [...new Map(batch.flatMap(m => (m.lines ?? []).map((l: any) => l.productId)).filter(Boolean).map((id: unknown) => [String(id), id])).values()]
    const products: any[] = ids.length ? await db.collection('products').find({ orgId, _id: { $in: ids } }, { projection: PRICE_FIELDS }).toArray() : []
    const prices = new Map(products.map(p => [String(p._id), movementPricesOf(p)]))
    const ops = batch.map(m => {
      const set: Record<string, unknown> = { pricesAt: at, pricesFrom: 'backfill' }
      // An article no longer in the catalogue keeps what its line holds, if anything.
      ;(m.lines ?? []).forEach((l: any, i: number) => { set[`lines.${i}.prices`] = prices.get(String(l.productId)) ?? l.prices ?? [] })
      return {
        updateOne: {
          filter: { _id: m._id, orgId, status: { $in: BOOKED }, pricesAt: null, revision: m.revision ?? { $exists: false } },
          update: { $set: set },
        },
      }
    })
    const r = await coll.bulkWrite(ops, { ordered: false })
    done.read += batch.length
    done.written += r.modifiedCount
    done.lines += batch.reduce((s, m) => s + (m.lines?.length ?? 0), 0)
    done.articles += ids.length
  }
}

export const movementPriceSnapshot: Migration = {
  id: '0029-movement-price-snapshot',
  description: "A booked stock movement keeps its articles' prices: the movements booked before take them from the catalogue as it stands (pricesFrom 'backfill')",
  async preview({ db, orgFilter }: MigrationContext) {
    const orgs = await plan(db, orgFilter)
    if (!orgs.some(o => o.movements)) return ['nothing to change']
    const slug = await slugs(db, orgs)
    return orgs.map(o => planLine(slug(o.orgId), o))
  },
  async up({ db, log, orgFilter }) {
    const at = new Date()
    const orgs = await plan(db, orgFilter)
    const slug = await slugs(db, orgs)
    let read = 0
    let written = 0
    for (const o of orgs) {
      if (!o.movements) continue
      log(planLine(slug(o.orgId), o))
      const done = await fillOrg(db, orgFilter, o.orgId, at)
      read += done.read
      written += done.written
      log(`${slug(o.orgId)}: ${done.written} of ${done.read} movement(s) took their articles' prices (${done.lines} line(s); ${done.articles} article read(s) over the batches)`)
    }
    log(`movements that took their articles' prices as of ${at.toISOString()}: ${written} of ${read}`)
  },
}
