/**
 * #1763: a delivery that somebody entered in Movements, and its paper in Files. The import knew a delivery only by the mark
 * it leaves in a note itself, so the two were booked beside each other, and the goods came in twice.
 *
 * Whichever comes second is asked about before it is booked: the paper by the import (`enteredByHand`, `standing.ts`), the
 * receipt as it is confirmed (`bookedFromPaper`). ⚠ Neither is ever taken for the other in silence, and a number that only
 * looks alike asks nothing (`written-number.ts`): nor does another supplier's, one of another time of the year, one
 * cancelled or taken back, or one a person said is another delivery (`another`).
 */
import { MOVEMENT_MARKER_PREFIX, noteSaysNoDelivery } from 'config/movement-notes'
import { Contact, DocFile, Invoice, StockMovement, Warehouse } from 'db/models'
import { byAge, isDelivery, sameDay, sameGoods, senders, withArticles, type Own, type Paper } from './dedupe.js'
import { clean } from './detect.js'
import type { HandDelivery, MappedMovement } from './types.js'
import { writesNumber } from './written-number.js'

/** A supplier may begin its numbers anew every year. */
const DAYS = 90
const around = (date: unknown): Record<string, unknown> => {
  const at = new Date(date as string).getTime()
  return Number.isFinite(at) ? { date: { $gte: new Date(at - DAYS * 86_400_000), $lte: new Date(at + DAYS * 86_400_000) } } : {}
}
const MARKS = `(?:${['doc', 'reconcile', 'docdelete', ...Object.values(MOVEMENT_MARKER_PREFIX)].join('|')}):`
/** A mark of an import, of any kind, in a note: whatever carries one was not entered by hand. */
export const MARKED = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${MARKS}`, 'u')
/**
 * #1828: most of those, for the query to leave out: a mark at the start of the note or behind a plain sign, as every import writes it.
 * ⚠ ASCII alone, so that the database reads it as the code does: what is a letter is the code's to say (`MARKED`), of the few that are left.
 */
export const NOT_MARKED_PLAINLY = { $not: { $regex: `(?:^|[\\x00-/:-@\\[-^\`{-\\x7f])${MARKS}` } }
const DELIVERY = `${MOVEMENT_MARKER_PREFIX.goods_receipt}:`
const STANDS = { type: 'receipt', status: { $ne: 'cancelled' }, reversedBy: null, reversalOf: null }

const DAY_MS = 86_400_000
/** The way a movement's goods go, by the stock they moved: a transfer from an external warehouse brings them in. */
const comesIn = (m: any): boolean => m.type === 'receipt' || (!!m.toWarehouseId && !m.fromWarehouseId)
/** How much of each of these articles a movement brought (`into`) or took. ⚠ A line of a correction or a count is signed: it is the difference, never the count itself. */
function moves(m: any, articles: Map<string, number>, into: boolean): Map<string, number> {
  const sums = new Map<string, number>()
  for (const l of m.lines ?? []) {
    const id = String(l.productId ?? '')
    if (articles.has(id)) sums.set(id, (sums.get(id) ?? 0) + (comesIn(m) === into ? 1 : -1) * Number(l.quantity))
  }
  return sums
}
const NEAR = 1e-6
/** Those of `rows` that make up `need` together, to the piece: a delivery may be entered in parts. ⚠ Too many ways to try: all of them, and a person looks. */
function together(need: Map<string, number>, rows: Array<{ m: any; goods: Map<string, number> }>, tries = { left: 5000 }): any[] | null {
  const open = [...need].find(([, q]) => q > NEAR)
  if (!open) return []
  if (tries.left-- <= 0) return rows.map(r => r.m)
  const [id, quantity] = open
  let rest = rows.filter(r => [...r.goods].every(([a, q]) => q <= need.get(a)! + NEAR))
  for (const r of rest.filter(x => (x.goods.get(id) ?? 0) > NEAR)) {
    if (rest.reduce((s, x) => s + Math.max(0, x.goods.get(id) ?? 0), 0) < quantity - NEAR) return null
    rest = rest.filter(x => x !== r)
    const more = together(new Map([...need].map(([a, q]) => [a, q - (r.goods.get(a) ?? 0)])), rest, tries)
    if (more) return [r.m, ...more]
  }
  return null
}

/**
 * #1818: other movements that brought (or took) this document's goods, whose own booking was taken back (`back`): by hand, by a bill, by a
 * correction or a count, whole or in parts. Somebody may have entered the paper without its number. ⚠ Not only since then: the goods that
 * a document doubled are the reason why somebody removes it, so the look begins a week before the paper, or before its first booking.
 * Those of another document of Files, or of the shop's other imports, say by their mark whose they are.
 */
export async function goodsByOther(orgId: string, movements: MappedMovement[], back: any[], own: Own = {}): Promise<any[]> {
  if (!back.length) return []
  const first = (dates: unknown[]) => Math.min(...dates.map(d => new Date(d as string).getTime()).filter(Number.isFinite))
  const booked = first(back.map(m => m.createdAt)), gone = first(back.map(m => m.reversedAt ?? m.createdAt))
  // The paper may be scanned long after its goods came. A date that was misread looks no further than a supplier's number does.
  const since = new Date(Math.max(Math.min(booked, first(movements.map(m => m.date))) - 7 * DAY_MS, booked - DAYS * DAY_MS))
  // As the paper says them now, and as it said them when it was booked: a corrected one is the same delivery. ⚠ Not as another supplier's of its number did.
  const whose = isDelivery(clean(movements[0]?.marker)) ? await senders(orgId, movements[0]!, back) : null
  const before = back.filter(m => whose?.(m, { alike: false, differs: [] }).is !== 'other')
  for (const of of [...await withArticles(orgId, movements), ...before]) {
    const into = comesIn(of), need = new Map<string, number>(byArticle(of.lines.filter((l: any) => l.productId)).lines.map(l => [l.productId, l.quantity]))
    if (!need.size) continue
    const type = { $in: ['adjustment', 'transfer', into ? 'receipt' : 'dispatch'] }
    const found: any[] = (await StockMovement.find({ orgId, type, status: { $ne: 'cancelled' }, reversedBy: null, reversalOf: null, createdAt: { $gte: since }, notes: NOT_MARKED_PLAINLY, 'lines.productId': { $in: [...need.keys()] }, _id: { $nin: own.another ?? [] } }).sort({ _id: 1 }).lean())
      .filter((m: any) => !MARKED.test(String(m.notes ?? '')))
    // What a voided document moved was moved back. Nor is a sale this paper: what it took, or what of it came back.
    const invoices = new Map((await Invoice.find({ orgId, _id: { $in: found.map(m => m.invoiceId).filter(Boolean) } }, { status: 1, direction: 1 }).lean()).map((i: any) => [String(i._id), i]))
    const rows = found.filter((m) => {
      const invoice = invoices.get(String(m.invoiceId))
      return !invoice || (!['voided', 'cancelled'].includes(invoice.status) && (into ? invoice.direction === 'incoming' : m.type !== 'dispatch'))
    }).map(m => ({ m, goods: moves(m, need, into) })).filter(r => [...r.goods.values()].some(q => q > NEAR))
    // The stock was put right, or counted, while the paper's goods were out of it: whatever was found of them, it holds them now.
    const right = rows.find(r => r.m.type === 'adjustment' && new Date(r.m.createdAt).getTime() >= gone)
    if (right) return [right.m]
    const whole = rows.find(r => together(need, [r])), parts = whole ? [whole.m] : together(need, rows)
    if (parts) return parts
    // As it came, and not as the paper says: a delivery that was short is entered by hand, and that is why its document is removed.
    // One that shares fewer than half of the articles is another delivery. Those that brought most of them are named first.
    const covered = [...need.keys()].filter(a => rows.some(r => (r.goods.get(a) ?? 0) > NEAR))
    if (covered.length * 2 >= need.size) return [...rows].sort((a, b) => b.goods.size - a.goods.size).map(r => r.m)
  }
  return []
}

/** One line of each article: a delivery that came in parts has the paper's one line of it in two (#1770). */
function byArticle(lines: any[]): { lines: any[] } {
  const sums = new Map<string, number>()
  for (const l of lines) sums.set(String(l.productId ?? ''), (sums.get(String(l.productId ?? '')) ?? 0) + Number(l.quantity))
  return { lines: [...sums].map(([productId, quantity]) => ({ productId, quantity })) }
}

/** The goods of a delivery and what they cost, to the cent: what an import would have booked is there already, in one receipt or in its parts together. */
export function sameBooking(movements: MappedMovement[], ...stored: any[]): boolean {
  const worth = (lines: any[]) => lines.reduce((s, l) => s + Number(l.quantity) * (Number(l.statedCost ?? l.unitCost) || 0), 0)
  if (movements.length !== 1) return false
  const paper = movements[0]!, all = stored.flatMap(m => m.lines ?? [])
  const goods = stored.length === 1 ? sameGoods(paper, stored[0]) : sameGoods(byArticle(paper.lines), byArticle(all))
  return goods && Math.abs(worth(paper.lines) - worth(all)) < 0.01
}

/** How alike the two are, beside the number and the supplier. */
interface Alike { day: boolean; goods: boolean }
/** Those of `rows` that may be the paper's own delivery, and what differs. */
async function mayBe(orgId: string, paper: Paper, rows: any[], short: (m: any) => boolean, alike: (m: any) => Alike, differs: (m: any) => string[]): Promise<Array<{ m: any; differs: string[] }>> {
  if (!rows.length) return []
  const whose = await senders(orgId, paper, rows)
  return rows.flatMap((m) => {
    const { day, goods } = alike(m), same = day && goods, v = whose(m, { alike: same, differs: differs(m) })
    // Another supplier's, as #1700 judges it: two who are known. ⚠ A name that is not on file says nobody: it is asked.
    if (!same && (v.is === 'other' || v.apart)) return []
    // A number of up to three digits is anybody's: it needs the day or the goods beside it.
    return short(m) && !day && !goods ? [] : [{ m, differs: v.differs }]
  })
}
const isShort = (number: string): boolean => number.replace(/\D/g, '').replace(/^0+/, '').length < 4

export interface Entered { rows: any[]; differs: string[] }
/** The deliveries entered by hand that may be this paper's; `differs`: of the first. */
export async function enteredByHand(orgId: string, movements: MappedMovement[], own: Own = {}): Promise<Entered> {
  const paper = movements[0], marker = clean(paper?.marker), none = { rows: [], differs: [] }
  // What the paper's own row booked is its delivery: a corrected scan is compared with that.
  if (!paper || !isDelivery(marker) || own.booked?.length) return none
  const number = marker.slice(marker.indexOf(':') + 1)
  // ⚠ Digits alone go to Mongo: a Cyrillic letter in a pattern finds nothing there.
  const digits = number.match(/\d+/g)?.sort((a, b) => b.length - a.length)[0]?.replace(/^0+(?=\d)/, '')
  if (!digits) return none
  const found: any[] = await StockMovement.find({ orgId, ...STANDS, ...around(paper.date), _id: { $nin: own.another ?? [] }, $or: [{ reference: { $regex: digits } }, { notes: { $regex: digits } }] }).lean()
  const rows = found.filter(m => !m.productionOrderId && !MARKED.test(String(m.notes ?? '')) && !noteSaysNoDelivery(m.notes)
    && (writesNumber(m.reference, number, 'reference') || writesNumber(m.notes, number, 'note'))).sort(byAge)
  if (!rows.length) return none
  const whole = await withArticles(orgId, movements)
  const day = (m: any) => sameDay(paper.date, m.date), goods = (m: any) => whole.some(of => sameGoods(of, m))
  const may = await mayBe(orgId, paper, rows, () => isShort(number), m => ({ day: day(m), goods: goods(m) }), m => [
    !day(m) && 'date', !goods(m) && 'goods', goods(m) && !sameBooking(whole, m) && 'prices',
    paper.namesWarehouse && String(paper.toWarehouseId) !== String(m.toWarehouseId ?? m.externalToWarehouseId) && 'warehouse', m.status === 'draft' && 'not confirmed',
  ].filter(d => typeof d === 'string'))
  return { rows: may.map(x => x.m), differs: may[0]?.differs ?? [] }
}

/** The deliveries booked from a paper whose number is written in this receipt: its goods may be in stock already. */
export async function bookedFromPaper(orgId: string, receipt: any): Promise<HandDelivery[]> {
  const written = [receipt.reference, receipt.notes].some(t => /\d/.test(String(t ?? '')))
  if (receipt.type !== 'receipt' || receipt.invoiceId || !written || MARKED.test(String(receipt.notes ?? ''))) return []
  const numberOf = (m: any): string => /stokrazp:([^\s()]+)/.exec(String(m.notes))?.[1] ?? ''
  const found: any[] = await StockMovement.find({ orgId, ...STANDS, status: 'completed', ...around(receipt.date), _id: { $ne: receipt.id ?? receipt._id }, notes: { $regex: DELIVERY } }).lean()
  const rows = found.filter(m => writesNumber(receipt.reference, numberOf(m), 'reference') || writesNumber(receipt.notes, numberOf(m), 'note')).sort(byAge)
  const may = await mayBe(orgId, { contactId: receipt.contactId ? String(receipt.contactId) : undefined }, rows, m => isShort(numberOf(m)), m => ({ day: sameDay(receipt.date, m.date), goods: sameGoods(receipt, m) }), () => [])
  return shownDeliveries(orgId, [...may.map(x => x.m), ...await broughtSince(orgId, may.map(x => x.m))])
}

/** #1770: what the papers of these deliveries brought beside them, by a difference that was booked: its goods are in stock too. */
async function broughtSince(orgId: string, movements: any[]): Promise<any[]> {
  if (!movements.length) return []
  const ids = movements.map(m => m._id), booked = await DocFile.distinct('committedIds', { orgId, committedIds: { $in: ids } })
  return StockMovement.find({ orgId, ...STANDS, status: 'completed', _id: { $in: booked, $nin: ids } }).sort({ _id: 1 }).lean()
}

export async function shownDeliveries(orgId: string, movements: any[]): Promise<HandDelivery[]> {
  if (!movements.length) return []
  const [contacts, stores]: [any[], any[]] = await Promise.all([
    Contact.find({ orgId, _id: { $in: movements.map(m => m.contactId).filter(Boolean) } }).select('companyName firstName lastName').lean(),
    Warehouse.find({ orgId }).select('name').lean(),
  ])
  const names = new Map(contacts.map(c => [String(c._id), c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')]))
  const storeNames = new Map(stores.map(w => [String(w._id), w.name]))
  return movements.map(m => ({
    id: String(m._id), number: m.movementNumber, date: new Date(m.date).toISOString(), supplier: names.get(String(m.contactId)) || null,
    warehouse: storeNames.get(String(m.toWarehouseId ?? m.externalToWarehouseId)) || null,
    quantity: +(m.lines ?? []).reduce((s: number, l: any) => s + Number(l.quantity), 0).toFixed(6), articles: new Set((m.lines ?? []).map((l: any) => String(l.productId))).size,
    ...(m.status === 'draft' ? { draft: true as const } : {}),
  }))
}
