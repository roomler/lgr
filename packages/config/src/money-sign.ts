/**
 * Which way a document's money goes: one rule for everything that ADDS documents up (#447) and for everything that
 * SHOWS one (#1340). Import-pure: the API, the services, the reports and the web app read the same table.
 *
 * A credit note and a till storno are stored with positive amounts, and both take money back: a note from what its
 * invoice owes or was paid, a storno from its sale (FR-21.9, FR-23 R2). Summed as they are stored, a sale of 24 with a
 * note of 12 reads 36. The digest's KPIs and sales history had learned that; the contact's open balance, the invoice
 * summary's outstanding, the list export and the digest's documents had not, and disagreed with them on any day with a
 * note.
 *
 * A debit note adds, like the invoice it corrects. A payment's receipt and a refund's storno are money their own
 * documents already count, and every reader here leaves them out before summing.
 *
 * Owner, 2026-12-17 (#1340): a credit note is money out, on the sales side and the purchase side alike, so wherever a
 * note's amounts are shown (the lists and their cards, its form, its PDF and its sheet) they carry the minus;
 * a debit note's are shown as they are, like an invoice's. Storage does not change: every amount stays positive, and
 * the sign is put on where the figure is shown (`shownAmount`). ⚠ A figure a reader has already signed for a sum (the
 * list export's rows, the contact ledger's lines, the reports) is never signed again.
 */
export const NEGATIVE_MONEY_TYPES: readonly string[] = ['credit_note', 'cash_storno']

/** +1 or -1: what a document's stored amount counts for in a sum, and the sign it is shown with. */
export function moneySign(type: string | undefined | null): 1 | -1 {
  return type && NEGATIVE_MONEY_TYPES.includes(type) ? -1 : 1
}

/**
 * One of a document's stored amounts as a person reads it (#1340): a credit note's with a minus, every other as it is
 * stored. Never `-0`, which a formatter prints as „-0,00".
 */
export function shownAmount(type: string | undefined | null, amount: number): number {
  const shown = moneySign(type) * amount
  return shown === 0 ? 0 : shown
}

/** The same rule inside an aggregation: `field` (an expression such as `'$total'`) with its sign. */
export function signedAmount(field: unknown): Record<string, unknown> {
  return { $cond: [{ $in: ['$type', [...NEGATIVE_MONEY_TYPES]] }, { $multiply: [field, -1] }, field] }
}
