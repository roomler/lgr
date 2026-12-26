/**
 * #1530: do the figures the commit would book add up? Quantity times price against each line, the
 * lines against the net, the VAT and the total. Judged here, on the server, from the extraction and
 * its mapping. A misread digit in a scan shows up as one of these, and nowhere else.
 *
 * ⚠ A correct document must never be flagged: staff look at every flag, every day. So each allowance is
 * what rounding alone can produce, never less:
 *   - a printed price is rounded, and the quantity multiplies that error (3000 × 0.0213 prints 64.00);
 *   - VAT is rounded per line by one supplier and once per document by another;
 *   - a discount, a price with VAT or per hundred, transport and an advance have no field in the extraction, so a
 *     difference the document's own text states is explained by it (`arithmetic-text.ts`).
 *
 * No database, no model. The text is optional; without it no discount can be explained.
 */
import { advanceExplains, halfDigit, lineExplained, readText, sumExplained, type DocumentText } from './arithmetic-text.js'
import { logger } from '../../logger/logger.js'
import type { DocumentExtraction, DraftResult, MappedInvoice, MappedInvoiceLine, ValidationResult } from './types.js'

/**
 * One figure that does not fit. `expected` is what the other figures give, `stated` what the document says. Two say so
 * without a figure: `unchecked`, the document could not be judged; `withheld`, it does not add up, and the reader's role
 * sees no costs (`withoutStockFigures`).
 */
export interface ArithmeticMismatch {
  figure: 'line' | 'net' | 'vat' | 'total' | 'noVat' | 'guessedDiscount' | 'unchecked' | 'withheld'
  expected?: number
  stated?: number
  /** A line only: its 1-based place among the document's lines, its wording, and what was multiplied. */
  line?: number
  text?: string
  quantity?: number
  unitPrice?: number
  /** `noVat`: the document charges none, and this is the rate its lines were read at. `guessedDiscount`: the percent taken off. */
  rate?: number
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const EPS = 1e-6

/** The document's text, read at the first figure that misses and never again: most documents never need it. */
type Text = () => DocumentText
function textOf(text: string | null | undefined): Text {
  let read: DocumentText | undefined
  return () => (read ??= readText(text ?? ''))
}

/**
 * The analysis of a document, and the review of a whole day, must not fail because one document could not be judged. It
 * is then said not to have been checked: not pre-selected, and still a person's to confirm. A figure that is no number
 * (a model may answer with words) is no judgement either.
 */
function judged(judge: () => ArithmeticMismatch[]): ArithmeticMismatch[] {
  try {
    const found = judge()
    const sure = found.filter(m => Number.isFinite(m.expected) && Number.isFinite(m.stated))
    return sure.length === found.length ? found : [...sure, { figure: 'unchecked' }]
  } catch (e) {
    logger.warn({ err: (e as Error)?.message }, 'a document’s figures could not be checked')
    return [{ figure: 'unchecked' }]
  }
}

function lineMismatches(ext: DocumentExtraction, unsigned: boolean, doc: Text): ArithmeticMismatch[] {
  const out: ArithmeticMismatch[] = []
  const lines = (ext.line_items ?? []).filter(l => String(l.description ?? '').trim())
  let priced = 0, withVat = 0
  lines.forEach((l, i) => {
    if (l.quantity == null || l.unit_price == null || l.total == null) return
    const quantity = Number(l.quantity), unitPrice = Number(l.unit_price), vatRate = Number(l.vat_rate ?? 20)
    const gross = unsigned ? Math.abs(quantity * unitPrice) : quantity * unitPrice
    const stated = unsigned ? Math.abs(Number(l.total)) : Number(l.total)
    // The line's own value is rounded to a cent, and so may be the price it was discounted from.
    const tolerance = 0.01 + Math.abs(quantity) * halfDigit(unitPrice) + EPS
    priced++
    if (Math.abs(gross - stated) <= tolerance) return
    if (vatRate > 0 && Math.abs(gross / (1 + vatRate / 100) - stated) <= tolerance) withVat++
    const description = String(l.description).trim()
    if (gross * stated > 0 && lineExplained(doc(), { description, quantity, unitPrice, stated, vatRate }, tolerance)) return
    out.push({ figure: 'line', line: i + 1, text: description, quantity, unitPrice, expected: round2(gross), stated })
  })
  // Every line off by exactly its VAT: the prices are with VAT and the values without. No misread digit does that thrice.
  return withVat >= 3 && withVat === priced ? [] : out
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
export function judgeInvoice(mapped: MappedInvoice, draft?: DraftResult, text?: string | null): ArithmeticMismatch[] {
  return judged(() => invoiceMismatches(mapped, draft, textOf(text)))
}

function invoiceMismatches(mapped: MappedInvoice, draft: DraftResult | undefined, doc: Text, netOf = (l: MappedInvoiceLine) => l.lineTotal - l.taxAmount): ArithmeticMismatch[] {
  const ext = draft?.extraction
  const unsigned = mapped.type === 'credit_note' || mapped.type === 'debit_note'
  const out = ext ? lineMismatches(ext, unsigned, doc) : []
  if (!mapped.lines.length) return out
  // #1535: the mapper took a discount off the lines that the document does not state. They add up only because of it.
  const guess = (mapped as { guessedDiscount?: { percent: number; amount: number } }).guessedDiscount
  if (guess) out.push({ figure: 'guessedDiscount', expected: round2(mapped.subtotal + guess.amount), stated: mapped.subtotal, rate: guess.percent })

  const count = mapped.lines.length
  const sum = mapped.lines.reduce((s, l) => s + netOf(l), 0)
  const lineVat = mapped.lines.reduce((s, l) => s + l.taxAmount, 0)
  const rates = [...new Set(mapped.lines.map(l => l.taxRate))]
  const highest = Math.max(...rates) / 100
  const netTolerance = sumTolerance(ext, count, draft?.engine === 'deterministic')
  const gap = Math.abs(sum - mapped.subtotal)
  const discounted = gap > netTolerance && sumExplained(doc(), sum, mapped.subtotal, 0.01 + 0.005 * count + EPS)
  const netHolds = gap <= netTolerance || discounted
  if (!netHolds) out.push({ figure: 'net', expected: round2(sum), stated: mapped.subtotal })

  // A supplier not registered for VAT: the document charges none (its total is its net), and the lines were read at a
  // rate it does not state. The figures are right; what the commit would book is not, so it is said in its own words.
  // A VAT the document does print is a VAT it charges, whatever its total says.
  const readVat = mapped.taxTotal === 0 ? lineVat : ext && ext.vat_total == null ? mapped.taxTotal : 0
  if (readVat > 0.01 && highest > 0 && mapped.subtotal > 0 && Math.abs(mapped.total - mapped.subtotal) <= 0.015 + EPS) {
    return [...out, { figure: 'noVat', expected: round2(readVat), stated: 0, rate: Math.max(...rates) }]
  }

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
  if (Math.abs(total - mapped.total) > 0.015 + EPS && !advanceExplains(doc(), total - mapped.total, 0.015 + EPS)) out.push({ figure: 'total', expected: round2(total), stated: mapped.total })
  return out
}

/**
 * A stock note: its lines against the value it prints at its foot. Each line's quantity is checked by the
 * mapper, which repairs a wrapped one and says VERIFY for the rest (`map-movement.ts`). A note without
 * prices, or with a value missing on one line, has nothing to compare. The layout parser refuses a note
 * whose lines do not add up, so its drafts are not judged twice.
 */
export function judgeStockNote(draft: DraftResult, text?: string | null): ArithmeticMismatch[] {
  return judged(() => stockNoteMismatches(draft, textOf(text)))
}

function stockNoteMismatches(draft: DraftResult, doc: Text): ArithmeticMismatch[] {
  const ext = draft.extraction
  const lines = (ext.line_items ?? []).filter(l => Number(l.quantity))
  if (draft.engine === 'deterministic' || !ext.net_total || !lines.length || lines.some(l => l.total == null)) return []
  const sum = lines.reduce((s, l) => s + Number(l.total), 0)
  const net = Number(ext.net_total)
  const tolerance = sumTolerance(ext, lines.length, false)
  if (Math.abs(Math.abs(sum) - Math.abs(net)) <= tolerance || sumExplained(doc(), sum, net, tolerance)) return []
  return [{ figure: 'net', expected: round2(sum), stated: net }]
}

/**
 * Were the lines compared with a total the document prints? A misread line can still multiply (7.00 × 10.00 read as
 * 1.00 × 10.00 = 10.00), and only that total contradicts it. Without one, or with a line that prints no value, a scan
 * is a person's to compare (`noTotal`, `doc-pipeline.service.ts`).
 */
export function comparedWithTotal(draft: DraftResult, stock = false): boolean {
  const ext = draft?.extraction
  const lines = (ext?.line_items ?? []).filter(l => l && (Number(l.quantity) || l.total != null))
  // A stock note is judged by its net and its printed values alone (`judgeStockNote`).
  const total = Number(ext?.net_total) || (stock ? 0 : Number(ext?.gross_total))
  return !!total && lines.length > 0 && lines.every(l => l.total != null || (!stock && l.unit_price != null))
}

/** The same of an analysis made before it was kept: the reader's own check says whether it had a net to compare. */
export function storedComparedWithTotal(a: { validation?: ValidationResult }): boolean {
  const checks = (Array.isArray(a.validation?.checks) ? a.validation.checks : []).filter(Boolean)
  return checks.some(c => c.check === 'lines_sum_net' && c.status !== 'skip') && !checks.some(c => c.check === 'unchecked_quantities')
}

/**
 * A document analysed before #1530 holds no verdict. Its totals are in its mapping; its lines are not,
 * because the mapper replaces a printed price that does not give the line's value. The reader's own check
 * quoted them: „3 × 10 = 30.0000 ≠ 50". They are judged again here, by this file's allowance. What the
 * layout parser or a spreadsheet gave (`parsed`) was refused at the time unless it added up.
 */
export function judgeStored(a: StoredAnalysis, text?: string | null): ArithmeticMismatch[] {
  return judged(() => storedMismatches(a, textOf(text)))
}

interface StoredAnalysis { draftSource?: string; mapped?: unknown; validation?: ValidationResult; diagnostics?: { perLine?: Array<{ sourceText: string }> } }

function storedMismatches(a: StoredAnalysis, doc: Text): ArithmeticMismatch[] {
  const mapped = a.mapped as MappedInvoice | undefined
  if (a.draftSource === 'parsed' || !mapped?.lines || mapped.subtotal == null || mapped.taxTotal == null) return []
  const out: ArithmeticMismatch[] = []
  const unsigned = mapped.type === 'credit_note' || mapped.type === 'debit_note'
  for (const c of a.validation?.checks ?? []) {
    const line = Number(/^line_(\d+)_arithmetic$/.exec(c.check)?.[1])
    const m = c.status === 'fail' && line ? /^(\S+) × (\S+) = \S+ ≠ (\S+)$/.exec(c.details) : null
    if (!m) continue
    const [quantity, unit_price, total] = m.slice(1).map(Number)
    const description = a.diagnostics?.perLine?.[line - 1]?.sourceText || `#${line}`
    const [hit] = lineMismatches({ supplier: {}, customer: {}, line_items: [{ description, quantity, unit_price, total }] }, unsigned, doc)
    if (hit) out.push({ ...hit, line })
  }
  // Until #918 a stored `lineTotal` was the NET. Which one a mapping holds, its own VAT says, line by line; where the
  // lines do not agree on one, their sum cannot be compared with anything.
  const taxed = mapped.lines.filter(l => l.taxRate > 0 && l.taxAmount)
  const vatOf = (base: number, l: MappedInvoiceLine) => Math.abs((base * l.taxRate) / 100 - l.taxAmount) <= 0.0051
  const grossForm = taxed.every(l => vatOf(l.lineTotal - l.taxAmount, l))
  if (!grossForm && !taxed.every(l => vatOf(l.lineTotal, l))) return out
  return [...out, ...invoiceMismatches(mapped, undefined, doc, grossForm ? undefined : l => l.lineTotal)]
}
