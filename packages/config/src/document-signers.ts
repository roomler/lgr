/**
 * Who a document names beside its signature lines (owner, 2026-12-07).
 *
 * „Съставил" (prepared by) is the person who made the document: the user who CREATED it (`createdBy`), by the name
 * they carry NOW, read when the document is shown or printed, so a renamed person's old documents carry the new name.
 * A document that came from the previous system carries the name it was made under there (`preparedBy`, free text,
 * which only an import writes), and that text stands: it names who made it there.
 *
 * On a document we RECEIVE (a supplier's bill, `direction: 'incoming'`), the supplier prepared it and we received it:
 * „Получил" / „Приел" (received by) is the user who entered it, and the preparer is whatever the document itself said.
 * On one we issue, the receiver is the customer, who signs by hand: nothing is printed there.
 *
 * Import-pure: the printed forms (`api/src/invoicing/lib/invoice-pdf.ts`, the companion documents, the stock receipt)
 * and the form's signature footer read the same rule.
 */

export interface DocumentSigners {
  /** „Съставил": printed beside the preparer's signature line. Empty when there is nobody to name. */
  preparedBy: string
  /** „Получил" / „Приел": printed beside the receiver's line on a document we received, else empty. */
  receivedBy: string
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** A person as a document names them: first and last name. Empty when the record has neither. */
export function personName(person: { firstName?: unknown; lastName?: unknown } | null | undefined): string {
  return [text(person?.firstName), text(person?.lastName)].filter(Boolean).join(' ')
}

/**
 * The names a document prints beside its signature lines: `creatorName` is its creator's name as it stands now
 * (empty when the creator is gone), `doc.preparedBy` the text an import carried in.
 */
export function documentSigners(
  doc: { direction?: unknown; preparedBy?: unknown } | null | undefined,
  creatorName: unknown,
): DocumentSigners {
  const imported = text(doc?.preparedBy)
  const creator = text(creatorName)
  if (doc?.direction === 'incoming') return { preparedBy: imported, receivedBy: creator }
  return { preparedBy: imported || creator, receivedBy: '' }
}
