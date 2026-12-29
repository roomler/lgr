/**
 * #1563: what an import finds of a document that is in the system already. `dedupe.ts` says that it is there; this says
 * whether it is whole.
 *
 *   whole       booked, or a draft or a booked document a person has worked on since: its state rules.
 *   half        an import made it and was cut, and nobody has touched it: the next import of the document finishes it.
 *   unfinished  it is not whole, and an import cannot tell what a person meant by it: named, never finished. So is one
 *               whose supplier cannot be told from this document's (#1700), and one whose booking was taken back (#1818).
 *   live        it may still be being made: by a release before the claim of `import-claim.ts`, or by a confirm.
 *
 * Since #1563 a stock document and an invoice are booked in one transaction, so what is found half made of them is of a
 * release before it. A cash sale is still made in steps (`cash-register/register.service`).
 *
 * ⚠ Asked under the document's claim: without it a half that another import is making reads as one left behind. The
 * analysis asks without it, and only tells.
 */
import { AuditLog, Invoice, StockMovement } from 'db/models'
import { isPendingNumber } from '../cash-register/pending-number.js'
import { isImportedDocument } from '../cash-register/imported-document.js'
import { SETTLED_ON_ISSUE, settlesOnIssue } from '../cash-settlement.service.js'
import { documentStockLines, stockKindOf } from '../invoicing.service.js'
import { GOODS_UNSURE, HAND_UNSURE, TAKEN_BACK, asksWhose, findDuplicateCashSale, findDuplicateInvoice, findMovementsOf, markerWritten, sameGoods, type Own } from './dedupe.js'
import { enteredByHand, goodsByOther, shownDeliveries } from './hand-delivery.js'
import { IMPORT_CLAIM_MS } from './import-claim.js'
import { clean } from './detect.js'
import type { DuplicateHit, ImportTarget, MappedInvoice, MappedMovement } from './types.js'

/** ⚠ Each has its row in `ui-shared/docWarningText`, as `dedupe.ts`'s reasons do. */
export const DRAFT_MOVEMENT = 'imported as a draft, its goods have not moved'
export const PART_MOVEMENT = 'booked in part, its goods that go the other way have not moved'
export const NO_GOODS = 'issued, but its goods have not moved'
export const NO_PAYMENT = 'issued, but its payment is not recorded'
export const SALE_CHANGED = 'imported in part, and not the same as this document any more'
/** Said by an analysis of a document the import will finish. */
export const finishes = (number: string): string => `the import of this document was cut — importing it now finishes ${number}`

export type Side = 'to' | 'from'
export type Standing =
  /** `ids`: every document of it, for the file that booked it. */
  | { is: 'whole'; hit: DuplicateHit; ids: string[]; invoice?: any }
  | { is: 'unfinished'; hit: DuplicateHit; ids: string[] }
  | { is: 'live'; hit: DuplicateHit; until: Date }
  /** `drafts`, `booked`: a stock document's movements, by the side its goods go. `sale`: the cash sale. */
  | { is: 'half'; hit: DuplicateHit; drafts: Map<Side, any>; booked: Map<Side, any>; sale?: any }

/** The way a movement's goods go. A completed one keeps an external warehouse in fields of its own. */
export const sideOf = (m: any): Side => ((m.toWarehouseId || m.externalToWarehouseId) && !(m.fromWarehouseId || m.externalFromWarehouseId) ? 'to' : 'from')

/** An earlier version's import wrote its document more than once, moments apart. A save after that is a person's. */
const SAVED_SINCE_MS = 10_000

const ageOf = (doc: any): number => Date.now() - new Date(doc.createdAt).getTime()

/** An entry says that the import came to its end, or that a person did something with it. */
const inTheTrail = async (orgId: string, entityType: string, id: unknown): Promise<boolean> =>
  !!await AuditLog.exists({ orgId, entityType, entityId: id })

/**
 * Nobody has touched it since an import was cut in it. ⚠ Both are asked: a save of a draft movement leaves no entry in
 * the trail, and a copy of an org has no trail at all.
 */
const untouched = async (orgId: string, entityType: string, doc: any): Promise<boolean> =>
  new Date(doc.updatedAt).getTime() - new Date(doc.createdAt).getTime() < SAVED_SINCE_MS && !await inTheTrail(orgId, entityType, doc._id)

async function movementStanding(orgId: string, movements: MappedMovement[], own?: Own): Promise<Standing | null> {
  const { rows: all, undone, asks } = await findMovementsOf(orgId, movements, own)
  const stands = all.some(m => !m.reversedBy)
  // #1763: nothing an import booked is certainly this paper's; a person may have entered it.
  if (!stands || asks) {
    const { rows, differs } = await enteredByHand(orgId, movements, own)
    if (rows.length) {
      const [first] = rows, reason = `${HAND_UNSURE}${differs.length ? `: ${differs.join(', ')}` : ''}`
      return { is: 'unfinished', hit: { id: String(first._id), number: first.movementNumber, status: first.status, reason, hand: await shownDeliveries(orgId, rows) }, ids: rows.map(m => String(m._id)) }
    }
  }
  if (!stands) {
    // #1818: its booking was taken back. Before it is booked again: are its goods in stock by another way?
    const asked = (rows: any[], reason: string): Standing => ({ is: 'unfinished', hit: { id: String(rows[0]._id), number: `${rows.slice(0, 5).map(m => m.movementNumber).join(', ')}${rows.length > 5 ? ', …' : ''}`, status: rows[0].status, reason }, ids: rows.map(m => String(m._id)) })
    const others = await goodsByOther(orgId, movements, [...undone, ...all], own)
    return others.length ? asked(others, GOODS_UNSURE) : all.length ? asked(all.slice(0, 1), TAKEN_BACK) : null
  }
  const found = await standingAmong(orgId, movements, all)
  return asks && (found.is === 'whole' || found.is === 'half')
    ? { is: 'unfinished', hit: { id: String(all[0]._id), number: all[0].movementNumber, status: all[0].status, reason: asks }, ids: all.map(m => String(m._id)) } : found
}

/** `all`: every movement that carries the document's marker, another supplier's left out. */
async function standingAmong(orgId: string, movements: MappedMovement[], all: any[]): Promise<Standing> {
  const key = clean(movements[0]!.marker), marker = `\\(${markerWritten(key)}\\)`, its = new RegExp(marker), noted = { $regex: marker }
  // One that a person took back is not the one to look at, where another stands.
  const named = all.find(m => !m.reversedBy) ?? all[0]
  const hit: DuplicateHit = { id: String(named._id), number: named.movementNumber, status: named.status, reason: `already booked (${key})` }
  const rows = all.filter(m => its.test(String(m.notes)))
  const ids = rows.length ? rows.map(m => String(m._id)) : [hit.id]
  const drafts = rows.filter(m => m.status === 'draft')
  if (!drafts.length) {
    // „(+)" and „(−)": the document had goods both ways, and one of the two is all there is, the other not cancelled by a
    // person. ⚠ One of an earlier import, cancelled before this side was booked, says nothing of it.
    const part = movements.length > 1 && rows.length === 1 && !rows[0].reversedBy && /\([+−]\)$/.test(String(rows[0].notes))
      && !(await StockMovement.find({ orgId, notes: noted, status: 'cancelled' }).lean())
        .some(m => sideOf(m) !== sideOf(rows[0]) && new Date(m.createdAt).getTime() > new Date(rows[0].createdAt).getTime() - SAVED_SINCE_MS)
    return part ? { is: 'unfinished', hit: { ...hit, reason: PART_MOVEMENT }, ids } : { is: 'whole', hit, ids }
  }
  // Its goods have moved, every way they go: a draft beside that is no half of it, and whoever confirms it moves them twice.
  // ⚠ Its own goods: a person's movement may cite the document for some of them.
  const moved = rows.filter(m => m.status !== 'draft' && !m.reversedBy)
  if (movements.every(m => moved.filter(r => sideOf(r) === sideOf(m) && sameGoods(r, m)).length >= movements.filter(o => sideOf(o) === sideOf(m)).length)) {
    return { is: 'whole', hit: { ...hit, id: String(moved[0]._id), number: moved[0].movementNumber, status: moved[0].status }, ids: moved.map(m => String(m._id)) }
  }
  const first = drafts[0], of: DuplicateHit = { id: String(first._id), number: first.movementNumber, status: 'draft', reason: DRAFT_MOVEMENT }
  const held = drafts.find(m => m.claimedUntil && new Date(m.claimedUntil).getTime() > Date.now())
  if (held) return { is: 'live', hit: of, until: held.claimedUntil }
  const bySide = (list: any[]) => new Map<Side, any>(list.map(m => [sideOf(m), m]))
  const wanted = new Set(movements.map(sideOf))
  const matches = wanted.size === movements.length && new Set(rows.map(sideOf)).size === rows.length && rows.every(m => wanted.has(sideOf(m)))
  for (const m of drafts) if (!matches || m.invoiceId || !await untouched(orgId, 'stock_movement', m)) return { is: 'unfinished', hit: of, ids }
  const young = drafts.find(m => ageOf(m) < IMPORT_CLAIM_MS)
  if (young) return { is: 'live', hit: of, until: new Date(new Date(young.createdAt).getTime() + IMPORT_CLAIM_MS) }
  return { is: 'half', hit: of, drafts: bySide(drafts), booked: bySide(rows.filter(m => m.status !== 'draft')) }
}

/** What an issued document that an import made still owes. Asked only of one whose issue is not in the trail: that entry is the import's last write. */
async function owedBy(orgId: string, doc: any): Promise<string | null> {
  if (!isImportedDocument(doc) || !['sent', 'received'].includes(doc.status) || await inTheTrail(orgId, 'invoice', doc._id)) return null
  const goods = await documentStockLines({ ...doc, id: String(doc._id), orgId })
  if (goods?.refusal) return NO_GOODS
  if (goods?.byWarehouse.size) {
    const { type, side } = stockKindOf(doc)
    const moved = await StockMovement.find({ orgId, invoiceId: doc._id, type, status: { $in: ['completed', 'confirmed'] } }, { fromWarehouseId: 1, toWarehouseId: 1 }).lean()
    const at = new Set(moved.map((m: any) => String(side === 'from' ? m.fromWarehouseId : m.toWarehouseId)))
    if ([...goods.byWarehouse.keys()].some(w => !at.has(w))) return NO_GOODS
  }
  return settlesOnIssue(doc) && SETTLED_ON_ISSUE[doc.paymentMethod] && doc.total > 0 && !doc.payments?.length ? NO_PAYMENT : null
}

async function invoiceStanding(orgId: string, mapped: MappedInvoice, own?: Own): Promise<Standing | null> {
  const hit = await findDuplicateInvoice(orgId, mapped.reference || '', mapped.type || 'invoice', mapped.direction || 'outgoing', mapped, own)
  if (!hit) return null
  // ⚠ A draft is never issued by an import that finds it: one left by a cut reads as one a person asked for, or one whose
  // issue was refused, and issuing draws a legal number and moves goods.
  if (hit.status === 'draft' || asksWhose(hit.reason)) return { is: 'unfinished', hit, ids: [hit.id] }
  const invoice: any = await Invoice.findOne({ _id: hit.id, orgId }).lean()
  const owed = invoice && await owedBy(orgId, invoice)
  return owed ? { is: 'unfinished', hit: { ...hit, reason: owed }, ids: [hit.id] } : { is: 'whole', hit, ids: [hit.id], invoice }
}

/**
 * A cash sale an import did not finish has no `completedAt`. ⚠ Nor has one a copy of the old register made
 * (`cash-register/copy-org`), which is whole: so what is looked at is the lease this import writes, and, of a release before
 * it, a number that is still to come, since the number comes after the goods.
 */
async function saleStanding(orgId: string, mapped: MappedInvoice): Promise<Standing | null> {
  const hit = await findDuplicateCashSale(orgId, mapped.reference || '')
  if (!hit) return null
  const sale: any = await Invoice.findOne({ _id: hit.id, orgId }).lean()
  const pending = isPendingNumber(sale?.invoiceNumber)
  if (!sale || sale.completedAt || sale.register?.origin !== 'import' || !(pending || sale.leaseUntil)) return { is: 'whole', hit, ids: [hit.id] }
  // The sale has no number yet: it is named by its day.
  const of = { ...hit, number: pending ? clean(mapped.reference) : hit.number }
  const touched = sale.status !== 'paid' || sale.register.stornoState || (sale.leaseUntil ? await inTheTrail(orgId, 'invoice', sale._id) : !await untouched(orgId, 'invoice', sale))
  if (touched || Math.abs(sale.total - mapped.total) > 0.005) return { is: 'unfinished', hit: { ...of, reason: SALE_CHANGED }, ids: [hit.id] }
  if (!sale.leaseUntil && ageOf(sale) < IMPORT_CLAIM_MS) return { is: 'live', hit: of, until: new Date(new Date(sale.createdAt).getTime() + IMPORT_CLAIM_MS) }
  // A release before this one confirmed the goods apart from the sale: such a confirm, cut, holds its draft for a while.
  const held: any = await StockMovement.findOne({ orgId, invoiceId: sale._id, status: 'draft', claimedUntil: { $gt: new Date() } }).lean()
  if (held) return { is: 'live', hit: of, until: held.claimedUntil }
  return { is: 'half', hit: of, drafts: new Map(), booked: new Map(), sale }
}

/** `extra`: a stored analysis has null where the document has no second movement. `own`: what the paper's own file booked. */
export function standingOf(orgId: string, target: ImportTarget, mapped: any, extra?: MappedMovement[] | null, own?: Own): Promise<Standing | null> {
  if (target === 'movement') return movementStanding(orgId, [mapped, ...(extra ?? [])], own)
  return mapped?.type === 'cash_sale' ? saleStanding(orgId, mapped) : invoiceStanding(orgId, mapped, own)
}

/** For an analysis: the document that is in the way of this one, or the sentence that says the import finishes it. */
export async function alreadyHere(orgId: string, target: ImportTarget, mapped: any, extra?: MappedMovement[] | null, own?: Own): Promise<{ duplicate?: DuplicateHit; note?: string }> {
  const found = await standingOf(orgId, target, mapped, extra, own)
  if (!found) return {}
  return found.is === 'half' ? { note: finishes(found.hit.number) } : { duplicate: found.hit }
}
