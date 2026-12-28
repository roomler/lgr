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
import { Contact, StockMovement, Warehouse } from 'db/models'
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
/** A mark of an import, of any kind, in a note: whatever carries one was not entered by hand. */
const MARKED = new RegExp(`(?:^|[^\\p{L}\\p{N}_])(?:${['doc', 'reconcile', 'docdelete', ...Object.values(MOVEMENT_MARKER_PREFIX)].join('|')}):`, 'u')
const DELIVERY = `${MOVEMENT_MARKER_PREFIX.goods_receipt}:`
const STANDS = { type: 'receipt', status: { $ne: 'cancelled' }, reversedBy: null, reversalOf: null }

/** A delivery's goods and what they cost, to the cent: what an import would have booked is there already. */
export function sameBooking(movements: MappedMovement[], stored: any): boolean {
  const worth = (lines: any[]) => lines.reduce((s, l) => s + Number(l.quantity) * (Number(l.statedCost ?? l.unitCost) || 0), 0)
  return movements.length === 1 && sameGoods(movements[0]!, stored) && Math.abs(worth(movements[0]!.lines) - worth(stored.lines ?? [])) < 0.01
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
  return shownDeliveries(orgId, may.map(x => x.m))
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
