/**
 * #1530, FR-27.11.D: what a role without `products.costs` is sent of a stock document's review. The prices and the value
 * such a document prints are costs, and the sentences about them quote both. The role still learns that the figures do
 * not add up, and which line to look at, so the document stays out of the pre-selection for it as for everybody.
 *
 * #1536: nor the costs of the mapping itself: our average (`unitCost`) and the value made of it (`totalAmount`), a new
 * article's cost, the cost slot and the margins of its price tiers. ⚠ The import dialog sends the mapping back to be
 * booked: what is left out here the commit fills in again (`withheld-costs.ts`), so a figure is ABSENT, never 0.
 */
import { capOfTier, redactMovementLine, redactMovementTotals, redactProduct, seesCosts, seesLevel } from 'config/access'
import type { BelowZeroLine } from '../price-below-zero.js'
import { grantOf } from '../access/evaluate.js'
import { duplicateFor, tillFor } from './duplicate-view.js'
import type { ImportActor } from './target-access.js'
import { isMovementKind } from './detect.js'
import { withoutAverage } from './line-cost.js'
import type { ArithmeticMismatch } from './arithmetic.js'

/**
 * The mapper's two sentences about a quantity (`map-movement.ts`), without the price and the value they quote. And a line
 * that would be booked at 0 (#1571), or far from the article's average (#1602): a role without costs is not asked whether it costs 0, its commit is refused.
 */
export const withoutAmounts = (warning: string): string => withoutAverage(warning)
  .replace(/ × price \S+ = \S+ but the document prints \S+/, ' does not give the value the document prints')
  .replace(/(did not reconcile with the printed value) \S+/, '$1')
  .replace('the document prints a value of 0 — it will', 'its cost is a person\'s to confirm — it will')
  .replace(/( — )it will be booked at a cost of 0(, VERIFY)/, '$1only a role that sees costs may import it$2')

type Grant = Parameters<typeof redactProduct>[0]

/** An article the document would create: without its cost, and with the prices the role reads. */
function withoutNewCost(p: any, grant: Grant) {
  if (!p || typeof p !== 'object') return p
  const { cost: _cost, selling, tiers, ...rest } = p
  return {
    ...rest,
    ...(selling !== undefined && seesLevel(grant, 'products.price:selling') ? { selling } : {}),
    ...(tiers ? { tiers: Object.fromEntries(Object.entries(tiers).filter(([name]) => seesLevel(grant, capOfTier(name)))) } : {}),
  }
}

function withoutLineCosts(line: any, grant: Grant) {
  if (!line || typeof line !== 'object') return line
  const { printedPrice: _price, free: _free, statedCost: _stated, statedAsAverage: _same, ...rest } = redactMovementLine(grant, line) as Record<string, any>
  return rest.productUpdate ? { ...rest, productUpdate: redactProduct(grant, rest.productUpdate) } : rest
}

/** ⚠ A day of till takings comes in the layout of a stock export (`storeOperations`) and is a sale: its prices and total are the sale's. */
const isSale = (mapped: any): boolean => mapped?.type === 'cash_sale' || !!mapped?.direction

function withoutCosts(mapped: any, grant: Grant) {
  if (!Array.isArray(mapped?.lines)) return mapped
  if (isSale(mapped)) return { ...mapped, lines: mapped.lines.map(({ printedPrice: _price, ...l }: any) => l) }
  return {
    ...redactMovementTotals(grant, mapped),
    lines: mapped.lines.map((l: any) => withoutLineCosts(l, grant)),
    ...(Array.isArray(mapped.newProducts) ? { newProducts: mapped.newProducts.map((p: any) => withoutNewCost(p, grant)) } : {}),
  }
}

const withoutCandidateCost = (l: any, grant: Grant) => (l?.candidateNew ? { ...l, candidateNew: withoutNewCost(l.candidateNew, grant) } : l)

/**
 * An analysis as this person may read it: a stock document's costs by the role (#1530, #1536), and a duplicate named to
 * who reads its kind (#1551), the day's cash sale too (#1556). ⚠ Asked of whoever READS it: a job keeps the whole, which the commit books from.
 */
export function reviewFor<T extends Record<string, any>>(user: ImportActor, r: T, target: unknown = r?.target): T {
  const said = tillFor(user, duplicateFor(user, r, target))
  const grant = grantOf(user)
  return seesCosts(grant) ? said : withoutStockFigures(said, grant, target)
}

/** What an import booked, as who reads it may read it: its warnings name costs (#1602). */
export const bookedFor = <T extends { warnings?: string[]; belowZero?: BelowZeroLine[] } | null | undefined>(user: ImportActor, r: T): T =>
  !(r?.warnings?.length || r?.belowZero?.length) || seesCosts(grantOf(user)) ? r : {
    ...r, ...(r.warnings ? { warnings: r.warnings.map(withoutAmounts) } : {}),
    // #1841: which goods, not at what.
    ...(r.belowZero ? { belowZero: r.belowZero.map(({ price: _price, currency: _currency, ...l }) => l) } : {}),
  }

/** A review row, a stored analysis or an import's answer; anything but a stock document comes back as it is. */
export function withoutStockFigures<T extends Record<string, any>>(r: T, grant: Grant = null, target: unknown = r?.target): T {
  if (target !== 'movement' && !isMovementKind(r?.docKind)) return r
  const out: Record<string, any> = { ...r }
  if (Array.isArray(r.arithmetic)) {
    const figures = (r.arithmetic as ArithmeticMismatch[]).some(m => m.figure !== 'unchecked')
    if (figures) out.arithmetic = [{ figure: 'withheld' }] satisfies ArithmeticMismatch[]
  }
  if (Array.isArray(r.warnings)) out.warnings = r.warnings.map(withoutAmounts)
  if (r.diagnostics) {
    out.diagnostics = {
      ...r.diagnostics,
      ...(Array.isArray(r.diagnostics.warnings) ? { warnings: r.diagnostics.warnings.map(withoutAmounts) } : {}),
      ...(Array.isArray(r.diagnostics.perLine) ? { perLine: r.diagnostics.perLine.map((l: any) => withoutCandidateCost(l, grant)) } : {}),
    }
  }
  if (Array.isArray(r.lines)) {
    out.lines = r.lines.map((l: any) => ({
      ...withoutCandidateCost(l, grant),
      ...(l && 'unitPrice' in l ? { unitPrice: null } : {}),
      ...(Array.isArray(l?.messages) ? { messages: l.messages.map(withoutAmounts) } : {}),
    }))
  }
  // The reader's own arithmetic quotes the figures it multiplied (`ocr-server/validate.ts`).
  if (Array.isArray(r.validation?.checks)) {
    out.validation = { ...r.validation, checks: r.validation.checks.filter((c: any) => !/_arithmetic$|^lines_sum_net$|^totals_net_vat_gross$/.test(c?.check)) }
  }
  if (r.mapped) out.mapped = withoutCosts(r.mapped, grant)
  if (Array.isArray(r.extraMovements)) out.extraMovements = r.extraMovements.map((m: any) => withoutCosts(m, grant))
  delete out.statedCosts
  // A price list's lines are kept beside the mapping, which then has none.
  if (Array.isArray(r.priceOnly)) out.priceOnly = r.priceOnly.map((l: any) => withoutLineCosts(l, grant))
  return out as T
}
