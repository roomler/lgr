/**
 * What the audited import of a fenced export (`fenced-import.service.ts`) says of a document it does not bring in,
 * and whose business that is (FR-20.84, #1694): a person's, or nobody's, because lgrai.app has it already or makes
 * it again itself.
 *
 * ⚠ A reason is nobody's only when something else shows that nothing is missing. Stock of a sale lgrai.app held
 * before the import, which never arrived, looks like stock the import makes again, and no sale makes it: a person's.
 */
import type { mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import { FencedImportItem, Invoice, type FencedLegalDoc } from 'db/models'
import { homeLine } from './home-digest.js'
import { moveCollections } from './move-bundle.js'
import { APPLIED, keyOf } from './promotion-held.service.js'

type ObjectId = mongo.ObjectId
type Doc = Record<string, any>
export interface Verdict { outcome: 'imported' | 'skipped'; reason: string; detail?: string }

const ENTRIES = new Map(moveCollections().map(e => [e.collection, e]))
const no = (reason: string, detail: string): Verdict => ({ outcome: 'skipped', reason, detail })
const HERE: Verdict = { outcome: 'imported', reason: 'already_here' }

/**
 * Whether lgrai.app's document is the export's, read as a move back compares them (`homeLine`). ⚠ Never field for
 * field: lgrai.app derives an invoice's running number for itself, which no export carries, so every sale the
 * server had sent would read as changed.
 */
export function unchanged(coll: string, there: Doc, doc: Doc): boolean {
  const entry = ENTRIES.get(coll)
  return !!entry && homeLine(entry, there) === homeLine(entry, doc)
}

/** Not brought in, and nothing for a person to do. */
const NEEDS_NOBODY: readonly string[] = ['made_by_its_sale', 'made_again', 'gone_here_too']
/**
 * Brought in, and still something for a person: a session's entry waits, a number was issued twice, a receipt or a refund is in
 * doubt, a storno's goods did not come back.
 */
const IN_AND_FOR_A_PERSON: readonly string[] = ['session_not_journaled', 'number_clash', 'in_doubt', 'return_not_booked']
/** Brought in, and said by name all the same. */
export const SAID_THOUGH_IN: readonly string[] = [...IN_AND_FOR_A_PERSON, 'without_file', 'brought_back']

/** Whose a row of the import is. */
export type Side = 'broughtIn' | 'here' | 'person' | 'notBooked' | 'nobody'

/** ⚠ The one answer to it, for the numbers (`tallyOf`) and for the list alike: else the card says 0 above a list of two. */
export function sideOf(outcome: string, reason = ''): Side {
  if (outcome === 'failed') return reason === 'booked_in_part' ? 'person' : 'notBooked'
  if (outcome === 'imported') return reason === 'already_here' ? 'here' : IN_AND_FOR_A_PERSON.includes(reason) ? 'person' : 'broughtIn'
  return NEEDS_NOBODY.includes(reason) ? 'nobody' : 'person'
}
/** The rows a person has to look at, those not booked among them: `sideOf` as a query. */
export const FOR_A_PERSON = { $or: [{ outcome: 'imported', reason: { $in: [...IN_AND_FOR_A_PERSON] } }, { outcome: 'failed' }, { outcome: 'skipped', reason: { $nin: [...NEEDS_NOBODY] } }] }

export type Tally = Record<Side, number>

/** An import's counts (`<outcome>:<reason>`) as the review says them: each document in one of the five. */
export function tallyOf(counts: Record<string, number> | null | undefined): Tally {
  const t: Tally = { broughtIn: 0, here: 0, person: 0, notBooked: 0, nobody: 0 }
  for (const [key, n] of Object.entries(counts ?? {})) {
    const [outcome, reason] = key.split(':')
    t[sideOf(outcome!, reason)] += n
  }
  return t
}

/** A plain number from what canonical EJSON parses into (`Double`, `Int32`, `Long`). */
const num = (v: any): number | undefined => {
  if (v === null || v === undefined) return undefined
  if (typeof v === 'number') return v
  if (typeof v?.toNumber === 'function') return v.toNumber()
  const n = Number(typeof v?.valueOf === 'function' ? v.valueOf() : v)
  return Number.isFinite(n) ? n : undefined
}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

/** A sale or invoice of an export as the review lists it. */
export function legalDocOf(d: Doc): FencedLegalDoc {
  return {
    coll: 'invoices', id: String(d._id), number: str(d.invoiceNumber), type: str(d.type), direction: str(d.direction), status: str(d.status),
    ...(d.issueDate instanceof Date ? { issueDate: d.issueDate } : {}), total: num(d.total), currency: str(d.currency),
    ...(d.updatedAt instanceof Date ? { updatedAt: d.updatedAt } : {}),
  }
}

/** What a person knows a document by. ⚠ Of a kind the import does not bring in only its number: an employee's name is not for this list. */
export function nameOf(coll: string, d: Doc | null | undefined): string | undefined {
  if (!d) return undefined
  const person = coll === 'contacts' ? str(d.companyName) || [d.firstName, d.lastName].filter(Boolean).join(' ') : ''
  const named = ['products', 'productcategories', 'warehouses'].includes(coll) ? str(d.name) : coll === 'tags' ? str(d.value) : undefined
  const name = person || named || str(d.originalName) || str(d.movementNumber) || str(d.sessionNumber) || str(d.invoiceNumber) || str(d.entryNumber) || str(d.orderNumber) || str(d.deliveryNumber) || str(d.countNumber)
  return name?.slice(0, 200)
}

/** What a document names that must be on lgrai.app for it: its customer, its goods and its stores. */
export function namesOf(doc: Doc): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = []
  if (doc.contactId) out.push(['contacts', doc.contactId])
  for (const l of doc.lines ?? []) {
    if (l?.productId) out.push(['products', l.productId])
    if (l?.warehouseId) out.push(['warehouses', l.warehouseId])
  }
  for (const id of [doc.register?.warehouseId, doc.fromWarehouseId, doc.toWarehouseId]) if (id) out.push(['warehouses', id])
  return out
}

/**
 * Stock a sale made on the site, which lgrai.app does not have. The import of its sale makes it again, or the sale is
 * listed and its stock with it. Otherwise nothing makes it: the sale was here before the export, or is nowhere.
 */
export async function stockOfSale(run: { org: ObjectId; runId: ObjectId }, doc: Doc): Promise<Verdict> {
  const sale = keyOf(doc.invoiceId)
  const goesWithIt = no('made_by_its_sale', `the stock of ${sale}`)
  if (!APPLIED.has(String(doc.status))) return goesWithIt
  const said: any = await FencedImportItem.findOne({ exportId: run.runId, coll: 'invoices', docKey: sale }, { reason: 1 }).lean()
  if (said && said.reason !== 'already_here') return goesWithIt
  return said || (await Invoice.exists({ _id: doc.invoiceId, orgId: run.org }).exec())
    ? no('stock_not_here', `lgrai.app holds the sale ${sale} from before, and not this stock of it`)
    : no('sale_not_here', `the stock of ${sale}, which is neither on lgrai.app nor in the export`)
}

/** Kept by lgrai.app itself as it books: the stock's count and cost, and the numbering. */
const MADE_AGAIN: ReadonlySet<string> = new Set(['stocklevels', 'costlayers', 'sequences'])
/** What a journal entry of the site can be the entry of. */
const POSTS = ['invoices', 'possessions', 'stockmovements']

export type LeftItem = { kind: 'doc'; coll: string; doc: Doc } | { kind: 'deleted'; coll: string; id: unknown }
export interface LeftRow extends Verdict { coll: string; key: string; name?: string }

/** The documents of `ids` that lgrai.app holds of the org, by kind and id, every value with its BSON type. */
async function heldNow(org: ObjectId, items: readonly LeftItem[]): Promise<Map<string, Doc>> {
  const ids = new Map<string, any[]>()
  for (const it of items) ids.set(it.coll, [...(ids.get(it.coll) ?? []), it.kind === 'doc' ? it.doc._id : it.id])
  const out = new Map<string, Doc>()
  for (const [coll, list] of ids) {
    const mine: Doc = { _id: { $in: list }, ...(ENTRIES.get(coll)?.orgPath === '_id' ? {} : { orgId: org }) }
    for (const d of await mongoose.connection.db!.collection(coll).find(mine, { promoteValues: false }).toArray()) out.set(`${coll}|${keyOf(d._id)}`, d)
  }
  return out
}

/** The document is on lgrai.app, and not as the import brings one in: nothing makes its entry again (#1691). */
const NOT_POSTED = ['already_here', 'same_id', 'late_sales', 'booked_in_part', 'stock_not_here', 'sale_not_here']

/**
 * The journal entries nobody has to look at: of a document this run brought in, whose entry it makes, and of one that stayed
 * out, whose entry is made with it when a person enters it. ⚠ Never of one that is here on its own, a till session that was
 * open when the server was lost above all: its day's entry is made by nobody.
 */
async function entriesOfTheRun(runId: ObjectId, items: readonly LeftItem[]): Promise<Set<string>> {
  const sources = new Map<string, string>()
  for (const it of items) if (it.kind === 'doc' && it.coll === 'journalentries' && it.doc.sourceId) sources.set(keyOf(it.doc._id), keyOf(it.doc.sourceId))
  if (!sources.size) return new Set()
  const rows: any[] = await FencedImportItem.find({ exportId: runId, coll: { $in: POSTS }, docKey: { $in: [...new Set(sources.values())] }, reason: { $nin: NOT_POSTED } }, { docKey: 1 }).lean()
  const run = new Set(rows.map(r => r.docKey))
  return new Set([...sources].filter(([, source]) => run.has(source)).map(([entry]) => entry))
}

/** What the import says of deletions and of the kinds it does not bring in. */
export async function judgeLeft(run: { org: ObjectId; runId: ObjectId }, items: readonly LeftItem[]): Promise<LeftRow[]> {
  const [held, posted] = await Promise.all([heldNow(run.org, items), entriesOfTheRun(run.runId, items)])
  return items.map((it) => {
    if (it.kind === 'deleted') {
      const there = held.get(`${it.coll}|${keyOf(it.id)}`)
      const verdict = there ? no('deletion', 'a deletion is never applied by an import') : no('gone_here_too', 'lgrai.app does not hold it either')
      return { coll: it.coll, key: `deleted:${keyOf(it.id)}`, name: nameOf(it.coll, there), ...verdict }
    }
    const key = keyOf(it.doc._id)
    const there = held.get(`${it.coll}|${key}`)
    const row = { coll: it.coll, key, name: nameOf(it.coll, it.doc) }
    if (there && unchanged(it.coll, there, it.doc)) return { ...row, ...HERE }
    if (MADE_AGAIN.has(it.coll)) return { ...row, ...no('made_again', 'lgrai.app keeps it itself as it books') }
    if (posted.has(key)) return { ...row, ...no('made_again', `the entry of ${keyOf(it.doc.sourceId)}`) }
    return { ...row, ...no('not_imported_kind', `${it.coll} is brought in by a person`) }
  })
}
