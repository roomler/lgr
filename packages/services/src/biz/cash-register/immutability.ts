/**
 * FR-21.11 (D-8) — a cash-register document with a fiscal identity is never edited, deleted or
 * voided; it is corrected by a storno.
 *
 * A POS transaction has always been immutable, but only because no route could change it. As a
 * document in `invoices` it sits behind routes that can — `PUT /invoices/:id` edits any document
 * in any status (commit 1429c0a) — so they refuse it here, from R1 on: before any such document
 * exists, so that a rollback from R2 to R1 still protects the ones R2 wrote.
 *
 * What it covers: a till sale or storno (`register.origin: 'pos'`), every `cash_storno`, every
 * `payment_receipt` and `payment_storno` (FR-23), and any sale a storno has claimed or reversed
 * (`register.stornoState: 'partial'` or `'full'`). Other back-office and imported cash sales keep today's rules;
 * FR-20.51 owns those.
 *
 * One thing of them does change: the party (`contactId`). The slip prints no contact and SUPTO reads none from it, so
 * what was printed and what is exported stay as they were; only whom our record says it was for moves, each change
 * audit-logged.
 * - A till sale, a back-office sale joined to a session and a stornoed sale take a new party by themselves (#1391,
 *   owner 2026-12-19): a `PUT /invoices/:id` whose body is the party alone (`contactId`, and `billingAddress` beside it:
 *   `document/party-change.ts#isPartyOnlyBody`) goes through `changeDocumentParty`, which carries it to the sale's
 *   movement, its stornos and its invoices (`partyMovesAlone`). Any other field in the body is still refused.
 * - A `cash_storno`, a `payment_receipt` and a `payment_storno` never move by themselves, a party-only body included:
 *   each follows its document (owner, 2026-12-08: a receipt by `document/movement-party.ts#carryPartyToReceipts`; a
 *   till storno by its sale, `changeDocumentParty`).
 *
 * ⚠ A back-office sale can be stornoed from the journal since R2. Its storno already returned the
 * goods and counts its total negative, so a void (which reverses the dispatch) or a delete on top
 * would reverse the sale a second time.
 *
 * Import-pure.
 */

export const REGISTER_DOCUMENT_IMMUTABLE = {
  code: 'register_document_immutable',
  message: 'This cash-register document cannot be edited, deleted or voided. Correct it with a storno.',
} as const

export function isImmutableRegisterDocument(
  doc: { type?: string; register?: { origin?: string; stornoState?: string } } | null | undefined,
): boolean {
  return !!doc && (doc.type === 'cash_storno' || doc.type === 'payment_receipt' || doc.type === 'payment_storno' || doc.register?.origin === 'pos' || doc.register?.stornoState === 'full' || doc.register?.stornoState === 'partial')
}

/** An immutable register document that still takes a new party by itself (#1391): a sale, never what follows one. */
export function partyMovesAlone(doc: { type?: string } | null | undefined): boolean {
  return !!doc && doc.type !== 'cash_storno' && doc.type !== 'payment_receipt' && doc.type !== 'payment_storno'
}
