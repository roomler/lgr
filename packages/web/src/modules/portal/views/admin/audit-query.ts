import { auditSearchTerms } from 'config/audit-search'

/**
 * The audit page's filters, and the list's query the server reads from them (`api/src/controllers/audit-log.controller.ts`,
 * 2026-12-09). Pure, so `unit/audit-query.test.ts` holds what the page sends without a browser.
 */

/** A person or a record picked in a search field: the id is what is sent, the label what the chip shows. */
export interface PickedItem {
  id: string
  label: string
}

export interface AuditFilters {
  modules: string[]
  entityTypes: string[]
  actions: string[]
  users: PickedItem[]
  entities: PickedItem[]
  /** Calendar dates (`YYYY-MM-DD`): whole days, From from its 00:00:00.000, To to its 23:59:59.999. */
  dateFrom: string
  dateTo: string
  /** Numbers or ids, separated by commas, semicolons or new lines (`config/audit-search.ts`). */
  numbers: string
}

export function emptyAuditFilters(): AuditFilters {
  return { modules: [], entityTypes: [], actions: [], users: [], entities: [], dateFrom: '', dateTo: '', numbers: '' }
}

/** A copy that editing the fields does not change: the filters the list shows until Filter is pressed again. */
export function copyAuditFilters(f: AuditFilters): AuditFilters {
  return { ...f, modules: [...f.modules], entityTypes: [...f.entityTypes], actions: [...f.actions], users: [...f.users], entities: [...f.entities] }
}

/** The page sizes the table offers. No "all": the trail of a busy org is far more than a page should hold. */
export const AUDIT_PAGE_SIZES = [10, 25, 50, 100] as const

/**
 * The list's query: the table's page (it counts from 1) as the server counts it (from 0), the page's size, and the
 * filters. A period's days are the person's: the browser's zone goes with the dates.
 */
export function auditListQuery(f: AuditFilters, page: number, size: number, timeZone?: string): Record<string, string | number> {
  const q: Record<string, string | number> = { page: Math.max(0, Math.floor(page) - 1), size }
  if (f.modules.length) q.modules = f.modules.join(',')
  if (f.entityTypes.length) q.entityTypes = f.entityTypes.join(',')
  if (f.actions.length) q.actions = f.actions.join(',')
  if (f.users.length) q.userIds = f.users.map(u => u.id).join(',')
  if (f.entities.length) q.entityIds = f.entities.map(e => e.id).join(',')
  if (f.dateFrom) q.dateFrom = f.dateFrom
  if (f.dateTo) q.dateTo = f.dateTo
  if ((f.dateFrom || f.dateTo) && timeZone) q.timeZone = timeZone
  const terms = auditSearchTerms(f.numbers)
  if (terms.length) q.numbers = terms.join('\n')
  return q
}

/** The person's time zone, as the browser has it; none when it cannot say. */
export function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}
