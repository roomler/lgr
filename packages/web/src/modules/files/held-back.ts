import { warningKey } from 'ui-shared/composables/docWarningText'
import type { BookedNotice } from './components/BookedNotices.vue'

interface ReviewRow { docFileId: string; docNumber?: string; warnings?: string[] | null }

/**
 * #1828: of the files that are ticked, those that are sent, and those held back: the ones that lost to a booking which a person voided
 * or changed since (#1818). Nothing of that stands, so the server books them; but their goods may have come in by another way, and the
 * header's box ticks them with the rest. Each is named until „Allow duplicates" is ticked, as every other question of the review asks.
 */
export function heldBack(rows: ReviewRow[], ticked: Iterable<string>, allowDuplicate: boolean, t: (key: string) => string): { sent: string[]; held: BookedNotice[] } {
  const asks = new Set(allowDuplicate ? [] : rows.filter(r => r.warnings?.some(w => /^replacedSince/.test(warningKey(w)?.key ?? ''))).map(r => r.docFileId))
  const all = [...ticked]
  return {
    sent: all.filter(id => !asks.has(id)),
    held: rows.filter(r => asks.has(r.docFileId) && all.includes(r.docFileId)).map(r => ({ number: r.docNumber || '—', error: t('files.review.allowToImport'), warnings: [] })),
  }
}
