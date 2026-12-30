/**
 * FR-32.23 (#797): what the supplier order form (`OrderFormView`, ORDO) and the customer order form
 * (`InternalOrderFormView`, ORDI) do the same way, as plain functions. The state they share is `useOrderFormBase`.
 */
import { cursorWherePickLeft } from 'ui-shared/composables/pick-cursor'

/** The `t` of vue-i18n, as these helpers call it. */
export type Translate = (key: string, params?: Record<string, unknown>) => string

/** Which pool of contacts a field searches: the suppliers, or everyone (the clients). */
export type ContactPool = 'supplier' | 'client'

/** The colour of a reservation's status, on the tree and on the Reservations card of both forms. */
export function resStatusColor(status: string): string {
  return status === 'active' ? 'primary' : status === 'fulfilled' ? 'success' : 'error'
}

/** A contact's name as the forms show it: the company, else the person. */
export function contactName(c: any): string {
  return c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ')
}

/**
 * FR-28.28: several articles at once. The first goes on the line the dialog was opened from, as one pick would; each
 * of the others on the next free line of the same list, through the line's own after-pick logic (`take`).
 */
export function fillPickedLines<L extends { productId?: string; description: string }>(
  lines: L[],
  from: number,
  picked: any[],
  blank: () => L,
  take: (line: L, product: any) => void,
): void {
  let li = from
  picked.forEach((p, i) => {
    if (i > 0) {
      li += 1
      const next = lines[li]
      if (!next || next.productId || next.description) lines.splice(li, 0, blank())
    }
    const line = lines[li]
    if (!line) return
    take(line, p)
  })
}

/** The status pipeline over the form's title: four steps, the one the order is at, and a cancelled order in red. */
export function orderStatusDef(steps: string[], current: string, status: string) {
  return {
    steps: steps.map((s) => `invoicing.status.${s}`),
    current: `invoicing.status.${current}`,
    colors: status === 'cancelled' ? { [`invoicing.status.cancelled`]: 'error' } : undefined,
  }
}

/**
 * FR-28.27: after a pick the cursor goes to the line's quantity, deferred past the article search closing (and a
 * picker dialog handing focus back). Only while the cursor is still where the pick left it (`ui-shared`
 * `pick-cursor.ts`): on this line's row (its search field or Details button), nowhere, or in Details while it leaves
 * (#974). A user who has already moved on to another field, the next blank line's search among them, keeps it (#995).
 * The quantity field says which line it belongs to (`data-line-qty`): `lineId` names it when the timer runs, inside
 * `root`; its row is the line's.
 */
export function focusQuantityAfterPick(lineId: () => string | null, root: () => ParentNode | null | undefined): void {
  if (typeof document === 'undefined') return
  setTimeout(() => {
    const id = lineId()
    if (!id) return
    const input = root()?.querySelector<HTMLInputElement>(`[data-line-qty="${CSS.escape(id)}"] input`)
    if (!input || input.disabled || input.readOnly) return
    const row = input.closest('tr')
    if (!cursorWherePickLeft(document.activeElement, document.body, (el) => !!row?.contains(el))) return
    input.focus()
    try { input.select() } catch { /* a number input may refuse select() */ }
  }, 200)
}

/** FR-33.21: the cursor to that line's quantity now, from wherever a scan left it. */
export function focusLineQuantityNow(lineId: string, root: ParentNode | null | undefined): void {
  const input = root?.querySelector<HTMLInputElement>(`[data-line-qty="${CSS.escape(lineId)}"] input`)
  if (!input || input.disabled || input.readOnly) return
  input.focus()
  input.select()
}
