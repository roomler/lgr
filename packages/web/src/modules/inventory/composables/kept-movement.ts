import type { PendingChangeEntry } from 'ui-shared/stores/pending-changes.types'
import type { StockMovementDetail } from '../api/movements'

/**
 * #1801: a movement's unsaved edit, kept under Pending Changes and opened again after the movement may have changed. Pure:
 * `useBookedEdit` holds the page's side of it, `MovementKeptAlert` says it, and `unit/kept-movement.test.ts` holds it.
 */

/** What a kept edit says of the movement it was made on (`PendingChangeEntry.record`). */
export interface KeptOn { status?: string; revision?: number; editing?: boolean }

/** How a kept edit stands to the movement as it is now. */
export interface KeptStanding {
  /** The movement was changed after the edit was made: by another edit, or a draft was completed. */
  changed: boolean
  /** The revision a save names: the one the edit was made at, never the one just read. */
  revision: number
  /** The page opens in editing: what is kept is a booked movement's edit, and may still be made. */
  editing: boolean
}

/** No revision a movement ever has: a save that names it is refused (`movement_changed`). */
const NO_REVISION = -1

/**
 * `editable`: this person may edit the completed movement (`editsBooked`). An entry from before #1801 says nothing of the
 * movement: one edited since it was booked may have been changed after it (never told by this computer's clock, #1815), and
 * it opens in editing.
 */
export function keptStanding(
  entry: Pick<PendingChangeEntry, 'record'>, now: Pick<StockMovementDetail, 'status' | 'revision' | 'editedAt'>, editable: boolean,
): KeptStanding {
  const revision = now.revision ?? 0
  const on = entry.record as KeptOn | undefined
  if (now.status !== 'completed') return { changed: !!on?.status && on.status !== now.status, revision, editing: false }
  const wasBooked = on?.status === 'completed'
  const changed = on ? !wasBooked || on.revision !== revision : !!now.editedAt
  return {
    changed,
    revision: !changed ? revision : wasBooked ? on?.revision ?? NO_REVISION : NO_REVISION,
    // Its partner alone is changed without Edit (`movesParty`): such an entry comes back as it was left.
    editing: editable && !(wasBooked && !on?.editing),
  }
}

/** The movement's own values, as the form holds them and as it is stored. */
export interface MovementValues {
  date?: string
  fromWarehouseId?: string | null
  toWarehouseId?: string | null
  contactId?: string | null
  notes?: string
  lines: ReadonlyArray<{ productId?: string; productName?: string; quantity?: number; unitCost?: number | null }>
}

/** The stored movement's values, an external side named as the form names it, its date the day the form loads (`useOrgDay().dayOf`). */
export function storedValues(m: StockMovementDetail, dayOf: (date: unknown) => string): MovementValues {
  return {
    date: dayOf(m.date), notes: m.notes, contactId: m.contactId, lines: m.lines ?? [],
    fromWarehouseId: m.fromWarehouseId || m.externalFromWarehouseId, toWarehouseId: m.toWarehouseId || m.externalToWarehouseId,
  }
}

/** One value that differs: `field` names it, `name` is the article of a line; `null` where a side has no such line. */
export interface Difference {
  field: 'date' | 'from' | 'to' | 'partner' | 'notes' | 'quantity' | 'cost'
  name?: string
  mine: string | number | null
  now: string | number | null
}

/** Where the person's edit and the stored movement differ, field by field and line by line (an article's own, in order). */
export function movementDifferences(mine: MovementValues, now: MovementValues, opts: { costs: boolean }): Difference[] {
  const out: Difference[] = []
  const put = (field: Difference['field'], a: string | null | undefined, b: string | null | undefined) => {
    if ((a || '') !== (b || '')) out.push({ field, mine: a || '', now: b || '' })
  }
  put('date', mine.date?.slice(0, 10), now.date?.slice(0, 10))
  put('from', mine.fromWarehouseId, now.fromWarehouseId)
  put('to', mine.toWarehouseId, now.toWarehouseId)
  put('partner', mine.contactId, now.contactId)
  put('notes', mine.notes?.trim(), now.notes?.trim())
  const left = now.lines.filter((l) => l.productId)
  for (const line of mine.lines) {
    if (!line.productId) continue
    const at = left.findIndex((l) => l.productId === line.productId)
    const stored = at < 0 ? undefined : left.splice(at, 1)[0]
    const name = line.productName || stored?.productName || ''
    if (!stored || Number(line.quantity) !== Number(stored.quantity)) out.push({ field: 'quantity', name, mine: Number(line.quantity) || 0, now: stored ? Number(stored.quantity) || 0 : null })
    if (opts.costs && stored && line.unitCost != null && stored.unitCost != null && Number(line.unitCost) !== Number(stored.unitCost)) {
      out.push({ field: 'cost', name, mine: Number(line.unitCost), now: Number(stored.unitCost) })
    }
  }
  for (const l of left) out.push({ field: 'quantity', name: l.productName || '', mine: null, now: Number(l.quantity) || 0 })
  return out
}
