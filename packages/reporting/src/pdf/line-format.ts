import { PRICE_DECIMALS, formatFixed } from 'config/price-precision'

/**
 * How a document's line prints its figures: the invoice form's legacy columns (`invoice.pdf.ts`) and the grid's columns
 * (`print-line-columns.ts`) alike. A line's NET and GROSS are its page's (`config/line-amounts#documentLineFigures`).
 */

/** An amount: two decimals, a half going away from zero (`formatFixed`), never `toFixed`'s 3.575 → "3.57". */
export function money(v: unknown): string {
  return formatFixed(Number(v) || 0, 2)
}

/** A unit price: four decimals („12.5000"), as every screen shows one (owner, 2026-12-07). An amount keeps two (`money`). */
export function price(v: unknown): string {
  return formatFixed(Number(v ?? 0), PRICE_DECIMALS)
}

/** Quantities print without trailing zeros ("16", "2.5") as on the legacy form. */
export function trimQty(q: unknown): string {
  const n = Number(q ?? 0)
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)))
}
