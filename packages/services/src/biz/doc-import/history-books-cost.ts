/**
 * #1321: the cost of a sale of the PAST, from the accountant's books.
 *
 * A history import (`options.history`) gives each line PlusMinus's `averagePrice` as its `unitCost`. The store's
 * PlusMinus values its goods its own way, and that value is not the cost the books carry: against the books' cost of
 * goods it ran 0.65 to 4 times over, invoice by invoice, and every month of the first store's history read as a loss
 * where the books read a margin of 40 to 52 % (2026-12-16). The books are the cost the owner reports, and they are in
 * LGR already (`sourceModule: 'plusminus'`).
 *
 * So a history document's cost is the books':
 *   - a sales document the books post on its own (`-ФЕ <number>`, the number the document keeps) costs what that entry
 *     takes out of goods (account 304, the org's own lines);
 *   - any other one (a till day, which the books post as a month's `КП`; an invoice the books do not hold) costs its net
 *     at the month's ratio of the books: their cost of goods over their sales, both of the sales entries of that month
 *     (the books post a sale's cost as Dr 702 / Cr 304, so 702 holds the sales less their cost).
 * Within a document the cost is spread over its lines as PlusMinus weighed them (quantity × the cost it gave), so a
 * line's share is the store's and the document's total the books'. A line PlusMinus gave no cost takes the document's
 * average. Run again, it writes the same: the weights are only ever scaled.
 */
import { mongoose } from 'db/connection'
import { Account, BOOKS_IMPORT, Invoice, JournalEntry, POSTED_BOOKS } from 'db/models'
import { orgLocalParts } from '../digest/digest-time.js'

const SALE_REF = /^-(ФЕ|КИ|ДИ|ФИ) (\d+)$/
const TILL_REF = /^КП /

export interface HistoryCostLine { quantity: number; unitCost?: number | null; net: number }

/** The unit cost of each line for a document that costs `total`: PlusMinus's weights, the books' total. */
export function spreadCost(lines: HistoryCostLine[], total: number): Array<number | undefined> {
  const costed = lines.filter(l => l.quantity > 0 && (l.unitCost ?? 0) > 0)
  const weighed = costed.reduce((s, l) => s + l.quantity * (l.unitCost as number), 0)
  const netOfCosted = costed.reduce((s, l) => s + l.net, 0)
  const perNet = weighed > 0 && netOfCosted > 0 ? weighed / netOfCosted : 1
  const weights = lines.map(l => (l.quantity > 0 ? ((l.unitCost ?? 0) > 0 ? l.quantity * (l.unitCost as number) : Math.max(l.net, 0) * perNet) : 0))
  const sum = weights.reduce((s, w) => s + w, 0)
  if (!(sum > 0) || !(total >= 0)) return lines.map(() => undefined)
  return lines.map((l, i) => (l.quantity > 0 ? Math.round((total * weights[i] / sum / l.quantity) * 1e6) / 1e6 : undefined))
}

export interface HistoryCostMonth { docs: number; byOwnEntry: number; byMonthRatio: number; net: number; costBefore: number; costAfter: number; booksRatio: number | null }
export interface HistoryCostResult { months: Record<string, HistoryCostMonth>; changedDocs: number; changedLines: number; noCost: string[] }

interface EntryLine { accountId?: unknown; branchOrgId?: unknown; baseCredit?: number; baseDebit?: number }
interface EntryRow { date: Date; reference?: string; lines?: EntryLine[] }
interface DocLine { quantity?: number; unitCost?: number | null; lineTotal?: number; taxAmount?: number }
interface DocRow { _id: unknown; invoiceNumber?: string; type: string; issueDate: Date; subtotal?: number; lines?: DocLine[] }

/** Equal to the last digits a cost is rounded to (6 decimals), relative for a large one. */
const sameCost = (a: number, b: number | null | undefined): boolean => b != null && Math.abs(a - b) <= 2e-6 * Math.max(1, Math.abs(b))

const docNet = (d: DocRow): number => Number(d.subtotal ?? 0)
const lineNet = (l: DocLine): number => Number(l.lineTotal ?? 0) - Number(l.taxAmount ?? 0)

/**
 * Cost the org's sales documents dated before `before` (its first day in LGR) from its books. `execute: false` only
 * reports. The caller checks the org's home first (a script: `assertScriptHome`).
 */
export async function costHistoryFromBooks(orgId: string, before: Date, opts: { execute: boolean; timeZone?: string }): Promise<HistoryCostResult> {
  const oid = new mongoose.Types.ObjectId(orgId)
  const tz = opts.timeZone ?? 'Europe/Sofia'
  const monthOf = (at: Date) => orgLocalParts(at, tz).date.slice(0, 7)
  const accounts = await Account.find({ orgId: oid, code: { $in: ['304', '702'] } }).select({ code: 1 }).lean()
  const a304 = String(accounts.find((a) => a.code === '304')?._id ?? '')
  const a702 = String(accounts.find((a) => a.code === '702')?._id ?? '')
  if (!a304 || !a702) throw new Error('The org has no account 304 or 702: its books are not in LGR, and the history has nothing to be costed from.')

  const yearStart = new Date(Date.UTC(before.getUTCFullYear(), 0, 1) - 2 * 864e5)
  const entries = await JournalEntry.find({ orgId: oid, ...POSTED_BOOKS, sourceModule: BOOKS_IMPORT, date: { $gte: yearStart, $lt: new Date(before.getTime() + 62 * 864e5) } })
    .select({ date: 1, reference: 1, lines: 1 }).lean<EntryRow[]>()
  const own = (l: EntryLine) => !l.branchOrgId || String(l.branchOrgId) === orgId
  const byNumber = new Map<string, number>()
  const month: Record<string, { cost: number; margin: number }> = {}
  for (const e of entries) {
    const ref = String(e.reference ?? '').trim()
    const sale = SALE_REF.exec(ref)
    if (!sale && !TILL_REF.test(ref)) continue
    let out = 0, gp = 0
    for (const l of e.lines ?? []) {
      if (!own(l)) continue
      if (String(l.accountId) === a304) out += Number(l.baseCredit ?? 0) - Number(l.baseDebit ?? 0)
      if (String(l.accountId) === a702) gp += Number(l.baseCredit ?? 0) - Number(l.baseDebit ?? 0)
    }
    if (sale) byNumber.set(sale[2], (byNumber.get(sale[2]) ?? 0) + out)
    const m = (month[new Date(e.date).toISOString().slice(0, 7)] ??= { cost: 0, margin: 0 })
    m.cost += out; m.margin += gp
  }
  const ratioOf = (m: string): number | null => {
    const x = month[m]
    return x && x.cost + x.margin > 0 && x.cost >= 0 ? x.cost / (x.cost + x.margin) : null
  }
  const all = Object.values(month).reduce((s, x) => ({ cost: s.cost + x.cost, margin: s.margin + x.margin }), { cost: 0, margin: 0 })
  const yearRatio = all.cost + all.margin > 0 ? all.cost / (all.cost + all.margin) : null

  const docs = await Invoice.find({ orgId: oid, direction: 'outgoing', type: { $in: ['invoice', 'credit_note', 'debit_note', 'cash_sale'] }, status: { $ne: 'voided' }, issueDate: { $lt: before } })
    .select({ invoiceNumber: 1, type: 1, issueDate: 1, subtotal: 1, 'lines.quantity': 1, 'lines.unitCost': 1, 'lines.lineTotal': 1, 'lines.taxAmount': 1 }).lean<DocRow[]>()
  const result: HistoryCostResult = { months: {}, changedDocs: 0, changedLines: 0, noCost: [] }
  const ops: Array<{ updateOne: { filter: Record<string, unknown>; update: { $set: Record<string, number> } } }> = []
  for (const d of docs) {
    const m = monthOf(new Date(d.issueDate))
    const row = (result.months[m] ??= { docs: 0, byOwnEntry: 0, byMonthRatio: 0, net: 0, costBefore: 0, costAfter: 0, booksRatio: ratioOf(m) })
    const lines: HistoryCostLine[] = (d.lines ?? []).map((l) => ({ quantity: Number(l.quantity ?? 0), unitCost: l.unitCost, net: lineNet(l) }))
    const number = /(\d+)$/.exec(String(d.invoiceNumber ?? ''))?.[1]
    const posted = d.type !== 'cash_sale' && number ? byNumber.get(number) : undefined
    const fromEntry = posted !== undefined && (d.type === 'invoice' ? posted >= 0 : true)
    const ratio = row.booksRatio ?? yearRatio
    const total = fromEntry ? Math.abs(posted as number) : ratio !== null ? Math.abs(docNet(d)) * ratio : null
    row.docs++
    row.net += (d.type === 'credit_note' ? -1 : 1) * docNet(d)
    row.costBefore += (d.type === 'credit_note' ? -1 : 1) * lines.reduce((s, l) => s + (l.quantity > 0 ? l.quantity * (l.unitCost ?? 0) : 0), 0)
    if (total === null) { result.noCost.push(String(d.invoiceNumber)); continue }
    if (fromEntry) row.byOwnEntry++; else row.byMonthRatio++
    const unit = spreadCost(lines, total)
    row.costAfter += (d.type === 'credit_note' ? -1 : 1) * lines.reduce((s, l, i) => s + (unit[i] !== undefined ? l.quantity * (unit[i] as number) : 0), 0)
    const set: Record<string, number> = {}
    // A cost already written is spread again from its own rounded figures, and the rounding moves it: by the last digit
    // (`sameCost`), and on a line of thousands of pieces at a few ten-thousandths the others by more. So a document whose
    // every line has a cost and whose lines add up to the books' total, within that rounding, is costed already: a second
    // run writes nothing (on the first store it would have rewritten 4 513 lines, then 293, 2026-12-17).
    const pieces = lines.reduce((s, l) => s + (l.quantity > 0 ? l.quantity : 0), 0)
    const written = lines.reduce((s, l) => s + (l.quantity > 0 ? l.quantity * (l.unitCost ?? 0) : 0), 0)
    if (lines.every(l => !(l.quantity > 0) || l.unitCost != null) && Math.abs(written - total) <= 1e-6 * pieces + 1e-9) continue
    // A document that is rewritten is rewritten whole (#1345). Lines kept because they differ only by the last digit leave
    // its sum off the books' total by that digit times their pieces, beyond the check above on a few lines of hundreds of
    // pieces at a few hundredths: every run then found it uncosted and rewrote the one other line again.
    if (unit.some((u, i) => u !== undefined && !sameCost(u, lines[i].unitCost))) {
      unit.forEach((u, i) => { if (u !== undefined && u !== lines[i].unitCost) set[`lines.${i}.unitCost`] = u })
    }
    if (Object.keys(set).length) {
      result.changedDocs++
      result.changedLines += Object.keys(set).length
      ops.push({ updateOne: { filter: { _id: d._id, orgId: oid }, update: { $set: set } } })
    }
  }
  if (opts.execute) for (let i = 0; i < ops.length; i += 500) await Invoice.bulkWrite(ops.slice(i, i + 500), { ordered: false })
  return result
}
