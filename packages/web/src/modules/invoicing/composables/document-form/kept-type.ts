import type { PendingChangeEntry } from 'ui-shared/stores/pending-changes.types'
import { DOCUMENT_CONFIGS } from './configs'

/**
 * #1793: the type of a document kept under Pending Changes (`invoice`, `credit_note`, `debit_note`), by its entry, or ''
 * when the entry is no document of this side. The entry names the form it was made in, so it knows even where its
 * address does not say: a credit note must never open as an invoice.
 */
export function keptDocumentType(entry: Pick<PendingChangeEntry, 'entityType'> | undefined, direction: 'incoming' | 'outgoing'): string {
  if (!entry) return ''
  return Object.values(DOCUMENT_CONFIGS).find(c => c.pendingEntityType === entry.entityType && c.direction === direction)?.apiType ?? ''
}
