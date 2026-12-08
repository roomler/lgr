/**
 * B41: the issued sales lgrai.app's copy of an org holds and the org's server does not. A reconcile never deletes an
 * issued sale (FR-20.51, `issued-sales.ts`), so a server that lost one leaves it in the copy, and a move back then
 * waits on a difference neither side can remove while the org is frozen. The server brings such sales into its own
 * books instead: it asks here with the ids of its own issued sales of one collection, a range at a time
 * (`sale-ids.ts`), and is answered the copy's sales in that range its ids lack, whole, with the documents they name
 * that the copy holds, so that its import can book them as their own site would have.
 *
 * Only the org's home may ask, at Full and with no clone alarm (`mayReconcile`, the reconcile's own proof), and only
 * once the copy's reconcile is done: before that the copy may still hold what the reconcile is about to delete.
 * The answer is canonical EJSON (the route's), so every value keeps the BSON type the digests compare.
 */
import type { mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import { ReconcileRefused, mayReconcile, type GlobalSide } from '../replication/reconcile.js'
import { ISSUED_SALE_FIELDS, issuedSale } from '../replication/issued-sales.js'
import { BSON, PAGE_BYTES } from '../replication/pages.js'
import { SALE_COLLECTIONS, SALE_IDS_MAX } from './sale-ids.js'

type ObjectId = mongo.ObjectId
type Doc = Record<string, any>

/** The most sales one answer carries. */
export const KEPT_SALES_PAGE = 100
/** The collections of the documents a sale names, in the order the server imports them, before the sales. */
export const KEPT_NAMED = ['productcategories', 'warehouses', 'contacts', 'products', 'possessions'] as const

/** The server's ask: its issued-sale ids of `coll` above `after` (ascending), and `through`, its last, when it holds more. */
export interface KeptSalesAsk {
  orgId?: unknown
  coll?: unknown
  ids?: unknown
  after?: unknown
  through?: unknown
}

export interface KeptSalesPage {
  coll: string
  /** The issued sales of `coll` in the range that the copy holds and the server's ids lack, whole, ascending by id. */
  sales: Doc[]
  /** The documents those sales name that the copy holds, by collection, each once. */
  named: Record<string, Doc[]>
  /** The last sale answered when the range holds more: the next ask starts after it. Null once the range is answered. */
  next: string | null
}

const OBJECT_ID = /^[0-9a-f]{24}$/
const isId = (v: unknown): v is string => typeof v === 'string' && OBJECT_ID.test(v)
const oid = (v: string) => new mongoose.Types.ObjectId(v) as unknown as ObjectId
const bytes = (doc: Doc) => Buffer.byteLength(BSON.EJSON.stringify(doc, { relaxed: false }))
const bad = (message: string) => new ReconcileRefused(400, 'bad_request', message)

function checked(ask: KeptSalesAsk): { coll: string; ids: string[]; after?: string; through?: string } {
  if (typeof ask.coll !== 'string' || !SALE_COLLECTIONS.includes(ask.coll)) throw bad(`coll is one of ${SALE_COLLECTIONS.join(', ')}.`)
  if (!Array.isArray(ask.ids) || ask.ids.length > SALE_IDS_MAX || !ask.ids.every(isId)) throw bad(`ids are at most ${SALE_IDS_MAX} ids.`)
  if (ask.after !== undefined && !isId(ask.after)) throw bad('after is an id.')
  if (ask.through !== undefined && !isId(ask.through)) throw bad('through is an id.')
  return { coll: ask.coll, ids: ask.ids, ...(ask.after !== undefined ? { after: ask.after as string } : {}), ...(ask.through !== undefined ? { through: ask.through as string } : {}) }
}

/** What a sale names: its customer, its goods, its stores and its till session. */
function names(sale: Doc): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [
    ['contacts', sale.contactId], ['contacts', sale.customerId],
    ['warehouses', sale.warehouseId], ['warehouses', sale.fromWarehouseId], ['warehouses', sale.toWarehouseId],
    ['warehouses', sale.register?.warehouseId], ['possessions', sale.register?.sessionId], ['possessions', sale.sessionId],
  ]
  for (const l of Array.isArray(sale.lines) ? sale.lines : []) out.push(['products', l?.productId], ['warehouses', l?.warehouseId])
  return out.filter(([, id]) => id !== undefined && id !== null)
}

/** What a named document brings in turn: a product its category, a till session its store. */
function further(coll: string, doc: Doc): Array<[string, unknown]> {
  if (coll === 'products' && doc.categoryId) return [['productcategories', doc.categoryId]]
  if (coll === 'possessions' && doc.warehouseId) return [['warehouses', doc.warehouseId]]
  return []
}

/** Reads into `held` the documents of the org that `wanted` names and `held` lacks. Another org's never. */
async function hold(db: mongo.Db, org: ObjectId, wanted: Array<[string, unknown]>, held: Map<string, Map<string, Doc>>): Promise<void> {
  const by = new Map<string, ObjectId[]>()
  for (const [coll, id] of wanted) {
    if (held.get(coll)?.has(String(id))) continue
    if (!by.has(coll)) by.set(coll, [])
    by.get(coll)!.push(id as ObjectId)
  }
  for (const [coll, ids] of by) {
    if (!held.has(coll)) held.set(coll, new Map())
    for (const doc of await db.collection<Doc>(coll).find({ orgId: org, _id: { $in: ids } }).toArray()) held.get(coll)!.set(String(doc._id), doc)
  }
}

/** The documents `sale` names that the copy holds, with what they bring, each once. */
function namedBy(sale: Doc, held: Map<string, Map<string, Doc>>): Array<[string, Doc]> {
  const out = new Map<string, [string, Doc]>()
  const add = ([coll, id]: [string, unknown]) => {
    const doc = held.get(coll)?.get(String(id))
    if (!doc || out.has(`${coll}:${String(id)}`)) return
    out.set(`${coll}:${String(id)}`, [coll, doc])
    further(coll, doc).forEach(add)
  }
  names(sale).forEach(add)
  return [...out.values()]
}

/**
 * Global: one page of the issued sales of `ask.coll` that lgrai.app's copy of `ask.orgId` holds in the range the server
 * sent (above `after`, up to `through`) and the server's `ids` lack, ascending by id: at most `KEPT_SALES_PAGE` and
 * about `PAGE_BYTES` with the documents they name (a first sale larger than that travels alone).
 */
export async function keptSalesFor(node: any, ask: KeptSalesAsk, o: GlobalSide = {}): Promise<KeptSalesPage> {
  const orgId = String(ask.orgId ?? '')
  await mayReconcile(node, orgId, o)
  const { coll, ids, after, through } = checked(ask)
  const db = (o.db ?? mongoose.connection.db) as unknown as mongo.Db | undefined
  if (!db) throw new Error('the database is not connected')
  const org = oid(orgId)
  const st: any = await db.collection('mirror_state').findOne({ orgId: org }, { projection: { 'reconcile.journalEpoch': 1, 'reconcile.doneAt': 1, reconcileRequired: 1 } })
  // Reconciling as the check before a move back reads it (`preflightMoveBack`): a repair is asked for, or one runs.
  // A copy that never had a repair is not reconciling: it keeps an issued sale on any page that deletes one.
  if (st?.reconcileRequired || (st?.reconcile && !st.reconcile.doneAt)) {
    throw new ReconcileRefused(409, 'reconciling', 'lgrai.app has not finished reconciling its copy of the organization: ask again once it has.')
  }
  // The copy's issued sales in the range that the server's ids lack, read by the fields that say a sale is issued.
  const theirs = new Set(ids)
  const range: Doc = { $type: 'objectId', ...(after ? { $gt: oid(after) } : {}), ...(through ? { $lte: oid(through) } : {}) }
  const found: ObjectId[] = []
  for await (const doc of db.collection<Doc>(coll).find({ orgId: org, _id: range }, { projection: ISSUED_SALE_FIELDS[coll], sort: { _id: 1 } })) {
    if (issuedSale(coll, doc) === null || theirs.has(String(doc._id))) continue
    found.push(doc._id)
    if (found.length > KEPT_SALES_PAGE) break
  }
  const sales = found.length ? await db.collection<Doc>(coll).find({ orgId: org, _id: { $in: found.slice(0, KEPT_SALES_PAGE) } }, { sort: { _id: 1 } }).toArray() : []
  const held = new Map<string, Map<string, Doc>>()
  await hold(db, org, sales.flatMap(names), held)
  await hold(db, org, [...held].flatMap(([c, docs]) => [...docs.values()].flatMap(d => further(c, d))), held)

  const page: KeptSalesPage = { coll, sales: [], named: Object.fromEntries(KEPT_NAMED.map(c => [c, [] as Doc[]])), next: null }
  const given = new Set<string>()
  let size = 0
  let more = found.length > KEPT_SALES_PAGE
  for (const sale of sales) {
    const brings = namedBy(sale, held).filter(([c, d]) => !given.has(`${c}:${String(d._id)}`))
    const weight = bytes(sale) + brings.reduce((sum, [, d]) => sum + bytes(d), 0)
    if (page.sales.length && size + weight > PAGE_BYTES) {
      more = true
      break
    }
    for (const [c, d] of brings) {
      given.add(`${c}:${String(d._id)}`)
      page.named[c].push(d)
    }
    page.sales.push(sale)
    size += weight
  }
  if (more && page.sales.length) page.next = String(page.sales[page.sales.length - 1]._id)
  return page
}
