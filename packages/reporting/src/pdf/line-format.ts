import { PRICE_DECIMALS, formatFixed } from 'config/price-precision'

/**
 * How a document's line prints its figures: the invoice form's legacy columns (`invoice.pdf.ts`) and the grid's columns
 * (`print-line-columns.ts`) alike.
 */

/** An amount: two decimals. */
export function money(v: unknown): string {
  return Number(v ?? 0).toFixed(2)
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

/**
 * A line's net value: its gross `lineTotal` less its VAT. A stored `lineTotal` is GROSS on every document (#598,
 * imported ones since migration 0023); the net is what the totals box adds up to the tax base.
 */
export function lineNet(l: any): number {
  return (Number(l.lineTotal) || 0) - (Number(l.taxAmount) || 0)
}
