import { UNDELIVERABLE_STATUSES } from 'config/deliveries'
import type { DeliverableLine } from '../api/deliveries'

/**
 * FR-35: the pure rules of what a new delivery hands over, import-pure so `unit/delivery-lines.test.ts` holds them
 * (`./deliveries` re-exports them beside the screens' composables).
 */

/** R4, the owner's default: every line at all it still has to deliver. */
export function allRemaining(lines: ReadonlyArray<DeliverableLine>): Record<string, number> {
  return Object.fromEntries(lines.filter(l => l.remaining > 0).map(l => [l.lineId, l.remaining]))
}

/** The lines a delivery body names: those with a quantity above zero. */
export function chosenLines(lines: ReadonlyArray<DeliverableLine>, quantities: Record<string, number>): Array<{ lineId: string; quantity: number }> {
  return lines
    .map(l => ({ lineId: l.lineId, quantity: Number(quantities[l.lineId]) || 0 }))
    .filter(l => l.quantity > 0)
}

/** Whether a choice asks more of a line than it has left (the server refuses it as `over_delivered`). */
export function overRemaining(lines: ReadonlyArray<DeliverableLine>, quantities: Record<string, number>): boolean {
  return lines.some(l => (Number(quantities[l.lineId]) || 0) > l.remaining)
}

/**
 * Whether a print may make a delivery: one that issues the document („Издай и печатай"), or a print of a stored
 * document that is issued and not reversed. A draft printed as it stands, or a voided document, would print and then
 * be refused (422 `not_issued`, `document_voided`).
 */
export function printDeliverable(o: { issuing: boolean; stored: boolean; status: string | null | undefined }): boolean {
  if (o.issuing) return true
  return o.stored && !!o.status && !(UNDELIVERABLE_STATUSES as readonly string[]).includes(o.status)
}

/**
 * What a print's new delivery hands over, read against the document's lines as they are now: the quantities chosen
 * (null: all that remains). Refused before anything prints: `nothing`, no line with a quantity (or nothing remains);
 * `over`, a line asked more than it has left.
 */
export function planPrintDelivery(
  lines: ReadonlyArray<DeliverableLine>,
  quantities: Record<string, number> | null,
): { lines: Array<{ lineId: string; quantity: number }> } | { refused: 'nothing' | 'over' } {
  const asked = quantities ?? allRemaining(lines)
  if (overRemaining(lines, asked)) return { refused: 'over' }
  const chosen = chosenLines(lines, asked)
  return chosen.length ? { lines: chosen } : { refused: 'nothing' }
}
