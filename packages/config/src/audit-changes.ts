/**
 * Which stored changes of an audit entry say something to a reader (2026-12-09). Import-pure: the server reads the trail
 * through it (`services/biz/audit-visible.ts`) and the audit page shows a change by it, so an entry stored before
 * either knew it reads clean as well.
 *
 * - A change with no field says nothing. Thousands of entries written until mid-November 2026 (an invoice's `send`,
 *   an order's `convert`…) hold changes stored as `[{ _id }]`: their values were lost when they were written. Such a
 *   row is absent, and an entry left with none has no changes.
 * - A search mirror (`nameLower`, `taxIdLower`, `searchLower`…) is the lowered copy of a field the entry already
 *   names: never shown, whatever the action.
 */

/** A search mirror: a field name ending in `Lower` after a lowercase letter or digit (`companyNameLower`). */
export function isSearchMirror(field: string): boolean {
  const last = field.split('.').pop() ?? ''
  return /[a-z0-9]Lower$/.test(last)
}

/** Whether a stored change is shown: it names a field, and that field is no search mirror. */
export function isShownChange(change: unknown): boolean {
  const field = (change as { field?: unknown } | null | undefined)?.field
  return typeof field === 'string' && field.trim() !== '' && !isSearchMirror(field)
}

/** The changes a reader is shown, in their order. */
export function shownChanges<C>(changes: readonly C[] | null | undefined): C[] {
  return Array.isArray(changes) ? changes.filter(isShownChange) : []
}
