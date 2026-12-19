/**
 * Which warehouse a stock movement may name, by its type (#168).
 *
 * `confirmMovement` never reads `type`: it takes the quantity out of `fromWarehouseId` and puts it
 * into `toWarehouseId`. So a `dispatch` naming only a To warehouse ADDS stock, and a `receipt`
 * naming a From warehouse takes it out of one. The form made the first easy: a new movement starts
 * as a receipt with its To warehouse filled in, and changing the type left it there.
 *
 * Two types have one side only. A transfer takes goods OUT of a warehouse, so it names From, and To
 * as well unless the destination is untracked (the imports); To alone would add stock from nowhere.
 * An adjustment changes ONE warehouse: From writes goods off (the common case), To adds them, as a
 * count or a true-up does, or takes them away with a negative quantity (`movementQuantityRefusal`),
 * and naming both would take them out and put them straight back. A return
 * names whichever side it touches. A movement naming neither warehouse moves nothing and stays
 * allowed: the form asks, it does not refuse (`MovementFormView.vue`).
 *
 * An external warehouse (`config/external-warehouse`) keeps no stock here, so only a transfer names
 * one, as its other side: goods sent to another site, or arriving from it. The callers say which of
 * the two warehouses is external (`fromExternal`, `toExternal`); left out, neither is.
 *
 * Pure, so the form and the server cannot disagree. The server applies it at the doors a user comes
 * through (`movement.controller.ts`, `doc-import.controller.ts`), and ⚠ deliberately NOT inside
 * `confirmMovement`: see the note there.
 */

export type WarehouseSide = 'from' | 'to'

/** The side a movement of this type never names, or null when it may name either. */
export function unusedWarehouseSide(type: string | null | undefined): WarehouseSide | null {
  if (type === 'dispatch') return 'to'
  if (type === 'receipt') return 'from'
  return null
}

export interface MovementWarehouses {
  type?: string | null
  fromWarehouseId?: unknown
  toWarehouseId?: unknown
  /** The From warehouse is an external one. Absent: it is not. */
  fromExternal?: boolean | null
  /** The To warehouse is an external one. Absent: it is not. */
  toExternal?: boolean | null
}

export interface MovementWarehouseRefusal {
  code:
    | 'dispatch_with_to_warehouse'
    | 'receipt_with_from_warehouse'
    | 'transfer_without_from_warehouse'
    | 'adjustment_with_both_warehouses'
    | 'external_warehouse_not_transfer'
    | 'transfer_without_own_warehouse'
  message: string
}

/** Which sides of a movement name an external warehouse. A flag on a side that names none says nothing. */
export function externalSides(m: MovementWarehouses): { from: boolean; to: boolean } {
  return { from: !!(m.fromExternal && m.fromWarehouseId), to: !!(m.toExternal && m.toWarehouseId) }
}

/** Whether a movement of this type may name an external warehouse at all: only a transfer does. */
export function namesExternalWarehouses(type: string | null | undefined): boolean {
  return type === 'transfer'
}

/** Why these warehouses do not fit this type, or null when they do. */
export function movementWarehouseRefusal(m: MovementWarehouses): MovementWarehouseRefusal | null {
  // The external rules first: where an external warehouse is named, the answer speaks of it.
  const external = externalSides(m)
  if (external.from || external.to) {
    if (!namesExternalWarehouses(m.type)) {
      return {
        code: 'external_warehouse_not_transfer',
        message: 'An external warehouse keeps no stock here: it is named only on a transfer, as the other side.',
      }
    }
    const ownFrom = !!m.fromWarehouseId && !external.from
    const ownTo = !!m.toWarehouseId && !external.to
    if (!ownFrom && !ownTo) {
      return {
        code: 'transfer_without_own_warehouse',
        message: 'A transfer with an external warehouse moves the stock of your own warehouse: choose it as the other side.',
      }
    }
  }
  const unused = unusedWarehouseSide(m.type)
  if (unused === 'to' && m.toWarehouseId) {
    return {
      code: 'dispatch_with_to_warehouse',
      message: 'A dispatch takes goods out of a warehouse: choose it as the From warehouse and leave the To warehouse empty.',
    }
  }
  if (unused === 'from' && m.fromWarehouseId) {
    return {
      code: 'receipt_with_from_warehouse',
      message: 'A receipt brings goods into a warehouse: choose it as the To warehouse and leave the From warehouse empty.',
    }
  }
  if (m.type === 'transfer' && m.toWarehouseId && !m.fromWarehouseId) {
    return {
      code: 'transfer_without_from_warehouse',
      message: 'A transfer takes goods out of a warehouse: choose the From warehouse too. Goods arriving from outside are a receipt.',
    }
  }
  if (m.type === 'adjustment' && m.toWarehouseId && m.fromWarehouseId) {
    return {
      code: 'adjustment_with_both_warehouses',
      message: 'An adjustment changes one warehouse: choose the From warehouse to take goods out or the To warehouse to add them, not both. Goods moving between warehouses are a transfer.',
    }
  }
  return null
}

export interface MovementQuantities {
  type?: string | null
  fromWarehouseId?: unknown
  lines?: ReadonlyArray<{ quantity?: unknown; totalCost?: unknown }> | null
}

export interface MovementQuantityRefusal {
  code: 'negative_quantity_not_adjustment' | 'negative_quantity_write_off'
  message: string
}

/**
 * Owner, 2026-12-07: an adjustment INTO a warehouse (its To side) takes a signed quantity: a positive one adds to the
 * stock there, a negative one takes it away, as a stock count's adjustment always has (`inventory-count.controller`
 * books `variance` there, and `/confirm`'s own count reads the sign). Before, the API refused every negative quantity,
 * so the one way to reduce a warehouse was the From side, which nobody found: a reduction typed as positive quantities
 * into To doubled the stock it meant to cut.
 *
 * Nowhere else. Every other type moves goods the way its warehouses say, so a negative quantity there would move them
 * the other way under a type that says otherwise. And a write-off (an adjustment's From side) takes away what it
 * names: a negative one there would ADD, the very confusion this rule ends. A line's value (`totalCost`) carries its
 * quantity's sign, so it follows the same rule.
 */
export function movementQuantityRefusal(m: MovementQuantities): MovementQuantityRefusal | null {
  const negative = (m.lines ?? []).some((l) => Number(l?.quantity) < 0 || Number(l?.totalCost) < 0)
  if (!negative) return null
  if (m.type !== 'adjustment') {
    return {
      code: 'negative_quantity_not_adjustment',
      message: 'Only an adjustment takes a negative quantity: every other movement moves goods the way its warehouses say.',
    }
  }
  if (m.fromWarehouseId) {
    return {
      code: 'negative_quantity_write_off',
      message: 'A write-off (From warehouse) takes away the quantities it names: enter them as positive, or choose the To warehouse, where a negative quantity takes stock away.',
    }
  }
  return null
}

/**
 * A `return` that takes goods OUT of a warehouse (#1378). Its type says only that goods go back, not which way:
 * a customer's come back into To, and goods sent back to a supplier leave From, as does the revert of a receipt
 * (`movement-revert.service#reversalShape` books one naming From alone). The stock engine reads the sides alone, so
 * every reader that signs a movement does too: naming From and no To, it is goods out. Any other return (To, or
 * both sides) stays goods in, as these readers have always read it.
 */
export function returnLeavesWarehouse(m: { type?: unknown; fromWarehouseId?: unknown; toWarehouseId?: unknown }): boolean {
  return m.type === 'return' && !!m.fromWarehouseId && !m.toWarehouseId
}
