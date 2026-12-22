/**
 * #1530: do the figures the commit would book add up? Quantity times price against each line, the
 * lines against the net, the VAT and the total. Judged here, on the server, from the extraction and
 * its mapping. A misread digit in a scan shows up as one of these, and nowhere else.
 *
 * ⚠ A correct document must never be flagged: staff look at every flag, every day. So each allowance is
 * what rounding alone can produce, never less:
 *   - a printed price is rounded, and the quantity multiplies that error (3000 × 0.0213 prints 64.00);
 *   - VAT is rounded per line by one supplier and once per document by another;
 *   - a discount has no field in the extraction, so a difference the document's own text states as a
 *     discount is explained by it.
 *
 * Pure: no database, no model. The text is optional; without it no discount can be explained.
 */
import type { DocumentExtraction, DraftResult, MappedInvoice, ValidationResult } from './types.js'

/** One figure that does not fit. `expected` is what the other figures give, `stated` what the document says. */
export interface ArithmeticMismatch {
  figure: 'line' | 'net' | 'vat' | 'total'
  expected: number
  stated: number
  /** A line only: its 1-based place among the document's lines, its wording, and what was multiplied. */
  line?: number
  text?: string
  quantity?: number
  unitPrice?: number
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const EPS = 1e-6

/** Half of the last digit a price is printed to. JSON drops trailing zeros, so never finer than two decimals imply. */
function halfDigit(price: number): number {
  const [mantissa, exp] = String(price).split('e-')
  const decimals = (mantissa.split('.')[1]?.length ?? 0) + Number(exp ?? 0)
  return 0.5 * 10 ** -Math.max(2, decimals)
}

const DISCOUNT_WORD = /отстъпк|отст\.|отст\s*%|т\.?\s?о\.?\s*%|попуст|discount|rabat/i

/** Every number on a row, as printed and with thousands separated by a space joined („1 234.50"). */
function rowNumbers(row: string): number[][] {
  const read = (s: string) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((token) => {
    const at = Math.max(token.lastIndexOf('.'), token.lastIndexOf(','))
    return at < 0 ? Number(token) : Number(`${token.slice(0, at).replace(/[.,]/g, '')}.${token.slice(at + 1)}`)
  })
  return [read(row), read(row.replace(/(\d)[ \u00a0](?=\d{3}(?!\d))/g, '$1'))]
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.0005

/** Does the line's own row print a discount, as a percent or an amount, that turns `gross` into `stated`? */
function lineDiscounted(rows: string[], gross: number, stated: number, known: number[], place: number, tolerance: number): boolean {
  return rows.some(row => rowNumbers(row).some((numbers) => {
    if (!numbers.some(n => near(n, Math.abs(stated)))) return false
    // The figures already accounted for are taken out once each: a quantity of 10 is not a 10% discount.
    const left = [...numbers]
    for (const k of new RegExp(`^\\s*${place}\\s`).test(row) ? [...known, place] : known) {
      const at = left.findIndex(n => near(n, Math.abs(k)))
      if (at >= 0) left.splice(at, 1)
    }
    return left.some(x => x > 0 && (
      (x < 100 && Math.abs(Math.abs(gross) * (1 - x / 100) - Math.abs(stated)) <= tolerance)
      || Math.abs(Math.abs(gross) - x - Math.abs(stated)) <= tolerance))
  }))
}

/** The same for the whole document: a row that names a discount and prints its amount or its percent. */
function documentDiscounted(rows: string[], sum: number, net: number, tolerance: number): boolean {
  if (Math.abs(sum) <= Math.abs(net)) return false
  const off = Math.abs(sum) - Math.abs(net)
  return rows.some(row => DISCOUNT_WORD.test(row) && rowNumbers(row).some(numbers => numbers.some(x => x > 0 && (
    Math.abs(x - off) <= tolerance || (x < 100 && Math.abs((Math.abs(sum) * x) / 100 - off) <= tolerance)))))
}

function lineMismatches(ext: DocumentExtraction, unsigned: boolean, rows: string[]): ArithmeticMismatch[] {
  const out: ArithmeticMismatch[] = []
  const statesDiscount = rows.some(r => DISCOUNT_WORD.test(r))
  const lines = (ext.line_items ?? []).filter(l => String(l.description ?? '').trim())
  lines.forEach((l, i) => {
    if (l.quantity == null || l.unit_price == null || l.total == null) return
    const quantity = Number(l.quantity), unitPrice = Number(l.unit_price)
    const gross = unsigned ? Math.abs(quantity * unitPrice) : quantity * unitPrice
    const stated = unsigned ? Math.abs(Number(l.total)) : Number(l.total)
    // The line's own value is rounded to a cent, and so may be the price it was discounted from.
    const tolerance = 0.01 + Math.abs(quantity) * halfDigit(unitPrice) + EPS
    if (Math.abs(gross - stated) <= tolerance) return
    if (statesDiscount && gross * stated > 0
      && lineDiscounted(rows, gross, stated, [quantity, unitPrice, stated], i + 1, tolerance)) return
    out.push({ figure: 'line', line: i + 1, text: String(l.description).trim(), quantity, unitPrice, expected: round2(gross), stated })
  })
  return out
}

/** How far the lines may be from the net they add up to: the allowance the layout parser gives (`footerSlack`). */
function sumTolerance(ext: DocumentExtraction | undefined, count: number, derived: boolean): number {
  let slack = 0.05 + 0.005 * count + EPS
  // A line whose value the document does not print is quantity × a rounded price, and carries that error.
  for (const l of ext?.line_items ?? []) {
    if ((derived || l.total == null) && l.quantity && l.unit_price) slack += Math.abs(l.quantity) * halfDigit(l.unit_price)
  }
  return slack
}

/** An invoice, a bill, a note or a cash sale: from what `persistInvoiceDraft` would store. */
export function judgeInvoice(mapped: MappedInvoice, draft?: DraftResult, text = ''): ArithmeticMismatch[] {
  const ext = draft?.extraction
  const rows = text.split('\n')
  const unsigned = mapped.type === 'credit_note' || mapped.type === 'debit_note'
  const out = ext ? lineMismatches(ext, unsigned, rows) : []
  if (!mapped.lines.length) return out

  const count = mapped.lines.length
  const sum = mapped.lines.reduce((s, l) => s + (l.lineTotal - l.taxAmount), 0)
  const lineVat = mapped.lines.reduce((s, l) => s + l.taxAmount, 0)
  const rates = [...new Set(mapped.lines.map(l => l.taxRate))]
  const highest = Math.max(...rates) / 100
  const netTolerance = sumTolerance(ext, count, draft?.engine === 'deterministic')
  const gap = Math.abs(sum - mapped.subtotal)
  const discounted = gap > netTolerance && documentDiscounted(rows, sum, mapped.subtotal, 0.01 + 0.005 * count + EPS)
  const netHolds = gap <= netTolerance || discounted
  if (!netHolds) out.push({ figure: 'net', expected: round2(sum), stated: mapped.subtotal })

  // The VAT, from the lines when they add up to the net, else from the net itself: one wrong line is
  // one finding, not two. With several rates and a wrong net there is nothing to compare against.
  const vat = netHolds && !discounted ? lineVat
    : rates.length === 1 ? mapped.subtotal * (rates[0] / 100)
      : discounted && sum ? lineVat * (mapped.subtotal / sum) : null
  if (vat !== null) {
    const spread = discounted && rates.length > 1 ? highest * gap : 0
    const tolerance = 0.01 + 0.006 * count + (netHolds && !discounted ? highest * gap : 0) + spread + EPS
    if (Math.abs(vat - mapped.taxTotal) > tolerance) out.push({ figure: 'vat', expected: round2(vat), stated: mapped.taxTotal })
  }

  // Three figures, each rounded to its cent.
  const total = mapped.subtotal + mapped.taxTotal
  if (Math.abs(total - mapped.total) > 0.015 + EPS) out.push({ figure: 'total', expected: round2(total), stated: mapped.total })
  return out
}

/**
 * A stock note: its lines against the value it prints at its foot. Each line's quantity is checked by the
 * mapper, which repairs a wrapped one and says VERIFY for the rest (`map-movement.ts`). A note without
 * prices, or with a value missing on one line, has nothing to compare. The layout parser refuses a note
 * whose lines do not add up, so its drafts are not judged twice.
 */
export function judgeStockNote(draft: DraftResult, text = ''): ArithmeticMismatch[] {
  const ext = draft.extraction
  const lines = (ext.line_items ?? []).filter(l => Number(l.quantity))
  if (draft.engine === 'deterministic' || !ext.net_total || !lines.length || lines.some(l => l.total == null)) return []
  const sum = lines.reduce((s, l) => s + Number(l.total), 0)
  const net = Number(ext.net_total)
  const tolerance = sumTolerance(ext, lines.length, false)
  if (Math.abs(Math.abs(sum) - Math.abs(net)) <= tolerance || documentDiscounted(text.split('\n'), sum, net, tolerance)) return []
  return [{ figure: 'net', expected: round2(sum), stated: net }]
}

/**
 * A document analysed before #1530 holds no verdict. Its totals are in its mapping; its lines are not,
 * because the mapper replaces a printed price that does not give the line's value. The reader's own check
 * quoted them: „3 × 10 = 30.0000 ≠ 50". They are judged again here, by this file's allowance. What the
 * layout parser or a spreadsheet gave (`parsed`) was refused at the time unless it added up.
 */
export function judgeStored(a: { draftSource?: string; mapped?: unknown; validation?: ValidationResult; diagnostics?: { perLine?: Array<{ sourceText: string }> } }, text = ''): ArithmeticMismatch[] {
  const mapped = a.mapped as MappedInvoice | undefined
  if (a.draftSource === 'parsed' || !mapped?.lines || mapped.subtotal == null || mapped.taxTotal == null) return []
  const out: ArithmeticMismatch[] = []
  const rows = text.split('\n')
  const unsigned = mapped.type === 'credit_note' || mapped.type === 'debit_note'
  for (const c of a.validation?.checks ?? []) {
    const line = Number(/^line_(\d+)_arithmetic$/.exec(c.check)?.[1])
    const m = c.status === 'fail' && line ? /^(\S+) × (\S+) = \S+ ≠ (\S+)$/.exec(c.details) : null
    if (!m) continue
    const [quantity, unit_price, total] = m.slice(1).map(Number)
    const description = a.diagnostics?.perLine?.[line - 1]?.sourceText || `#${line}`
    const [hit] = lineMismatches({ supplier: {}, customer: {}, line_items: [{ description, quantity, unit_price, total }] }, unsigned, rows)
    if (hit) out.push({ ...hit, line })
  }
  return [...out, ...judgeInvoice(mapped, undefined, text)]
}
