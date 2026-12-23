/**
 * #1530, FR-27.11.D: what a role without `products.costs` is sent of a stock document's review. The prices and the value
 * such a document prints are costs, and the sentences about them quote both. The role still learns that the figures do
 * not add up, and which line to look at, so the document stays out of the pre-selection for it as for everybody.
 *
 * ⚠ Only what #1530 added or put into words is taken out. The mapping keeps every other figure: our own average cost
 * (`unitCost`) and the value made of it (`totalAmount`), and what a stock receipt sets on the product
 * (`productUpdate`, `priceTiers`, `candidateNew`): roomler/lgr#1536. The commit books from them.
 */
import { isMovementKind } from './detect.js'
import type { ArithmeticMismatch } from './arithmetic.js'

/** The mapper's two sentences about a quantity (`map-movement.ts`), without the price and the value they quote. */
const withoutAmounts = (warning: string): string => warning
  .replace(/ × price \S+ = \S+ but the document prints \S+/, ' does not give the value the document prints')
  .replace(/(did not reconcile with the printed value) \S+/, '$1')

const withoutPrices = (movement: any) =>
  Array.isArray(movement?.lines) ? { ...movement, lines: movement.lines.map(({ printedPrice: _price, ...l }: any) => l) } : movement

/** A review row, a stored analysis or an import's answer; anything but a stock document comes back as it is. */
export function withoutStockFigures<T extends Record<string, any>>(r: T): T {
  if (r?.target !== 'movement' && !isMovementKind(r?.docKind)) return r
  const out: Record<string, any> = { ...r }
  if (Array.isArray(r.arithmetic)) {
    const figures = (r.arithmetic as ArithmeticMismatch[]).some(m => m.figure !== 'unchecked')
    if (figures) out.arithmetic = [{ figure: 'withheld' }] satisfies ArithmeticMismatch[]
  }
  if (Array.isArray(r.warnings)) out.warnings = r.warnings.map(withoutAmounts)
  if (Array.isArray(r.diagnostics?.warnings)) out.diagnostics = { ...r.diagnostics, warnings: r.diagnostics.warnings.map(withoutAmounts) }
  if (Array.isArray(r.lines)) {
    out.lines = r.lines.map((l: any) => ({
      ...l,
      ...(l && 'unitPrice' in l ? { unitPrice: null } : {}),
      ...(Array.isArray(l?.messages) ? { messages: l.messages.map(withoutAmounts) } : {}),
    }))
  }
  // The reader's own arithmetic quotes the figures it multiplied (`ocr-server/validate.ts`).
  if (Array.isArray(r.validation?.checks)) {
    out.validation = { ...r.validation, checks: r.validation.checks.filter((c: any) => !/_arithmetic$|^lines_sum_net$|^totals_net_vat_gross$/.test(c?.check)) }
  }
  if (r.mapped) out.mapped = withoutPrices(r.mapped)
  if (Array.isArray(r.extraMovements)) out.extraMovements = r.extraMovements.map(withoutPrices)
  // A price list's lines are kept beside the mapping, which then has none.
  if (Array.isArray(r.priceOnly)) out.priceOnly = withoutPrices({ lines: r.priceOnly }).lines
  return out as T
}
