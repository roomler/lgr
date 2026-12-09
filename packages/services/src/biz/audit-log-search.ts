import { Invoice } from 'db/models'
import type { LookupMatch } from 'config/document-lookup'
import { isRecordId } from 'config/audit-search'
import type { AccessCaller } from './access/evaluate.js'
import { invoiceKind, resolveDocumentNumbers } from './document-lookup.service.js'

/**
 * The audit page (2026-12-09): what its list needs beyond the trail, which `audit-log.service.ts` reads.
 *
 * - The records a search's numbers name, by the top bar's resolver (`document-lookup.service.ts`): only a document
 *   this caller may open, as there.
 * - Which document an entry about an invoice is (`doc`): the page opens it where the top bar would
 *   (`ui-shell/document-route.ts`), a till receipt on its journal page, a bill in the purchase form.
 *
 * Kept apart from the audit service, which much of the app writes through: the resolver reads the cash register's
 * journal, and the journal's own imports write audit entries.
 */

/** The ids of the records the terms name, for this caller. */
export async function recordIdsOfNumbers(orgId: string, user: AccessCaller | null | undefined, terms: readonly string[]): Promise<string[]> {
  const matches = await resolveDocumentNumbers(orgId, user, terms)
  return [...new Set(matches.map(m => m.id))]
}

/** The entity types whose `entityId` is an invoice's: the document's own entries and the till's. */
const INVOICE_ENTITY_TYPES: ReadonlySet<string> = new Set(['invoice', 'pos_transaction'])

/** What a document an entry names is: enough for the page to open it where the top bar does. */
export type DocumentKind = Pick<LookupMatch, 'family' | 'type' | 'origin'>

/**
 * The entries, those about an invoice with what that invoice is (`doc`), read once for the page. An entry whose
 * document is gone, or is a till sale still in the till's own store, has none: the page links it by its type.
 */
export async function withDocumentKinds<E extends { entityType: string; entityId: string }>(orgId: string, entries: E[]): Promise<Array<E & { doc?: DocumentKind }>> {
  const ids = [...new Set(entries.filter(e => INVOICE_ENTITY_TYPES.has(e.entityType) && isRecordId(e.entityId)).map(e => e.entityId))]
  if (!ids.length) return entries
  const docs = await Invoice.find({ orgId, _id: { $in: ids } }, { type: 1, direction: 1, 'register.origin': 1, tags: 1, reference: 1 })
    .lean<Array<Record<string, unknown>>>().exec()
  const kinds = new Map(docs.map(d => [String(d._id), invoiceKind(d)]))
  return entries.map(e => {
    const kind = INVOICE_ENTITY_TYPES.has(e.entityType) ? kinds.get(e.entityId) : undefined
    return kind ? { ...e, doc: kind } : e
  })
}
