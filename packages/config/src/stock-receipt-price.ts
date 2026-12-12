import { PRICE_TIER_NAMES } from './constants'
import { canonicalTierName } from './price-tiers'
import { capOfMovementPrice, seesLevel } from './access/fields'
import type { CapabilityId } from './access/catalogue'
import type { Grant } from './access/grant'

/**
 * Which prices a printed stock movement shows (owner, 2026-11-15 for a bill's „Складова разписка"; since 2026-12-10
 * one „Print Stock Movement", the bill's receipts included).
 *
 * The sheet goes to the people in the warehouse, who price the goods from it. So it shows price LEVELS of each
 * article, chosen by the person printing, none or several in an order. A selling or slot level is the price the article
 * had when the movement happened, as the movement keeps it (`config/movement-prices`); the catalogue as it stands only
 * for a movement that keeps none (a draft).
 *
 * ONE list, for the dialog that offers the levels and for the routes that print them (`GET
 * /warehouse/movement/:id/export`, `GET /invoicing/export/:id?doc=stock_receipt`: `&priceLevel=<key>`, or several in an
 * order, `&priceLevels=<key>,<key>`, or none, `&priceLevels=`; `stockReceiptLevelsFor`):
 *   - `selling`: the selling price;
 *   - a canonical slot (`PRICE_TIERS`), by its STORED name, which is also its key. A screen and the sheet draw it
 *     through `price-tiers#tierLabel` („Доставна цена" reads „Цена с ТО");
 *   - `booked`: the unit prices the receipt itself was booked at. It is what the sheet printed before it asked, and it
 *     is last in the list.
 * A tier an organization named itself (outside the slots) is not a level here, as it is no column of the Products list.
 *
 * Who may print which level is FR-27.11's rule, the one the product routes apply (`access/fields.ts`): the route
 * refuses a level the caller's role does not see, and the dialog offers only the others.
 *
 * Import-pure: the SPA and the server read the same list.
 */

export const STOCK_RECEIPT_SELLING = 'selling'
export const STOCK_RECEIPT_BOOKED = 'booked'
/** The level the dialog starts on, and the one a request that names none prints. */
export const STOCK_RECEIPT_DEFAULT_TIER = 'Цена на едро'

export type StockReceiptPriceLevel =
  | { key: typeof STOCK_RECEIPT_SELLING; kind: 'selling' }
  | { key: string; kind: 'tier'; tier: string }
  | { key: typeof STOCK_RECEIPT_BOOKED; kind: 'booked' }

const BOOKED: StockReceiptPriceLevel = { key: STOCK_RECEIPT_BOOKED, kind: 'booked' }

/** Every level, in the order the dialog lists them. */
export const STOCK_RECEIPT_PRICE_LEVELS: readonly StockReceiptPriceLevel[] = [
  { key: STOCK_RECEIPT_SELLING, kind: 'selling' },
  ...PRICE_TIER_NAMES.map((tier): StockReceiptPriceLevel => ({ key: tier, kind: 'tier', tier })),
  BOOKED,
]

/**
 * What the prices are printed from (owner, 2026-12-10: one „Print Stock Movement"): a supplier bill, which prints the
 * receipts it booked (`GET /invoicing/export/:id?doc=stock_receipt`), or a movement, any type and status
 * (`GET /warehouse/movement/:id/export`). They differ in `booked` only: on a bill it is the bill's prices, on a movement
 * the line's own price, which on a movement is a cost figure.
 */
export type StockReceiptSource = 'bill' | 'movement'

/**
 * Which word the `booked` level takes (owner, 2026-12-10): goods that came IN were booked at it („Цена на
 * заприходяване"), goods that went OUT of a warehouse, or moved between two, left at it („Цена на изписване", the
 * movement form's word for a dispatch's or a transfer's line price).
 */
export type BookedPriceWord = 'in' | 'out'

/** The movement types whose goods only come in, and those whose goods leave a warehouse, whatever sides they name. */
const GOODS_IN: ReadonlySet<string> = new Set(['receipt', 'production_in'])
const GOODS_OUT: ReadonlySet<string> = new Set(['dispatch', 'transfer', 'production_out'])

/**
 * The word `booked` takes on a movement's print and in its print dialog, one rule for both: by the type where the type
 * says it (a receipt `in`; a dispatch, a transfer `out`), else by the sides (an adjustment or a return that takes goods
 * out of a warehouse, From or an external From, is `out`; one that brings them in is `in`). A bill prints only the
 * receipts it booked: always `in`.
 */
export function bookedPriceWord(
  movement: { type?: unknown; fromWarehouseId?: unknown; externalFromWarehouseId?: unknown } | null | undefined,
  source: StockReceiptSource = 'movement',
): BookedPriceWord {
  if (source === 'bill') return 'in'
  const type = typeof movement?.type === 'string' ? movement.type : ''
  if (GOODS_IN.has(type)) return 'in'
  if (GOODS_OUT.has(type)) return 'out'
  return movement?.fromWarehouseId || movement?.externalFromWarehouseId ? 'out' : 'in'
}

/**
 * What a role must hold to print a level. The selling price and a slot ask what the movement's own answer asks of the
 * price a line kept at that level (`access/fields#capOfMovementPrice`, by which `redactMovementLine` leaves it out): the
 * print reads the kept price under the same key, so it never prints a level that answer would withhold. For `booked`
 * on a bill, null: it asks nothing beyond the print itself, which shows what the bill and its receipts already show
 * whoever may open them. On a movement, `booked` is each line's own cost, which a role without the cost figures is
 * never sent (FR-27.11.C.1, S-39): it asks `products.costs`.
 */
export function capOfStockReceiptLevel(level: StockReceiptPriceLevel, source: StockReceiptSource = 'bill'): CapabilityId | null {
  if (level.kind !== 'booked') return capOfMovementPrice(level.key)
  return source === 'movement' ? 'products.costs' : null
}

/**
 * The level a `priceLevel` names, or null when it names none. A slot is found as every reader of a slot's name finds
 * it (`canonicalTierName`: „Цена2" is „Цена 2", a label is its slot).
 */
export function stockReceiptLevelOf(key: unknown): StockReceiptPriceLevel | null {
  const text = typeof key === 'string' ? key.trim() : ''
  if (!text) return null
  const name = canonicalTierName(text)
  return STOCK_RECEIPT_PRICE_LEVELS.find((l) => l.key === name) ?? null
}

/** The levels this grant may print, in the list's order. On a bill `booked` is always one of them. */
export function visibleStockReceiptLevels(grant: Grant | null | undefined, source: StockReceiptSource = 'bill'): StockReceiptPriceLevel[] {
  return STOCK_RECEIPT_PRICE_LEVELS.filter((l) => seesLevel(grant, capOfStockReceiptLevel(l, source)))
}

/**
 * The level to start from: `preferred` (the person's last choice) while it is still a level this grant sees, else
 * „Цена на едро", else the first level the grant sees. A request that names no level prints this one too, so a
 * caller that knows nothing of levels gets what the dialog would have offered first. On a movement a grant may see
 * none at all (no price level and no costs): then `booked`, which `stockReceiptLevelFor` refuses it.
 */
export function startingStockReceiptLevel(grant: Grant | null | undefined, preferred?: unknown, source: StockReceiptSource = 'bill'): StockReceiptPriceLevel {
  const visible = visibleStockReceiptLevels(grant, source)
  const seen = (key: unknown) => {
    const level = stockReceiptLevelOf(key)
    return level && visible.find((v) => v.key === level.key)
  }
  return seen(preferred) || seen(STOCK_RECEIPT_DEFAULT_TIER) || visible[0] || BOOKED
}

/** What a print request comes to: the level it prints, or why it prints none. */
export type StockReceiptLevelAnswer =
  | { level: StockReceiptPriceLevel }
  | { refused: 'unknown_price_level' }
  | { refused: 'capability_required'; capability: CapabilityId }

/**
 * The route's answer to `?priceLevel=`. None asked: the level the dialog would open on for this grant. A name that
 * is no level is refused as unknown, never read as the default. A level the grant does not see is refused by the
 * capability it takes, whatever a dialog offered (FR-27.11: the server decides); so is the level a movement would
 * start on for a grant that sees none.
 */
export function stockReceiptLevelFor(grant: Grant | null | undefined, asked: unknown, source: StockReceiptSource = 'bill'): StockReceiptLevelAnswer {
  const none = !isAsked(asked)
  const level = none ? startingStockReceiptLevel(grant, undefined, source) : stockReceiptLevelOf(asked)
  if (!level) return { refused: 'unknown_price_level' }
  const capability = capOfStockReceiptLevel(level, source)
  return capability === null || seesLevel(grant, capability) ? { level } : { refused: 'capability_required', capability }
}

function isAsked(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}

// ── Several levels (owner, 2026-12-10: "add and sort multiple prices") ─────────────────────────────────────────────

/** The most levels one print may ask for: every level there is, each once. */
export const MAX_STOCK_RECEIPT_LEVELS = STOCK_RECEIPT_PRICE_LEVELS.length

/**
 * What a print request asks for: `priceLevel`, one level (2026-11-15), or `priceLevels`, several, comma-separated, in
 * the order the sheet prints them (2026-12-10).
 */
export interface StockReceiptLevelsAsk {
  priceLevel?: unknown
  priceLevels?: unknown
}

/** What a print request comes to: the levels it prints, in order, or why it prints none. */
export type StockReceiptLevelsAnswer =
  | { levels: StockReceiptPriceLevel[] }
  | { refused: 'unknown_price_level' | 'duplicate_price_level'; asked: string }
  | { refused: 'too_many_price_levels' | 'conflicting_price_levels' }
  | { refused: 'capability_required'; capabilities: CapabilityId[] }

/**
 * What a print sends for the levels chosen (their keys, in order): ONE level as `priceLevel`, the request a print has
 * always made, which every server reads the same; several as `priceLevels`, comma-separated (no key holds a comma);
 * NONE as `priceLevels` present and empty (2026-12-10), never as no parameter at all, which the bill's route reads as
 * an older client asking for the default level. The route takes one parameter or the other, never both
 * (`stockReceiptLevelsFor`).
 */
export function stockReceiptLevelsQuery(levels: readonly string[]): Record<string, string> {
  if (!levels.length) return { priceLevels: '' }
  return levels.length === 1 ? { priceLevel: levels[0] } : { priceLevels: levels.join(',') }
}

/** `priceLevels` sent and empty: the request asks for no price at all. */
function asksForNone(priceLevels: unknown): boolean {
  return priceLevels === ''
}

/** The names a `priceLevels` lists, in order, each trimmed. A parameter sent twice reads as one list. */
function namesIn(priceLevels: unknown): string[] {
  return (Array.isArray(priceLevels) ? priceLevels : [priceLevels]).flatMap((part) => String(part).split(',')).map((name) => name.trim())
}

/**
 * What a request that names no price parameter at all prints: `default`, the level the dialog would open on (the bill's
 * route and the movement's `/stock-receipt`, which clients of before 2026-12-10 call so), or `none`, no price column
 * (the movement's own `/export`, whose sheet never had one).
 */
export type StockReceiptLevelsAbsent = 'default' | 'none'

/**
 * The route's answer to a print request (`stockReceiptLevelFor` for one level). `priceLevels` sent and EMPTY asks for
 * no price (`levels: []`), and with `priceLevel` beside it is refused as conflicting. Without `priceLevels` it is
 * `priceLevel` as it always was: one level, refused as it always was; with neither, what `absent` says. With
 * `priceLevels`, the levels it names, in its order:
 *   - more names than there are levels is refused before any is read; so is a request that names `priceLevel` too,
 *     since the two would disagree on what prints;
 *   - each name is read as `priceLevel` reads its one: a name that is no level is refused as unknown (never dropped,
 *     never the default in its place), and a level named twice is refused, under any spelling („Цена2" is „Цена 2");
 *   - EVERY level passes the role check (FR-27.11), and one the grant does not see refuses the whole print, by the
 *     capabilities all such levels take. Nothing prints with a level left out.
 */
export function stockReceiptLevelsFor(
  grant: Grant | null | undefined,
  ask: StockReceiptLevelsAsk,
  source: StockReceiptSource = 'bill',
  absent: StockReceiptLevelsAbsent = 'default',
): StockReceiptLevelsAnswer {
  if (asksForNone(ask.priceLevels)) return isAsked(ask.priceLevel) ? { refused: 'conflicting_price_levels' } : { levels: [] }
  if (!isAsked(ask.priceLevels)) {
    if (absent === 'none' && !isAsked(ask.priceLevel)) return { levels: [] }
    const one = stockReceiptLevelFor(grant, ask.priceLevel, source)
    if ('level' in one) return { levels: [one.level] }
    return one.refused === 'unknown_price_level'
      ? { refused: 'unknown_price_level', asked: String(ask.priceLevel) }
      : { refused: 'capability_required', capabilities: [one.capability] }
  }
  if (isAsked(ask.priceLevel)) return { refused: 'conflicting_price_levels' }
  const names = namesIn(ask.priceLevels)
  if (names.length > MAX_STOCK_RECEIPT_LEVELS) return { refused: 'too_many_price_levels' }
  const levels: StockReceiptPriceLevel[] = []
  for (const name of names) {
    const level = stockReceiptLevelOf(name)
    if (!level) return { refused: 'unknown_price_level', asked: name }
    if (levels.some((l) => l.key === level.key)) return { refused: 'duplicate_price_level', asked: name }
    levels.push(level)
  }
  const unseen = levels.map((l) => capOfStockReceiptLevel(l, source)).filter((c): c is CapabilityId => c !== null && !seesLevel(grant, c))
  return unseen.length ? { refused: 'capability_required', capabilities: [...new Set(unseen)] } : { levels }
}
