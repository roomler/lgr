import { capOfMovementPrice, capsOfSortKey, MOVEMENT_TOTAL_FIELDS, redactResolution, seesCosts, seesEveryPrice, seesLevel, type CapabilityId, type Grant } from 'config/access'
import { shownChanges } from 'config/audit-changes'

/**
 * FR-27.11.C.5 (#529): what changed is itself a figure. An entry's changes as one reader may read them:
 *   - none that says nothing (`config/audit-changes.ts`: a row with no field, a search mirror), whoever reads;
 *   - for a role that does not see a price level or the cost figures, no change of such a field (its name read as a
 *     sort key: `purchasePrice`, `priceTiers`, `sellingPrice`…), no `lines` of a record whose lines carry a cost, no
 *     movement's own total (its lines' costs summed, FR-27.11.C.2), and no legacy price list of an article
 *     (`tagPrices`, `customPrices`, `categoryPrices`: "every other price");
 *   - and inside every value the same, at any depth: a create's values (`audit-create-values.ts`) hold whole records,
 *     so a cost can sit in an invoice's line, an order's supplier group or a receipt's product update. A key of a
 *     figure the role does not see goes, and a price trail (`priceExplanation`) names no level it does not see, as
 *     the document's own routes send it (FR-27.11.C.6); nor do the prices a movement's line kept (`prices`, owner
 *     2026-12-10), which a create entry of a movement booked in its own request holds (a revert's mirror, an import).
 * No grant: the system's own reader (the digest), which sees every figure.
 */

/** Records whose `lines` carry a cost (`unitCost`, `varianceCost`, an order's expected price). */
const COST_LINE_ENTITIES = new Set(['stock_movement', 'inventory_count', 'order', 'StockMovement', 'InventoryCount', 'Order'])
/** Records whose own total is their lines' costs summed. */
const COST_TOTAL_ENTITIES = new Set(['stock_movement', 'StockMovement'])
/** An article's legacy prices: the level of every other price. */
const OTHER_PRICE_FIELDS = new Set(['tagPrices', 'customPrices', 'categoryPrices'])

/** A field's first part: a change can name a path (`lines.5.unitCost`), and the rule of its head holds for all of it. */
const headOf = (field: string): string => field.split('.')[0] ?? field

/** The capabilities a field, or a key inside a value, takes to be read (a path: any of its parts, `capsOfSortKey`). */
function capsOfKey(key: string): CapabilityId[] {
  return OTHER_PRICE_FIELDS.has(headOf(key)) ? ['products.price:other'] : capsOfSortKey(key)
}
const seesKey = (grant: Grant, key: string) => capsOfKey(key).every(cap => seesLevel(grant, cap))

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** A movement line's kept prices (`config/movement-prices`): `{ level, price }` each. */
const isLevelPrices = (v: unknown): v is Array<{ level: string }> =>
  Array.isArray(v) && v.every(p => isPlain(p) && typeof p.level === 'string')

/** A value as the role may read it: no key of a figure it does not see, at any depth; each price trail by its levels. */
function visibleValue(grant: Grant, value: unknown, depth = 0): unknown {
  if (depth > 16) return null
  if (Array.isArray(value)) return value.map(v => visibleValue(grant, v, depth + 1))
  // A date, an id, a number: as stored.
  if (!isPlain(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value)) {
    if (key === 'priceExplanation' && Array.isArray(v)) out[key] = redactResolution(grant, { steps: v }).steps
    else if (key === 'prices' && isLevelPrices(v)) out[key] = v.filter(p => seesLevel(grant, capOfMovementPrice(p.level)))
    else if (seesKey(grant, key)) out[key] = visibleValue(grant, v, depth + 1)
  }
  return out
}

export function visibleChanges<C extends { field: string; oldValue?: unknown; newValue?: unknown }>(
  grant: Grant | null | undefined,
  entityType: string | undefined,
  changes: readonly C[] | null | undefined,
): C[] {
  const list = shownChanges(changes)
  if (!grant || seesEveryPrice(grant)) return list
  const costs = seesCosts(grant)
  const type = String(entityType)
  return list
    .filter(c => {
      const head = headOf(c.field)
      if (!costs && head === 'lines' && COST_LINE_ENTITIES.has(type)) return false
      if (!costs && COST_TOTAL_ENTITIES.has(type) && (MOVEMENT_TOTAL_FIELDS as readonly string[]).includes(head)) return false
      return seesKey(grant, c.field)
    })
    .map(c => ({ ...c, oldValue: visibleValue(grant, c.oldValue), newValue: visibleValue(grant, c.newValue) }))
}
