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
 * from this one's is asked about (`asksWhose`), since either guess loses a bill or books one twice.
 */
import { AuditLog, Contact, DocFile, File as FileModel, Invoice, StockMovement } from 'db/models'
import { MOVEMENT_MARKER_PREFIX, isRemovalReversalNote } from 'config/movement-notes'
import { resolveDocPrefix } from '../invoice-numbering.service.js'
import { clean, digits } from './detect.js'
import { foldHomoglyphs, matchProductsExact } from './matching.js'
import { foldName } from './supplier-name.js'
import type { ContactFill } from './matching.js'
import type { DuplicateHit, MappedMovement } from './types.js'

/**
 * The questions, each followed by what differs or is not known (`: supplier name, total`). ⚠ Each has its row in
 * `ui-shared/docWarningText`, as the reasons below do, and the second one's advice never names „Allow duplicates": that would
 * book its goods twice. Under the first the paper names somebody else, and nothing else says that it is the same one. The
 * third (#1714) is of the booking that stands in the file's own row of Files, moved or renumbered by a person since.
 */
export const SUPPLIER_UNSURE = 'a document with this number is here, and it could not be told whether its supplier is the same'
export const PAPER_UNSURE = 'a document with this number is here, and it may be this same paper'
export const OWN_UNSURE = 'an earlier version of this file is booked, and what it booked says something else now'
/** #1763: of a delivery that a person entered in Movements, whose reference or note has the paper's number (`hand-delivery.ts`). */
export const HAND_UNSURE = 'a delivery entered by hand has this number, and it may be this same one'
/** #1818: of a document whose booking a person took back in Movements: they may not want it booked again, and only they know. */
export const TAKEN_BACK = 'booked before, and taken back by hand'
/** #1818: of a document whose booking was taken back, by a removal or by hand, where its goods are in stock by another movement (`hand-delivery.ts#goodsByOther`). */
export const GOODS_UNSURE = 'its booking was taken back, and there are the same goods by another movement'
/** #1818: of a file that lost to another booking, which no removal took back since: a person did, or changed it. The review asks; an import finds nothing in its way. */
export const REPLACED_SINCE = 'replaced by another booking, which was voided or changed since'
export const asksWhose = (reason: unknown): boolean => [SUPPLIER_UNSURE, PAPER_UNSURE, OWN_UNSURE, HAND_UNSURE, TAKEN_BACK, GOODS_UNSURE, REPLACED_SINCE].some(q => String(reason ?? '').startsWith(q))

/** What an import knows of who sent its document. */
export interface Paper { contactId?: string; contactGuess?: string; contactName?: string; contactFill?: ContactFill; newContact?: { name?: string; eik?: string; vat?: string } }
/** What the paper's own file booked: the file names it, and so does its row in Files (`committedIds`), whose new version is a new file. */
export interface Own { fileId?: string; booked?: unknown[]; /** #1763: deliveries entered by hand that a person said are not this one. */ another?: string[] }

/** The company numbers a party holds: ЕИК, or VAT number (BG and the ЕИК). A branch's 13 digits begin with its company's 9. */
const companyNumbers = (...values: unknown[]): string[] =>
  values.map(digits).filter(d => d && !/^(\d)\1*$/.test(d)).map(d => (d.length === 13 ? d.slice(0, 9) : d))

/** An ЕИК whose last digit agrees with the others: one digit misread mostly does not. Another country's number is not known to. */
function sound(number: string): boolean {
  if (!/^\d{9}$/.test(number)) return false
  const by = (from: number) => [...number.slice(0, 8)].reduce((s, d, i) => s + Number(d) * (i + from), 0) % 11
  return Number(number[8]) === (by(1) === 10 ? by(3) % 10 : by(1))
}

const LEGAL_FORM = new Set(['ЕООД', 'ООД', 'ЕАД', 'АД', 'ЕТ', 'СД', 'КД', 'КДА', 'EOOD', 'OOD', 'EAD', 'AD', 'ET', 'LTD', 'LLC', 'INC', 'GMBH', 'SRL', 'SPA', 'DOO', 'DOOEL', 'ДОО', 'ДООЕЛ'].map(f => foldHomoglyphs(f.toLowerCase())))
const nameWords = (name: unknown): string[] => foldHomoglyphs(foldName(clean(name))).split(' ').filter(w => w && !LEGAL_FORM.has(w))
/** One name's words are all in the other's: „Алфа" and „АЛФА - Трейд ЕООД". Nothing to compare is no difference. */
function namesAlike(a: unknown, b: unknown): boolean {
  const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length)
  return short!.every(w => long!.includes(w))
}

/** How a stored document compares with the paper, beside who sent it. */
interface Likeness {
  /** The document itself again: a bill's total, a delivery's goods of the same day. */
  alike: boolean
  /** So much alike that it is the same paper where nothing says who sent it. */
  settles?: boolean
  /** It does not carry the paper's number now: it keeps none of a supplier's, or a person corrected the one it had. */
  numberless?: boolean
  differs: string[]
}

/**
 * Whose a stored document is, beside the paper in hand:
 *   same     the paper's own file booked it; or one contact, or one company number on both.
 *   other    two names that differ, where a contact or a number says who sent it, and the document is not alike. ⚠ Alike,
 *            it is asked about, however sound both ЕИК are: a person may have corrected the supplier of this very paper.
 *   unsure   the rest: nothing says who sent one of the two, or it may be one supplier read or entered twice: its name
 *            again under another number or none, or the document itself again under another name. `asks`: the question.
 * `apart`: two contacts, each with a company number of its own.
 * `differs`: what differs or is not known.
 * `own`: unsure, and the paper's own row booked it: a person moved it to another supplier since, or gave it another number.
 */
interface Verdict { is: 'same' | 'other' | 'unsure'; asks: string; apart: boolean; own: boolean; differs: string[] }

/**
 * #1714: those of a row's own bookings that a person moved to another supplier: by the one the row keeps of its booking, and
 * by the trail, for a row stamped before it kept one. ⚠ One that nobody moved is no reason to ask: Files keeps one row for
 * a type and number, so another supplier's paper of the number is a new version in it, and is booked.
 */
async function movedSince(orgId: string, its: any[]): Promise<Set<string>> {
  const named = its.filter(d => d.contactId), ids = named.map(d => d._id)
  if (!ids.length) return new Set()
  const [rows, trail]: [any[], any[]] = await Promise.all([
    DocFile.find({ orgId, committedIds: { $in: ids } }).select('committedIds +committedContactId').lean(),
    AuditLog.find({ orgId, entityType: { $in: ['invoice', 'stock_movement'] }, entityId: { $in: ids }, action: { $ne: 'create' }, 'changes.field': 'contactId' }, { entityId: 1, changes: 1 }).lean(),
  ])
  // A row that kept no supplier does not say that its booking named none: only the trail does (#1764), as a bill made from it writes it.
  // ⚠ Never its first entry: that says what it was made with, as a change from nothing.
  const before = (id: string): unknown[] => [
    ...rows.filter(r => r.committedIds.some((b: unknown) => String(b) === id)).map(r => r.committedContactId).filter(Boolean),
    ...trail.filter(e => String(e.entityId) === id).flatMap(e => e.changes ?? []).filter((c: any) => c.field === 'contactId').map((c: any) => c.oldValue),
  ]
  return new Set(named.filter(d => before(String(d._id)).some(was => String(was ?? '') !== String(d.contactId))).map(d => String(d._id)))
}

export async function senders(orgId: string, paper: Paper, stored: any[], own: Own = {}): Promise<(doc: any, like: Likeness) => Verdict> {
  const ids = [paper.contactId, ...stored.map(d => d.contactId)].map(id => String(id ?? '')).filter(id => /^[0-9a-f]{24}$/i.test(id))
  const contacts = new Map((await Contact.find({ orgId, _id: { $in: ids } }, { companyName: 1, taxNumber: 1, vatNumber: 1 }).lean()).map(c => [String(c._id), c]))
  const file = own.fileId && /^[0-9a-f]{24}$/i.test(own.fileId) ? await FileModel.findOne({ _id: own.fileId, orgId }, { entityId: 1 }).lean() : null
  const booked = new Set((own.booked ?? []).map(String))
  const moved = await movedSince(orgId, stored.filter(d => booked.has(String(d._id))))
  const its = contacts.get(String(paper.contactId ?? ''))
  // A contact found by a part of its name is a guess, until a person chooses another: it says nothing of who sent the paper.
  const guess = !!its && paper.contactGuess === String(its._id)
  const itsNumbers = guess ? [] : companyNumbers(its?.taxNumber, its?.vatNumber)
  const read = [...itsNumbers, ...companyNumbers(paper.contactFill?.taxNumber, paper.newContact?.eik, paper.newContact?.vat)]
  const known = !guess && !!(its || read.length)
  const name = its?.companyName ?? paper.newContact?.name ?? paper.contactName
  return (doc, { alike, settles, numberless, differs }) => {
    const from = contacts.get(String(doc.contactId ?? '')), numbers = companyNumbers(from?.taxNumber, from?.vatNumber)
    const apart = !!its && !!from && !guess && !!itsNumbers.length && !!numbers.length && !numbers.some(n => itsNumbers.includes(n)) && String(its._id) !== String(from._id)
    const one = known && !!from && (String(its?._id) === String(from._id) || numbers.some(n => read.includes(n)))
    const strange = !!from && !one && !namesAlike(name, from.companyName)
    const itself = !!file?.entityId && String(file.entityId) === String(doc._id)
    const mine = !itself && !alike && booked.has(String(doc._id)) && (numberless === true || (strange && moved.has(String(doc._id))))
    const is = ((): Verdict['is'] => {
      if (itself) return 'same'
      if (mine) return 'unsure'
      if (strange && known && !alike) return 'other'
      // ⚠ Files keeps one row for a type and number, so another supplier's paper can be a version of this one's: never two
      // sound company numbers, whatever else is alike.
      if (booked.has(String(doc._id)) && (!strange || (alike && !(apart && [...numbers, ...itsNumbers].every(sound))))) return 'same'
      if (one) return numberless ? 'unsure' : 'same'
      return settles && !strange && !(known && from) ? 'same' : 'unsure'
    })()
    const says: Array<[boolean, string]> = [
      [guess, 'supplier guessed'], [!guess && !known && !clean(name), 'supplier not read'], [!its && !one && !!clean(name), 'supplier not on file'],
      [!from, 'no supplier in the system'], [!!from && !one && !!clean(name) && nameWords(name).join() !== nameWords(from.companyName).join(), 'supplier name'],
      [!!from && !one && known && !!(numbers.length || read.length), 'company number'],
      [!!its && !!from && !one && !guess && !strange, 'the supplier twice on file'],
    ]
    const list = [...says.filter(([so]) => so).map(([, what]) => what), ...differs]
    return { is, apart, own: mine, differs: list, asks: `${mine ? OWN_UNSURE : strange && !alike ? SUPPLIER_UNSURE : PAPER_UNSURE}${list.length ? `: ${list.join(', ')}` : ''}` }
  }
}

/** Escape for embedding in a RegExp (display prefixes allow `-` and `_`). */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A sender's number without the zeros before it: 1001 and 0000001001 are one number. A letter or a suffix makes another. */
export const bareNumber = (number: string): string => number.replace(/^0+(?=\d)/, '')
/** Every way it may be stored, up to 20 signs: an index finds each, and none by a pattern. */
const waysOf = (number: string): string[] => {
  const bare = bareNumber(number)
  return [...new Set([number, ...Array.from({ length: Math.max(1, 21 - bare.length) }, (_, zeros) => '0'.repeat(zeros) + bare)])]
}

export const sameDay = (a: unknown, b: unknown): boolean => Math.abs(new Date(a as string).getTime() - new Date(b as string).getTime()) < 86_400_000
export const byAge = (a: any, b: any): number => (String(a._id) < String(b._id) ? -1 : 1)

const HIT_FIELDS = { invoiceNumber: 1, status: 1, reference: 1, contactId: 1, total: 1, issueDate: 1 }

/**
 * Those of `held` that had the paper's number until a person corrected it, by the trail of their edits. ⚠ Only with the
 * paper's total: any other is a paper of its own under a number that was read wrong before. A copy of an org has no trail;
 * there only the number we gave (`BILL-<its number>`) still says it.
 */
async function numberedBefore(held: Record<string, unknown>, ways: string[], total: number | undefined, found: unknown[]): Promise<any[]> {
  if (!Number.isFinite(total)) return []
  const rows: any[] = await Invoice.find({ ...held, total: { $gte: total! - 0.01, $lte: total! + 0.01 }, _id: { $nin: found } }, HIT_FIELDS).lean()
  if (!rows.length) return []
  const had = await AuditLog.distinct('entityId', { orgId: held.orgId, entityType: 'invoice', entityId: { $in: rows.map(h => h._id) }, changes: { $elemMatch: { field: 'reference', oldValue: { $in: ways } } } })
  return rows.filter(h => had.some(id => String(id) === String(h._id)))
}

/**
 * An invoice/bill carrying this legacy document number, if one exists.
 * Matches drafts (by `reference`) and issued documents (by `<configuredPrefix>-<number>`).
 *
 * ⚠ A document of ours goes by its number as it is written. Of one received, `reference` is the sender's number, and its
 * `invoiceNumber` may be of our own series: that one says something only of a document that keeps no number of the sender's,
 * or that has the paper's total (a person may have corrected its number since: `numberedBefore`).
 */
export async function findDuplicateInvoice(
  orgId: string,
  reference: string,
  type: string,
  direction: string,
  /** Of a document received: who sent it. One that says nothing is asked about. */
  paper: Paper & { total?: number; issueDate?: unknown } = {},
  /** `issuing`: the draft that is about to be issued. It and the other drafts are not in its way. */
  own: Own & { issuing?: string } = {},
): Promise<DuplicateHit | null> {
  const ref = clean(reference), received = direction === 'incoming'
  if (!ref) return null

  const ways = received ? waysOf(ref) : [ref]
  const or: any[] = [{ reference: { $in: ways } }]
  const prefix = await resolveDocPrefix(orgId, type, direction, 'issued')
  if (prefix && /^\d+$/.test(ref)) or.push({ invoiceNumber: `${prefix}-${ref}` })

  // Every one of them, however many suppliers use the number: no limit.
  const held: any = { orgId, type, direction, status: { $nin: ['voided', 'cancelled', ...(own.issuing ? ['draft'] : [])] } }
  const alikeIn = (h: any): boolean => Math.abs(Number(h.total) - Number(paper.total)) < 0.01
  const numbered: any[] = await Invoice.find({ ...held, type, $or: or }, HIT_FIELDS).lean()
  // What the file's own row booked is looked at whatever its number and total are now (#1714).
  const row = new Set((received ? own.booked ?? [] : []).map(String).filter(id => /^[0-9a-f]{24}$/i.test(id)))
  if (row.size) numbered.push(...await Invoice.find({ ...held, _id: { $in: [...row], $nin: numbered.map(h => h._id) } }, HIT_FIELDS).lean())
  const before = received ? await numberedBefore(held, ways, paper.total, numbered.map(h => h._id)) : []
  const hits = [...numbered, ...before].filter(h => String(h._id) !== own.issuing && (!received || row.has(String(h._id)) || !clean(h.reference) || ways.includes(clean(h.reference)) || alikeIn(h))).sort(byAge)
  if (!hits.length) return null

  const answer = (hit: any, reason: string): DuplicateHit => ({ id: String(hit._id), number: hit.invoiceNumber, status: hit.status, reason })
  // #1563: the issued one is the document, whatever draft stands beside it.
  const first = (list: any[]) => list.find(h => h.status !== 'draft') ?? list[0]
  let found = hits
  if (received) {
    const whose = await senders(orgId, paper, hits, own)
    const said = hits.map((h) => {
      const alike = alikeIn(h), written = clean(h.reference), its = ways.includes(written)
      const differs = [!written ? 'no supplier number in the system' : !its ? 'the number in the system is another' : written !== ref && 'number as written', paper.issueDate && !sameDay(paper.issueDate, h.issueDate) && 'date', !alike && 'total']
      return { h, ...whose(h, { alike, numberless: !its, differs: differs.filter(d => typeof d === 'string') }) }
    })
    const its = said.find(s => s.own)
    if (its) return answer(its.h, its.asks)
    found = said.filter(s => s.is === 'same').map(s => s.h)
    if (!found.length) {
      const asked = said.filter(s => s.is === 'unsure'), may = asked.filter(s => s.asks.startsWith(PAPER_UNSURE))
      const hit = first((may.length ? may : asked).map(s => s.h))
      return hit ? answer(hit, said.find(s => s.h === hit)!.asks) : null
    }
  }
  const hit = first(found)
  return answer(hit, hit.status === 'draft' ? 'already imported as a draft' : 'already issued')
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

/** A supplier's delivery. Every other note is ours, and so is its number. */
export const isDelivery = (marker: string): boolean => marker.startsWith(`${MOVEMENT_MARKER_PREFIX.goods_receipt}:`)

/** The marker as a note may carry it, for a RegExp: a delivery's with any zeros before its number. */
export function markerWritten(marker: string): string {
  if (!isDelivery(marker)) return escapeRe(marker)
  const at = marker.indexOf(':') + 1
  return `${marker.slice(0, at)}0*${escapeRe(bareNumber(marker.slice(at)))}`
}
/** The whole marker, by what is written: the one of number 100 begins the one of 1001, and 1001-1 is another number. */
const wholeMarker = (written: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${written})(?![\\p{L}\\p{N}_/-])`, 'u')

/**
 * The movements whose notes carry one of these markers whole, but for those cancelled: every one of them, read through the
 * index on the notes. ⚠ Never the first so many of a pattern: number 30 begins hundreds of 3000619… . The pattern is
 * ASCII, so no Cyrillic ever reaches Mongo in it; a letter behind the number is confirmed here.
 */
export async function movementsMarked(orgId: string, written: string[], extra: Record<string, unknown> = {}): Promise<any[]> {
  if (!written.length) return []
  const whole = wholeMarker(written.join('|'))
  return (await StockMovement.find({ orgId, notes: { $regex: `(?:${written.join('|')})(?![0-9A-Za-z_/-])` }, status: { $ne: 'cancelled' }, ...extra }).lean())
    .filter(m => whole.test(String(m.notes ?? ''))).sort(byAge)
}

/**
 * #1818: those of `rows` that the removal of their document took back: they are not in the way of the same paper. ⚠ Only
 * where everything the removal booked for one still stands, and by its note, never by `reversedBy` alone: one that a person
 * took back stays in the way, and an adjustment of a removal can be taken back itself, which brings the goods in again.
 */
export async function undoneByRemoval(orgId: string, rows: any[]): Promise<Set<string>> {
  const taken = rows.filter(m => m.reversedBy)
  if (!taken.length) return new Set()
  const by = (await StockMovement.find({ orgId, _id: { $in: taken.map(m => m.reversedBy) } }, { notes: 1 }).lean()).filter(r => isRemovalReversalNote(r.notes))
  if (!by.length) return new Set()
  // An article in layers goes back by a movement of its own beside the others: the notes of both are the same.
  const booked = await StockMovement.find({ orgId, notes: { $in: by.map(r => r.notes) } }, { notes: 1, status: 1, reversedBy: 1 }).lean()
  const broken = new Set(booked.filter(r => r.status !== 'completed' || r.reversedBy).map(r => r.notes))
  const stands = new Set(by.filter(r => !broken.has(r.notes)).map(r => String(r._id)))
  return new Set(taken.filter(m => stands.has(String(m.reversedBy))).map(m => String(m._id)))
}

async function whoseMovements(orgId: string, movements: MappedMovement[], rows: any[], own?: Own): Promise<Verdict[]> {
  const whose = await senders(orgId, movements[0]!, rows, own), asWritten = wholeMarker(escapeRe(clean(movements[0]!.marker)))
  return rows.map((m) => {
    const day = movements.some(of => sameDay(of.date, m.date)), goods = movements.some(of => sameGoods(of, m)), written = asWritten.test(String(m.notes ?? ''))
    const alike = movements.some(of => sameDay(of.date, m.date) && sameGoods(of, m))
    const differs = [!written && 'number as written', !day && 'date', !goods && 'goods'].filter(d => typeof d === 'string')
    return whose(m, { alike, settles: alike && written, differs })
  })
}

/** A new version's movements, an article made since they were read by its name: the first import of the paper makes it. */
export async function withArticles(orgId: string, movements: MappedMovement[]): Promise<MappedMovement[]> {
  const names = movements.flatMap(m => m.lines).filter(l => !l.productId).map(l => clean(l.productName))
  if (!names.length) return movements
  const made = new Map((await matchProductsExact(orgId, names)).map((hit, i) => [names[i], hit?.productId]))
  return movements.map(m => ({ ...m, lines: m.lines.map(l => (l.productId ? l : { ...l, productId: made.get(clean(l.productName)) ?? l.productId })) }))
}

/**
 * #1713: of the movements found by the markers of a row of Files, those it booked itself (`booked`), and those nobody can tell
 * from them (`untold`): of the same number, booked by something else, and not certainly another supplier's. ⚠ They are never
 * counted in silence: carried out, that takes another delivery's goods out of stock. A note of our own has one number.
 */
export async function ownMovements(orgId: string, movements: MappedMovement[], markers: string[], rows: any[], booked: unknown[]): Promise<{ own: any[]; untold: any[] }> {
  if (!rows.length || !markers.some(isDelivery)) return { own: rows, untold: [] }
  const ids = new Set(booked.map(String)), own = rows.filter(m => ids.has(String(m._id)))
  // A draft moved nothing: whoever it belongs to, no goods are counted for it. Only a row that says nothing of itself asks about one.
  const others = rows.filter(m => !ids.has(String(m._id)) && (m.status !== 'draft' || !ids.size))
  if (!others.length) return { own, untold: [] }
  const whose = movements.length ? await whoseMovements(orgId, movements, others) : []
  const held = await DocFile.distinct('committedIds', { orgId, committedIds: { $in: others.map(m => m._id), $nin: own.map(m => m._id) } })
  const elsewhere = new Set(held.map(String))
  return { own, untold: others.filter((m, i) => !elsewhere.has(String(m._id)) && whose[i]?.is !== 'other' && !whose[i]?.apart) }
}

/**
 * The stock movements whose notes carry the document's marker, another supplier's left out.
 *
 * ⚠ Most deliveries name no supplier on file, neither the paper nor the movement. The same goods of the same day under the
 * same number are the same paper all the same; anything else is asked about: `asks` is the question, of the first of `rows`.
 * The booking of the file's own row comes first, where it is asked about (#1714). `undone`: those a removal took back.
 */
export async function findMovementsOf(orgId: string, movements: MappedMovement[], own?: Own): Promise<{ rows: any[]; undone: any[]; asks?: string }> {
  const marker = clean(movements[0]?.marker)
  if (!marker) return { rows: [], undone: [] }
  const all = await movementsMarked(orgId, [markerWritten(marker)]), gone = await undoneByRemoval(orgId, all)
  const rows = all.filter(m => !gone.has(String(m._id))), undone = all.filter(m => gone.has(String(m._id)))
  if (!rows.length || !isDelivery(marker)) return { rows, undone }
  const whose = await whoseMovements(orgId, await withArticles(orgId, movements), rows, own)
  const of = (is: Verdict['is'], question = '') => rows.filter((_, i) => whose[i]!.is === is && whose[i]!.asks.startsWith(question))
  const same = of('same'), mine = of('unsure', OWN_UNSURE), asked = [...mine, ...of('unsure', PAPER_UNSURE), ...of('unsure', SUPPLIER_UNSURE)]
  return { undone, rows: mine.length ? [...asked, ...same] : [...same, ...asked], ...((mine.length || !same.length) && asked.length ? { asks: whose[rows.indexOf(asked[0])]!.asks } : {}) }
}
