/**
 * "Have we already imported this?" — checked before anything is written, so a re-run of a
 * day folder is a no-op instead of a double-booking.
 *
 * Each target has its own natural key:
 *   invoices/bills   → the legacy document number, held in `reference` while the document
 *                      is a draft and baked into `invoiceNumber` (`<prefix>-<number>`) once
 *                      issued. The prefix is the org's CONFIGURED one, resolved from the
 *                      sequences registry — the CLI scripts' hardcoded /^INV-(\d{6,})$/ is
 *                      precisely the assumption not to repeat here.
 *   cash register    → `reference = salesAnalysis:<date>` (one CSR document per day).
 *   stock movements  → a marker inside `notes` (`stokrazp:<n>`, `sklrazp:<n>`, `sklisk:<n>`,
 *                      `corr:<n>`, `storeOperations:<date>`), because StockMovement has no
 *                      reference field. These are the same markers `check-doc-sequences`
 *                      verifies, so the UI and the audit script agree on what "imported"
 *                      means.
 *
 * ⚠ The number of a document somebody SENT us is the sender's, and two suppliers use the same one (#1700): it is looked for
 * by its number and its supplier (`senders`). Another supplier's is another document; one whose supplier cannot be told
 * from this one's is asked about (`SUPPLIER_UNSURE`), since either guess loses a bill or books one twice.
 */
import { Contact, File as FileModel, Invoice, StockMovement } from 'db/models'
import { MOVEMENT_MARKER_PREFIX } from 'config/movement-notes'
import { resolveDocPrefix } from '../invoice-numbering.service.js'
import { clean, digits } from './detect.js'
import { foldHomoglyphs } from './matching.js'
import { foldName } from './supplier-name.js'
import type { ContactFill } from './matching.js'
import type { DuplicateHit, MappedMovement } from './types.js'

/** ⚠ It has its row in `ui-shared/docWarningText`, as the reasons below do. */
export const SUPPLIER_UNSURE = 'a document with this number is here, and it could not be told whether its supplier is the same'

/** What an import knows of who sent its document. */
interface Paper { contactId?: string; contactGuess?: string; contactName?: string; contactFill?: ContactFill; newContact?: { name?: string; eik?: string; vat?: string } }

/** The company numbers a party holds: ЕИК, or VAT number (BG and the ЕИК). A branch's 13 digits begin with its company's 9. */
const companyNumbers = (...values: unknown[]): string[] =>
  values.map(digits).filter(d => d && !/^(\d)\1*$/.test(d)).map(d => (d.length === 13 ? d.slice(0, 9) : d))

const LEGAL_FORM = new Set(['ЕООД', 'ООД', 'ЕАД', 'АД', 'ЕТ', 'СД', 'КД', 'КДА', 'EOOD', 'OOD', 'EAD', 'AD', 'ET', 'LTD', 'LLC', 'INC', 'GMBH', 'SRL', 'SPA', 'DOO', 'DOOEL', 'ДОО', 'ДООЕЛ'].map(f => foldHomoglyphs(f.toLowerCase())))
const nameWords = (name: unknown): string[] => foldHomoglyphs(foldName(clean(name))).split(' ').filter(w => w && !LEGAL_FORM.has(w))
/** One name's words are all in the other's: „Алфа" and „АЛФА - Трейд ЕООД". Nothing to compare is no difference. */
function namesAlike(a: unknown, b: unknown): boolean {
  const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length)
  return short!.every(w => long!.includes(w))
}

/**
 * Whose a stored document is, beside the paper in hand:
 *   same     the paper's own file booked it; or one contact, or one company number on both.
 *   other    two contacts with a company number each; or two names that differ, where a contact or a number says who sent it.
 *   unread   nothing says who sent one of the two, and nothing says that they differ.
 *   unsure   it may be one supplier read or entered twice: its name again under another number or none, or the document
 *            itself again (`alike`) under another name.
 */
type Sent = 'same' | 'other' | 'unread' | 'unsure'

async function senders(orgId: string, paper: Paper, stored: any[], fileId?: string): Promise<(doc: any, alike: boolean) => Sent> {
  const ids = [paper.contactId, ...stored.map(d => d.contactId)].map(id => String(id ?? '')).filter(id => /^[0-9a-f]{24}$/i.test(id))
  const contacts = new Map((await Contact.find({ orgId, _id: { $in: ids } }, { companyName: 1, taxNumber: 1, vatNumber: 1 }).lean()).map(c => [String(c._id), c]))
  const file = fileId && /^[0-9a-f]{24}$/i.test(fileId) ? await FileModel.findOne({ _id: fileId, orgId }, { entityId: 1 }).lean() : null
  const its = contacts.get(String(paper.contactId ?? '')), itsNumbers = companyNumbers(its?.taxNumber, its?.vatNumber)
  // A contact found by a part of its name is a guess, until a person chooses another: it says nothing of who sent the paper.
  const guess = !!its && paper.contactGuess === String(its._id)
  const read = [...itsNumbers, ...companyNumbers(paper.contactFill?.taxNumber, paper.newContact?.eik, paper.newContact?.vat)]
  const name = its?.companyName ?? paper.newContact?.name ?? paper.contactName
  return (doc, alike) => {
    if (file?.entityId && String(file.entityId) === String(doc._id)) return 'same'
    const from = contacts.get(String(doc.contactId ?? ''))
    if (!from || guess || !(its || read.length)) return from && !namesAlike(name, from.companyName) ? 'unsure' : 'unread'
    if (its && String(its._id) === String(from._id)) return 'same'
    const numbers = companyNumbers(from.taxNumber, from.vatNumber)
    if (numbers.some(n => read.includes(n))) return 'same'
    if (numbers.length && itsNumbers.length) return 'other'
    return alike || namesAlike(name, from.companyName) ? 'unsure' : 'other'
  }
}

/** Escape for embedding in a RegExp (display prefixes allow `-` and `_`). */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * An invoice/bill carrying this legacy document number, if one exists.
 * Matches drafts (by `reference`) and issued documents (by `<configuredPrefix>-<number>`).
 */
export async function findDuplicateInvoice(
  orgId: string,
  reference: string,
  type: string,
  direction: string,
  /** Of a document received: who sent it. One that says nothing is asked about. */
  paper: Paper & { total?: number } = {},
  fileId?: string,
): Promise<DuplicateHit | null> {
  const ref = clean(reference)
  if (!ref) return null

  const or: any[] = [{ reference: ref }]
  const prefix = await resolveDocPrefix(orgId, type, direction, 'issued')
  if (prefix && /^\d+$/.test(ref)) {
    or.push({ invoiceNumber: `${prefix}-${ref}` })
    // Older imports may predate a prefix rename — also look for a bare `<anything>-<number>`
    // whose numeric tail is this document, restricted to the same type/direction below.
    or.push({ invoiceNumber: { $regex: `^${escapeRe(prefix)}-${ref}$` } })
  }

  let hits: any[] = await Invoice.find(
    { orgId, type, direction, status: { $nin: ['voided', 'cancelled'] }, $or: or } as any,
    { invoiceNumber: 1, status: 1, reference: 1, contactId: 1, total: 1 },
  ).sort({ _id: 1 }).limit(200).lean()
  let unsure = false
  if (direction === 'incoming' && hits.length) {
    const sent = await senders(orgId, paper, hits, fileId)
    const whose = new Map(hits.map(h => [h, sent(h, Math.abs(Number(h.total) - Number(paper.total)) < 0.01)]))
    const own = hits.filter(h => whose.get(h) === 'same')
    unsure = !own.length
    hits = unsure ? hits.filter(h => whose.get(h) !== 'other') : own
  }
  // #1563: the issued one is the document, whatever draft stands beside it.
  const hit = hits.find(h => h.status !== 'draft') ?? hits[0]
  if (!hit) return null
  return {
    id: String(hit._id),
    number: hit.invoiceNumber,
    status: hit.status,
    reason: unsure ? SUPPLIER_UNSURE : hit.status === 'draft' ? 'already imported as a draft' : 'already issued',
  }
}

/** The one cash-sale document for a day, keyed by `reference = salesAnalysis:<date>`. */
export async function findDuplicateCashSale(orgId: string, reference: string): Promise<DuplicateHit | null> {
  const ref = clean(reference)
  if (!ref) return null
  const hit: any = await Invoice.findOne(
    { orgId, type: 'cash_sale', reference: ref, status: { $nin: ['voided', 'cancelled'] } } as any,
    { invoiceNumber: 1, status: 1 },
  ).lean()
  return hit
    ? { id: String(hit._id), number: hit.invoiceNumber, status: hit.status, reason: `already imported (${ref})` }
    : null
}

/** The goods of a movement, whatever the order of its lines; null where a line names no article. */
const goodsOf = (lines: Array<{ productId?: unknown; quantity: number }>): string | null =>
  lines.every(l => l.productId) ? lines.map(l => `${l.productId}:${+Number(l.quantity).toFixed(6)}`).sort().join() : null
export function sameGoods(a: { lines?: any[] }, b: { lines?: any[] }): boolean {
  const goods = goodsOf(a.lines ?? [])
  return goods !== null && goods === goodsOf(b.lines ?? [])
}
const sameDay = (a: unknown, b: unknown): boolean => Math.abs(new Date(a as string).getTime() - new Date(b as string).getTime()) < 86_400_000

/** A supplier's delivery. Every other note is ours, and so is its number. */
const isDelivery = (marker: string): boolean => marker.startsWith(`${MOVEMENT_MARKER_PREFIX.goods_receipt}:`)

async function whoseMovements(orgId: string, movements: MappedMovement[], rows: any[], fileId?: string): Promise<Sent[]> {
  const sent = await senders(orgId, movements[0]!, rows, fileId)
  return rows.map((m) => {
    const alike = movements.some(of => sameDay(of.date, m.date) && sameGoods(of, m))
    const is = sent(m, alike)
    return is === 'unread' && alike ? 'same' : is
  })
}

/** Of movements found by a document's marker, those that are not another supplier's. `booked`: what the document says it booked itself. */
export async function withoutOtherSuppliers(orgId: string, movements: MappedMovement[], rows: any[], booked: unknown[]): Promise<any[]> {
  if (!rows.length || !isDelivery(clean(movements[0]?.marker))) return rows
  const whose = await whoseMovements(orgId, movements, rows), own = new Set(booked.map(String))
  return rows.filter((m, i) => own.has(String(m._id)) || whose[i] !== 'other')
}

/**
 * The stock movements whose notes carry the document's marker, another supplier's left out. Narrowed by a `$regex` on notes
 * and then confirmed here, as a whole: the marker of number 100 begins the one of 1001. It is ASCII, so no Cyrillic ever
 * reaches Mongo as a pattern.
 *
 * ⚠ Most deliveries name no supplier on file, neither the paper nor the movement. The same goods of the same day under the
 * same number are the same paper all the same; anything else is `unsure`.
 */
export async function findMovementsOf(orgId: string, movements: MappedMovement[], fileId?: string): Promise<{ rows: any[]; unsure: boolean }> {
  const marker = clean(movements[0]?.marker)
  if (!marker) return { rows: [], unsure: false }
  const whole = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(marker)}(?![\\p{L}\\p{N}_/-])`, 'u')
  const rows: any[] = (await StockMovement.find({ orgId, notes: { $regex: escapeRe(marker) }, status: { $ne: 'cancelled' } }).sort({ _id: 1 }).limit(200).lean())
    .filter(m => whole.test(String(m.notes ?? '')))
  if (!rows.length || !isDelivery(marker)) return { rows, unsure: false }
  const whose = await whoseMovements(orgId, movements, rows, fileId)
  return { rows: rows.filter((_, i) => whose[i] !== 'other'), unsure: !whose.includes('same') }
}
