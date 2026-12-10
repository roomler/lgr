import type { Grant } from 'config/access'
import { tierLabel } from 'config/price-tiers'
import {
  startingStockReceiptLevel, stockReceiptLevelOf, visibleStockReceiptLevels, type BookedPriceWord, type StockReceiptPriceLevel,
  type StockReceiptSource,
} from 'config/stock-receipt-price'
import { rememberedSetting } from './useUserDefaults'

/**
 * Which prices a printed stock movement shows (owner, 2026-12-10: ONE „Print Stock Movement", on a movement and on the
 * bill that booked it), as its dialog (`MovementPrintDialog`) offers and remembers them: none, one, or several, added
 * and sorted, one column each in the order chosen. With none the sheet is the movement document as it always printed,
 * without a price. A bill's „Складова разписка" asked for one level from 2026-11-15 and for several from 2026-12-10;
 * this is that dialog, which may now ask for none.
 *
 * The levels and who sees them are `config/stock-receipt-price`: the list the routes validate against, so the dialog
 * never offers a level a route would refuse. What is kept here is the person's last print, per user and org: the
 * levels' keys in their order (`lgr:stock-receipt-prices:<user>:<org>`), an empty list when it printed none, which is
 * what the routes take. The one level remembered before lists (`lgr:stock-receipt-price:<user>:<org>`) is where
 * someone who never printed a list starts; it is read, never written, so a rollback finds it as it was.
 */
const single = rememberedSetting<string>('stock-receipt-price')
const list = rememberedSetting<string[]>('stock-receipt-prices')

export interface PriceLevelItem {
  /** The level's key: `selling`, `booked`, or a slot's stored name. What is remembered and what is sent. */
  value: string
  /** What a person reads: a slot by its label, never by the name it is stored under. */
  title: string
}

/**
 * A level's name on screen. The selling price reads as it does on the product form and in the price pickers; the
 * line's own price by the word the sheet prints for it (`config/stock-receipt-price#bookedPriceWord`): what goods that
 * came in were booked at (`in`, a bill's always), or what they left a warehouse at (`out`).
 */
export function priceLevelLabel(level: StockReceiptPriceLevel, t: (key: string) => string, locale?: string, word: BookedPriceWord = 'in'): string {
  if (level.kind === 'selling') return t('warehouse.sellingPrice')
  if (level.kind === 'booked') return t(word === 'out' ? 'invoicing.stockReceipt.bookedOut' : 'invoicing.stockReceipt.booked')
  return tierLabel(level.tier, locale)
}

/**
 * The dialog's levels: those this role sees, in order, each under its name in the app's language. A movement's print
 * (`source: 'movement'`) shows its booked cost only to a role that sees costs (S-39); a bill's shows the bill's price.
 */
export function priceLevelItems(
  grant: Grant, t: (key: string) => string, locale?: string, source: StockReceiptSource = 'bill', word: BookedPriceWord = 'in',
): PriceLevelItem[] {
  return visibleStockReceiptLevels(grant, source).map((level) => ({ value: level.key, title: priceLevelLabel(level, t, locale, word) }))
}

/**
 * The rows the dialog opens on:
 *  - none, when the last print was without prices (an empty list remembered): the person removed every row and
 *    printed, and the next print starts the same way;
 *  - the levels last printed, in their order, each while its role still sees it (one it no longer sees is left out
 *    here and kept in memory: the role may get it back);
 *  - someone who never printed a list starts on one level, the one they chose before lists; once all of a list's
 *    levels are gone, or with nothing remembered, „Цена на едро", else the first level the role sees;
 *  - a role that sees no level of this print opens on none, and prints without prices.
 */
export function startingPriceLevels(grant: Grant, source: StockReceiptSource = 'bill'): string[] {
  const visible = new Set(visibleStockReceiptLevels(grant, source).map((level) => level.key))
  // Only a list stored EMPTY is a print without prices; one whose entries name no level is read as nothing stored.
  const stored = list.read()
  if (Array.isArray(stored) && stored.length === 0) return []
  const remembered = Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : null
  const kept: string[] = []
  for (const key of remembered ?? []) {
    const level = stockReceiptLevelOf(key)
    if (level && visible.has(level.key) && !kept.includes(level.key)) kept.push(level.key)
  }
  if (kept.length) return kept
  const start = startingStockReceiptLevel(grant, remembered?.length ? undefined : single.read(), source).key
  return visible.has(start) ? [start] : []
}

/** What „Печат" printed, kept for the next print, on any bill or movement: an empty list too. */
export function rememberPriceLevels(keys: readonly string[]): void {
  list.write([...keys])
}

// ── The rows: a level's key each, '' while a row's level is not chosen yet ──────────────────────────────────────────

/** What a row's dropdown offers: the levels no OTHER row has chosen, in the list's order (its own choice among them). */
export function priceRowChoices(items: readonly PriceLevelItem[], rows: readonly string[], index: number): PriceLevelItem[] {
  const taken = new Set(rows.filter((key, i) => i !== index && key))
  return items.filter((item) => !taken.has(item.value))
}

/**
 * Whether „+ Add a price" is offered: while a level is left for one more row. Rows hold different levels, and a row not
 * chosen yet waits for one of those left, so that is while there are fewer rows than levels. A role that sees no level
 * has nothing to add.
 */
export function canAddPriceRow(items: readonly PriceLevelItem[], rows: readonly unknown[]): boolean {
  return rows.length < items.length
}

/** The rows with the one at `index` moved a place up (`-1`) or down (`1`); at either end, as they were. */
export function movePriceRow<T>(rows: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...rows]
  const to = index + by
  if (index < 0 || index >= rows.length || to < 0 || to >= rows.length) return next
  ;[next[index], next[to]] = [next[to], next[index]]
  return next
}

/** The rows without the one at `index`, the last one too: with no row the sheet prints without prices. */
export function removePriceRow<T>(rows: readonly T[], index: number): T[] {
  return rows.filter((_, i) => i !== index)
}

/**
 * What „Печат" prints: every row's level, in order, and no level at all with no row (the sheet without prices); null
 * while a row has none (the button is disabled then).
 */
export function chosenPriceLevels(rows: readonly string[]): string[] | null {
  return rows.every((key) => !!key) ? [...rows] : null
}
