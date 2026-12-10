import { hasMovementPrices, movementLinePrice } from 'config/movement-prices'
import { tierFinalPrice } from 'config/price-tiers'
import { bookedPriceWord, type StockReceiptPriceLevel } from 'config/stock-receipt-price'
import type { StockMovementPrice } from 'reporting/pdf/stock-movement.pdf'

/**
 * The prices a printed stock movement shows (owner, 2026-12-10: "the values should be exactly as they were at the
 * moment when the SM happened"), at the levels the person printing chose (`config/stock-receipt-price`):
 *   - the selling price and the slots are what the movement keeps of each article (`config/movement-prices`), taken
 *     when it was booked and again when it, or the document that booked it, was edited. A movement that keeps none, a
 *     draft (nothing has happened yet) or one booked before the movements kept prices and not filled in yet, prints the
 *     catalogue as it stands, and its sheet says of which day;
 *   - `booked` is the movement line's own price (`unitCost`): on a document's movement the document's unit price, in
 *     the document's currency; on any other the movement's own figure, in the org's.
 *
 * Import-pure apart from config and the sheet's types: no database.
 */

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * The markers of a document that CLAIMED movements booked before it, rather than booking its own (`stockSource.marker`):
 * a bill made from receipts (`receipt-bill.service#MOVEMENT_MARKER`) and a sales invoice made from stock notes
 * (`dispatch-invoice.service#DISPATCH_MARKER`; `unit/stock-movement-prices.test.ts` holds them equal). Those
 * movements' prices are their own, never the document's.
 */
export const CLAIM_MARKERS: readonly string[] = ['movement:', 'dispatch:']

/** Did `doc` claim movements booked before it (a bill made from receipts, an invoice made from stock notes)? */
export function claimsMovements(doc: { stockSource?: { marker?: unknown } | null } | null | undefined): boolean {
  const marker = String(doc?.stockSource?.marker ?? '')
  return CLAIM_MARKERS.some((m) => marker.startsWith(m))
}

/**
 * The currency a level prints in, on a movement `doc` booked (none: a movement of its own).
 *
 * A price level is the catalogue's own figure, and the catalogue is priced in the org's currency, whatever the
 * document was written in. `booked` is the movement's figure: a document that booked its own goods booked them at its
 * own prices, in its own currency; one that claimed movements booked before it prints what those booked, which is the
 * org's currency again, as is a movement no document booked.
 */
export function stockReceiptCurrency(doc: any, baseCurrency: string | undefined, level: StockReceiptPriceLevel): string {
  if (level.kind !== 'booked') return baseCurrency || doc?.currency || ''
  return (claimsMovements(doc) && baseCurrency) || doc?.currency || baseCurrency || ''
}

/**
 * Whether a movement's selling and slot prices are its own, as it keeps them, rather than the catalogue's at print
 * time: a booked movement that keeps them. A draft never does: nothing has happened yet.
 */
export function movementKeepsPrices(movement: { status?: unknown; pricesAt?: unknown } | null | undefined): boolean {
  return movement?.status !== 'draft' && hasMovementPrices(movement)
}

/** What the print reads of an article for the levels, from the catalogue: their figures, and nothing of any other level. */
export function catalogueFields(levels: readonly StockReceiptPriceLevel[]): Record<string, 1> {
  return Object.assign({}, ...levels.map((level) => {
    if (level.kind === 'selling') return { sellingPrice: 1 }
    return level.kind === 'tier' ? { 'priceTiers.name': 1, 'priceTiers.finalPrice': 1 } : {}
  }))
}

/**
 * An article's price at a level, as the catalogue holds it now and as the product form shows it: the selling price,
 * or the slot's final price, found by the slot's name. Null when the article has none there: no such slot, a zero
 * (which the price pickers do not offer either), or no article any more. Never another level's figure in its place.
 */
export function priceAtLevel(product: any, level: StockReceiptPriceLevel): number | null {
  if (!product || level.kind === 'booked') return null
  const price = level.kind === 'tier' ? tierFinalPrice(product.priceTiers, level.tier) : Number(product.sellingPrice)
  return Number.isFinite(price) && price > 0 ? price : null
}

/**
 * A movement line's price at each of `levels`, in their order: `booked` is its own `unitCost`; a selling or slot level
 * what the line keeps (`kept`, the movement keeps its prices), else the catalogue's figure for its article now. Null
 * where there is none: the sheet prints a dash.
 */
export function linePrices(line: any, product: any, levels: readonly StockReceiptPriceLevel[], kept: boolean): Array<number | null> {
  return levels.map((level) => {
    if (level.kind === 'booked') return num(line?.unitCost)
    return kept ? movementLinePrice(line, level.key) : priceAtLevel(product, level)
  })
}

/** The levels as the sheet names them: `booked` by the word this movement takes (`bookedPriceWord`). */
export function sheetPricesOf(levels: readonly StockReceiptPriceLevel[], movement: any): StockMovementPrice[] {
  return levels.map((level): StockMovementPrice => {
    if (level.kind === 'tier') return { kind: 'tier', tier: level.tier }
    return level.kind === 'booked' ? { kind: 'booked', word: bookedPriceWord(movement) } : { kind: 'selling' }
  })
}
