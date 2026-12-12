import type { Model } from 'mongoose'
import {
  Account, CashOrder, Employee, InventoryCount, Invoice, JournalEntry, PaymentOrder, PayrollRun, POSSession, Product, Warehouse,
} from 'db/models'
import { lookupNumber, lookupSpellings, type LookupMatch } from 'config/document-lookup'
import { isRecordId } from 'config/audit-search'
import type { AccessCaller } from './access/evaluate.js'
import { invoiceKind, resolveDocumentNumbers } from './document-lookup.service.js'
import { auditReadScope } from './route-permission.js'

/**
 * The audit page (2026-12-09): what its list needs beyond the trail, which `audit-log.service.ts` reads.
 *
 * - The records a search's numbers name: documents by the top bar's resolver (`document-lookup.service.ts`), only
 *   one this caller may open, as there; and any other record by its number or code (`RECORD_NUMBERS`).
 * - Which document an entry about an invoice is (`doc`): the page opens it where the top bar would
 *   (`ui-shell/document-route.ts`), a till receipt on its journal page, a bill in the purchase form.
 *
 * Kept apart from the audit service, which much of the app writes through: the resolver reads the cash register's
 * journal, and the journal's own imports write audit entries.
 */

/**
 * The records besides documents the search by numbers finds by a number or a code (owner, 2026-12-10), each by the
 * field it is kept in. Every one has an `{ orgId, <field> }` index, so a model costs one exact `$in` over a few keys.
 * A payroll run has no number: its entries name it by its name. ⚠ Only ids are read: an employee's entries name
 * nothing of theirs (FR-25 §3.11), and nothing here may either.
 */
const RECORD_NUMBERS: ReadonlyArray<readonly [Model<any>, string]> = [
  [Product, 'sku'],
  [Warehouse, 'code'],
  [Employee, 'employeeNumber'],
  [JournalEntry, 'entryNumber'],
  [Account, 'code'],
  [PaymentOrder, 'orderNumber'],
  [CashOrder, 'orderNumber'],
  [PayrollRun, 'name'],
  [InventoryCount, 'countNumber'],
  [POSSession, 'sessionNumber'],
]

/**
 * The ids of the records the terms name, for this caller: the documents it may open, and, when it reads the whole
 * trail (the page's `audit-log.view`), any record of `RECORD_NUMBERS`. A term matches exactly, as typed or in capitals
 * (`lookupSpellings`); every read is in the org and they all run at once.
 */
export async function recordIdsOfNumbers(orgId: string, user: AccessCaller | null | undefined, terms: readonly string[]): Promise<string[]> {
  const spellings = [...new Set(terms.map(lookupNumber).filter(Boolean).flatMap(lookupSpellings))]
  // A record's history panel (one record, read in its module) never resolves a number to another kind of record.
  const records = spellings.length && auditReadScope(user) === 'all'
    ? RECORD_NUMBERS.map(([model, field]) => model.find({ orgId, [field]: { $in: spellings } }, { _id: 1 }).lean<Array<{ _id: unknown }>>().exec())
    : []
  const [documents, found] = await Promise.all([resolveDocumentNumbers(orgId, user, terms), Promise.all(records)])
  return [...new Set([...documents.map(m => m.id), ...found.flat().map(r => String(r._id))])]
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
