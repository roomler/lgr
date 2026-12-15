import { formatFixed, formatPriceText, formatQtyText } from 'config/price-precision'

/**
 * How a document's line prints its figures: the invoice form's legacy columns (`invoice.pdf.ts`) and the grid's columns
 * (`print-line-columns.ts`) alike. A line's NET and GROSS are its page's (`config/line-amounts#documentLineFigures`).
 */

/** An amount: two decimals, a half going away from zero (`formatFixed`), never `toFixed`'s 3.575 → "3.57". */
export function money(v: unknown): string {
  return formatFixed(Number(v) || 0, 2)
}

/**
 * A unit price: four decimals at least („12.5000"), as every screen shows one (owner, 2026-12-07), and up to the eight
 * a price keeps („0.00012345", #1254). An amount keeps two (`money`).
 */
export function price(v: unknown): string {
  return formatPriceText(Number(v ?? 0))
}

/** Quantities print without trailing zeros ("16", "2.5") as on the legacy form, up to the eight decimals one keeps. */
export function trimQty(q: unknown): string {
  return formatQtyText(Number(q ?? 0))
}
