/**
 * How many decimals an article's prices, a line's quantity and a stock level keep, and the arithmetic between them.
 *
 * A fastener's unit price is 0.0472 €, a component's 0.00012345 €: a price keeps EIGHT decimals, and so does a line's
 * quantity (#1254, the owner, 2026-12-15: "price and qty forms allow up to 8 decimal places in all the number
 * controls"; four and three until then). A margin over the purchase price keeps THREE (2000.555 %). The product form
 * computes with these (`DecimalField`), and the goods receipt's cascade (`gr-product-update.ts`) rounds a recomputed
 * tier with the same `roundPrice`, so both give an article the same price from the same purchase price and margin.
 *
 * Pure: no Vue, no I/O. `unit/price-precision.test.ts` holds the rules.
 */

/**
 * Decimal places a unit price keeps: the selling price, the purchase price, a tier's price, a line's. What a price
 * field takes, and what a price worked out from another (a margin, Update Prices, „Цена 2" / 1.2) is rounded to.
 */
export const PRICE_DECIMALS = 8

/**
 * Decimal places a unit price SHOWS at least (FR-31 D-5, the owner, 2026-12-07: "always four"): `12.5000` over `0.0472`,
 * so a column of prices reads as one. A price that holds more shows them, up to {@link PRICE_DECIMALS} (`0.00012345`).
 */
export const PRICE_MIN_DECIMALS = 4

/** Decimal places a line's quantity keeps, as typed into a line grid (FR-31.16); three until #1254, a kilogram to the gram. */
export const QTY_DECIMALS = 8

/**
 * Decimal places of a quantity a fiscal device takes: three, in every driver (Datecs, Tremol, Eltrade). The till's cart
 * and the cash sale print every line on a device, so a quantity is typed there to these. A document's line that holds
 * more prints on a receipt as one amount, with how it sold in text (`receipt-lines#articleLine`).
 */
export const FISCAL_QTY_DECIMALS = 3

/**
 * Decimal places a stock level keeps (#1245). The database works a level out in binary floating point, where a decimal
 * quantity is not exact: 1040.74 less 1000 is 40.74000000000001, and an adjustment of −40.74 then leaves 7.1e-15 where
 * the shop meant 0. So every write rounds the level, to as many places as a line's quantity keeps (`QTY_DECIMALS`), so
 * a sum of lines loses nothing: eight since #1254, six before. Still far coarser than a double's crumb at a shop's
 * levels (about 1e-10 at a million).
 */
export const LEVEL_DECIMALS = 8

/** Decimal places of a margin over the purchase price. */
export const PERCENT_DECIMALS = 3

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * `value` to `decimals` places, a half going away from zero, read as the figure is WRITTEN.
 *
 * ⚠ Not `toFixed`: `(2.00005).toFixed(4)` is "2.0000", because the double nearest 2.00005 lies just under it, and a
 * person who typed 2.00005 expects 2.0001 (a purchase price of 0.5 at 0.01 % is 0.50005: the same). Moving the decimal
 * point in the figure's own text first rounds what is written. Anything that is not a finite number is 0, and the
 * answer is never -0.
 */
export function roundTo(value: unknown, decimals: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  const abs = Math.abs(n)
  // Shifted, it would be printed with an exponent and read as NaN (a code scanned into a quantity). A double this large
  // has no more decimals than are kept: there is nothing to round.
  if (abs >= 1e21 / 10 ** decimals) return n
  const text = String(abs)
  // A figure printed with an exponent (1e-7, 1e21) cannot take a second one: it is rounded as the double it is.
  const rounded = text.includes('e')
    ? Number(abs.toFixed(decimals))
    : Number(`${Math.round(Number(`${text}e${decimals}`))}e-${decimals}`)
  return n < 0 && rounded !== 0 ? -rounded : rounded
}

export const roundPrice = (value: unknown): number => roundTo(value, PRICE_DECIMALS)
export const roundPercent = (value: unknown): number => roundTo(value, PERCENT_DECIMALS)
/** A stock figure to {@link LEVEL_DECIMALS} places: what a level stores, and what a screen shows of one. Never -0. */
export const roundLevel = (value: unknown): number => roundTo(value, LEVEL_DECIMALS)

/**
 * The figure with exactly `decimals` places, as a field shows it at rest. Empty for no figure at all. It rounds the
 * decimal value, at the fifteen significant digits `config/pos-totals#fullPrecision` keeps a line at, never the binary
 * noise of its arithmetic: 0.05 × 1.1 + 0.022 × 5 is 0.16499999999999998, a real 0.165, and shows 0.17 (#1420).
 */
export function formatFixed(value: unknown, decimals: number): string {
  if (value === null || value === undefined || value === '') return ''
  const n = Number(value)
  return Number.isFinite(n) ? roundTo(Number(n.toPrecision(15)), decimals).toFixed(decimals) : ''
}

/**
 * The figure to `max` places, the zeros past `min` dropped (`roundTo` rounds it): a price as a print writes it,
 * `12.5000` and `0.00012345` ({@link formatPriceText}), and a quantity, `16`, `2.5` and `0.125` ({@link formatQtyText}).
 * Empty for no figure at all.
 */
export function formatUpTo(value: unknown, max: number, min = 0): string {
  const fixed = formatFixed(value, max)
  const dot = fixed.indexOf('.')
  if (dot < 0) return fixed
  let end = fixed.length
  while (end > dot + 1 + min && fixed[end - 1] === '0') end--
  return fixed.slice(0, end === dot + 1 ? dot : end)
}

/** A unit price as a print or a sheet writes it: four decimals at least, eight at most (`12.5000`, `0.00012345`). */
export const formatPriceText = (value: unknown): string => formatUpTo(value, PRICE_DECIMALS, PRICE_MIN_DECIMALS)
/** A quantity as a print writes it: as many decimals as it has, up to {@link QTY_DECIMALS} (`16`, `2.5`). */
export const formatQtyText = (value: unknown): string => formatUpTo(value, QTY_DECIMALS)

/** A figure with at most one sign: „12", „12,", „-0,75", „,5", „1.234", „1e3". The sign is a decimal point, whichever it is. */
const ONE_SIGN = /^[-+]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[-+]?\d+)?$/i
/** Thousands apart by a space (a narrow or an unbreakable one too) or an apostrophe, one kind of it: „1 234,50", „1'234.50". */
const SPACED = /^[-+]?[1-9]\d{0,2}([\s'’])\d{3}(?:\1\d{3})*(?:[.,]\d*)?$/
/** Both signs: the first groups the thousands, the last is the decimal point: „1.234,50", „1,234.50", „1.234.567,5". */
const BOTH_SIGNS = /^[-+]?[1-9]\d{0,2}([.,])\d{3}(?:\1\d{3})*(?!\1)[.,]\d*$/

/** Thousands are grouped in it as a person or another program writes them (#1882), so it is no text a number field takes. */
export const isGrouped = (text: string): boolean => SPACED.test(text.trim()) || BOTH_SIGNS.test(text.trim())

/**
 * A typed figure in the one form every number field takes: „1 234,50" and „1.234,50" are `1234.50`. Null when it is no
 * figure: „3,,50", „12.50лв", „1.234.567", „-".
 *
 * ⚠ „1.234" and „1,234" are 1.234: a quantity of 1.234 kg is typed that way. Thousands are read only where the text
 *   says so itself, by both signs or by a space or an apostrophe between groups of three (#1882).
 */
export function plainFigure(text: string): string | null {
  const s = text.trim()
  if (ONE_SIGN.test(s)) return s.replace(',', '.')
  if (!isGrouped(s)) return null
  const spaced = s.replace(/[\s'’]/g, '')
  const at = Math.max(spaced.lastIndexOf('.'), spaced.lastIndexOf(','))
  return at < 0 ? spaced : `${spaced.slice(0, at).replace(/[.,]/g, '')}.${spaced.slice(at + 1)}`
}

/** What a person typed where a figure goes: the figure, null for nothing, and NaN for text that is no figure. */
export function readFigure(text: unknown): number | null {
  if (typeof text === 'number') return Number.isFinite(text) ? text : Number.NaN
  const s = String(text ?? '').trim()
  if (!s) return null
  const n = Number(plainFigure(s) ?? Number.NaN)
  return Number.isFinite(n) ? n : Number.NaN
}

/**
 * `readFigure`, with null for nothing and for text that is no figure alike. ⚠ A field that takes null for „nothing typed"
 * puts the old figure back over the person's text: it asks `readFigure` (#1882).
 */
export function parseTyped(text: unknown): number | null {
  const n = readFigure(text)
  return Number.isNaN(n) ? null : n
}

/**
 * A price typed into a line's price field (`PriceCombobox`): `readFigure`, so "12,5" is 12.5, of text that may still
 * carry an offered price's name after a dash ("10.00 — Selling price"). NaN for a figure under zero too: no price is.
 */
export function readPrice(text: unknown): number | null {
  const n = readFigure(typeof text === 'string' && text.includes('—') ? text.split('—')[0] : text)
  return n !== null && n < 0 ? Number.NaN : n
}

/** The price that stands `percent` over `purchase`, to the decimals a price keeps. */
export function priceAtMargin(purchase: unknown, percent: unknown): number {
  return roundPrice(num(purchase) * (1 + num(percent) / 100))
}

/** How far `price` stands over `purchase`, in percent, to the decimals a margin keeps. 0 with no purchase price. */
export function marginOver(purchase: unknown, price: unknown): number {
  const base = num(purchase)
  return base ? roundPercent(((num(price) - base) / base) * 100) : 0
}

/**
 * How near "the purchase price plus its margin" a tier's price must be to count as derived from it: to the cent.
 * The product form rounded a recomputed tier to the cent until 2026-11-12, to four decimals until #1254 and to eight
 * since, so a tier it stored before is up to half a cent off, and one it stores now is well inside.
 */
export const DERIVED_TOLERANCE = 0.005

/** A price tier as a change of the purchase price sees it. `followsPurchase` is the form's own note, never stored. */
export interface CascadeTier {
  percent: number
  finalPrice: number
  manualOverride?: boolean
  followsPurchase?: boolean
}

/**
 * Whether a tier follows the purchase price: not fixed by hand, and priced at `purchase` plus its margin.
 *
 * The slots the backfill filled do not (the selling price, with a margin of 0), nor does a price an import wrote
 * beside a margin it did not compute. Moved along with the purchase price, such a tier took a price nobody chose:
 * the purchase price itself. A new article's empty slots (0 at 0 %, no purchase price yet) do follow.
 */
export function followsPurchasePrice(tier: Pick<CascadeTier, 'percent' | 'finalPrice' | 'manualOverride'>, purchase: unknown): boolean {
  if (tier.manualOverride) return false
  return Math.abs(num(tier.finalPrice) - num(purchase) * (1 + num(tier.percent) / 100)) <= DERIVED_TOLERANCE
}

/** On load: note which tiers follow the purchase price the article was loaded with. */
export function markFollowers(tiers: CascadeTier[], loadedPurchase: unknown): void {
  for (const tier of tiers) tier.followsPurchase = followsPurchasePrice(tier, loadedPurchase)
}

/**
 * A tier's price was set by hand (already on `tier.finalPrice`): from now on it is fixed, and its margin is the one over
 * `purchase`, or stays as it was while there is no purchase price. The product form's edit of a tier's price
 * (`useProductForm#onTierFinalPriceChange`) and the Products import's cell (`product-import.service`) are this one rule.
 */
export function fixTierPrice(tier: CascadeTier, purchase: unknown): void {
  tier.manualOverride = true
  tier.followsPurchase = false
  if (num(purchase)) tier.percent = marginOver(purchase, tier.finalPrice)
}

/**
 * The purchase price moved to `purchase`.
 *   - A tier that follows it goes to the new price plus its margin.
 *   - A tier fixed by hand keeps its price, so its margin is what moves.
 *   - Any other keeps both as they are stored (`followsPurchasePrice`).
 * Nothing moves while there is no purchase price.
 */
export function cascadeTiers(tiers: CascadeTier[], purchase: unknown): void {
  if (!(num(purchase) > 0)) return
  for (const tier of tiers) {
    if (tier.manualOverride) tier.percent = marginOver(purchase, tier.finalPrice)
    else if (tier.followsPurchase) tier.finalPrice = priceAtMargin(purchase, tier.percent)
  }
}
