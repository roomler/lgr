/**
 * The audit page's search by numbers (2026-12-09): one or more document numbers or record ids, typed or pasted,
 * separated by commas, semicolons, tabs or new lines (`CSR-2026-00042; SM-2026-01234`).
 *
 * `GET /api/org/:orgId/audit-logs?numbers=…` (`api/src/controllers/audit-log.controller.ts`) finds an entry by its
 * `entityName` in any case, by its `entityId` when a term is an id, and by the record a number names (the top bar's
 * resolver, `services/biz/document-lookup.service.ts`). The page (`web/…/admin/AuditLogView.vue`) counts the terms as
 * the server parses them, so it can say "too many" before asking.
 *
 * Import-pure: the server and the browser read the same rules.
 */

import { LOOKUP_MAX_LENGTH } from './document-lookup'

/** At most this many terms in one search: a pasted column of a hundred numbers, never a whole register. */
export const AUDIT_SEARCH_MAX_TERMS = 100

/**
 * A term longer than this is cut: the top bar's limit on a number, which every number the app writes is far shorter
 * than. It also keeps the one pattern the terms make (`^(?:a|b|…)$`) well inside what the database compiles.
 */
export const AUDIT_SEARCH_MAX_LENGTH = LOOKUP_MAX_LENGTH

/** What separates the terms. A space does not: a name may hold one („Болт М8"). */
const SEPARATORS = /[,;\t\r\n]+/

/** The terms of a search: trimmed, without empty ones, each once whatever its case, in the order given. */
export function auditSearchTerms(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(SEPARATORS)) {
    const term = part.trim().slice(0, AUDIT_SEARCH_MAX_LENGTH).trim()
    if (!term) continue
    const key = term.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
  }
  return out
}

/** A term that is a record's id (an ObjectId's 24 hex digits): an entry is found by its `entityId` too. */
export function isRecordId(term: string): boolean {
  return /^[0-9a-f]{24}$/i.test(term)
}
