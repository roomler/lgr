import { inDeliveryScope } from 'config/deliveries'
import { linesForEdit, refreshDeliveryStateNow } from '../deliveries/delivery.service.js'
import { cashSaleLineAmounts } from 'config/line-amounts'
import { documentRoundsLines } from 'config/line-rounding'
import { articlesAsStored, lineRuleRefusal } from './line-rules.js'
import { Invoice } from 'db/models'
import { getRepos } from '../../context.js'
import { grantOf } from '../access/evaluate.js'
import { keepStoredTrails } from '../access/price-trails.js'
import { keepUnstatedPrices } from '../invoicing.service.js'
import { createAuditEntry, diffChanges } from '../audit-log.service.js'
import { CashSaleInvoiceError, checkInvoiceForCashSaleEdit, liveInvoiceNumbersFor } from '../cash-sale-invoice.service.js'
import { settleWithin, settlesOnIssue, withEntryUndo, type Settled } from '../cash-settlement.service.js'
import { isImmutableRegisterDocument, partyMovesAlone, REGISTER_DOCUMENT_IMMUTABLE } from '../cash-register/immutability.js'
import { DOCUMENT_CHANGED, DOCUMENT_CLAIMED, freezeRefusal, owedByMovingToDelivery } from '../cash-register/payment-receipt.service.js'
import { movesPrintedMoney } from '../cash-register/receipt-lines.js'
import { originOf } from '../cash-register/register.service.js'
import { DispatchInvoiceError, checkLinkedInvoiceEdit, isDispatchLinked } from '../dispatch-invoice.service.js'
import { editedAmounts, leavesDiscountOut } from '../document-amounts.js'
import { InvoiceWriteLost, updateInvoiceWithProductUpdates } from '../invoice-with-update.service.js'
import { retakeDocumentPrices } from '../movement-prices.service.js'
import { dueFollowsTotal, heldOn, isBeingVoided, issueLeaseFree, notBeingVoided, unclaimedDraft } from '../invoice-payment.js'
import { GRValidationError } from '../product-update.service.js'
import { ReceiptBillError, checkLinkedBillEdit, isReceiptLinked } from '../receipt-bill.service.js'
import { syncOrderForInvoice } from '../reservation.service.js'
import { typedPriceRefusal, withArticleUnits } from '../sales-lines.js'
import { ISSUE_IN_PROGRESS, draftTaken, receiptPrinting, ruleSettles } from './document-claims.js'
import { inactivePartyRefusal } from '../inactive-contact.js'
import { dateLeavesNumberYear } from '../number-year-lock.js'
import { isPendingNumber } from '../cash-register/pending-number.js'
import { logger } from '../../logger/logger.js'
import { carryDocumentParty } from './movement-party.js'
import { documentStockRefusal, editBelowZero, editEntryRefusal, followDocumentStock, recostDueOf, recostMark } from './document-stock.js'
import { correctsAnother, foreignCurrencyRefusal, orderLinkRefusal, round2, validateRelatedInvoiceRef, validateReservationLineRefs } from './document-checks.js'
import { changeDocumentParty, givenAddress, isPartyOnlyBody } from './party-change.js'
import { refuse, Refused } from './refused.js'

/**
 * FR-32.21 (#797): updating a document, `PUT /invoices/:id`. Moved whole from the route: what an edit may change, the
 * write that holds against a receipt, a payment, an issue or a void under way, and what follows it (the order, the
 * cash rule, what is due).
 */
export interface UpdateRequest {
  orgId: string
  id: string
  user: any
  /** The body as the route's schema took it. Rewritten here as the route rewrote it. */
  body: any
  /**
   * FR-23: what a request that died left on this document (a receipt whose request died), finished before an edit
   * that moves printed money is refused for it. The till's (`api/src/invoicing` `finishInterruptedDocuments`): it reaches
   * the device, which `services` does not.
   */
  finishInterrupted: () => Promise<unknown>
}

/**
 * #1784: the edit comes from a page that does not know the document's discount, and would raise what is owed. In two
 * languages: such a page was loaded before this code, so it has no words of its own and shows these.
 */
const DISCOUNT_LEFT_OUT = {
  code: 'discount_left_out',
  message: 'This document has a discount and the page did not send it, so nothing was saved. Reload the page and save again. / '
    + 'Документът има отстъпка, а страницата не я изпрати, затова нищо не е записано. Презаредете страницата и запишете отново.',
}

/** Update a document. The answer is `{ invoice }`, or a `Refused` with the route's status and body. */
export async function updateDocument(req: UpdateRequest): Promise<unknown> {
  const { orgId, id, user, body } = req
  const r = getRepos()
  const takeBelowZero = body.takeBelowZero === true
  delete body.takeBelowZero

  // Sanitize empty string IDs to undefined
  if (!body.contactId) body.contactId = undefined
  articlesAsStored(body.lines)

  const existing: any = await r.invoices.findOne({ id, orgId })
  if (!existing) return refuse(404, { message: 'Invoice not found' })
  // FR-21.11: a till document or a storno is corrected by a storno, never edited. Its party alone moves (#1391): a sale
  // takes a body that is the party and nothing else, and carries it to what it made; a storno or a receipt follows.
  // A new `billingAddress` with the same contact is written on the sale alone; `{}` is no address.
  if (isImmutableRegisterDocument(existing)) {
    if (!partyMovesAlone(existing) || !isPartyOnlyBody(body)) return refuse(409, { ...REGISTER_DOCUMENT_IMMUTABLE })
    const moved = await changeDocumentParty(orgId, id, body.contactId, user.id, { billingAddress: givenAddress(body.billingAddress) })
    if (moved instanceof Refused) return moved
    return { invoice: await r.invoices.findOne({ id, orgId }) }
  }
  // #1402: an issued document's date stays in its number's year (`number-year-lock.ts`). A draft holds no number yet;
  // a proforma or an offer is no tax document, and an incoming one's date is its supplier's, so neither is held.
  if (existing.status !== 'draft' && !isPendingNumber(existing.invoiceNumber) && existing.direction !== 'incoming' && existing.type !== 'proforma' && existing.type !== 'offer') {
    const leaves = await dateLeavesNumberYear(orgId, existing.invoiceNumber, existing.issueDate, body.issueDate)
    if (leaves) return refuse(422, leaves)
  }
  // FR-26.6: the order links it has are kept; without `orders` none is added or changed.
  const unlinked = orderLinkRefusal(user, body, existing)
  if (unlinked) return refuse(403, unlinked)
  // Credit/debit notes must keep a valid related-invoice reference. Validate the
  // EFFECTIVE values (body wins, existing fills the gaps) so a partial PUT can't
  // silently clear or corrupt the link. Before the lines (#1485): a note of an invoice voided since is told that, not
  // that the lines it took from it name no article.
  const relErr = await validateRelatedInvoiceRef(orgId, {
    type: existing.type,
    direction: existing.direction,
    contactId: body.contactId !== undefined ? body.contactId : existing.contactId,
    relatedInvoiceId: body.relatedInvoiceId !== undefined ? body.relatedInvoiceId : existing.relatedInvoiceId,
  })
  if (relErr) return refuse(422, { message: relErr })

  // #1485: a line at quantity 0 or unit price 0, or without an article where the org allows none, is refused on a
  // document we issue (`./line-rules`); an invoice for a cash sale keeps the sale's lines, and a note may carry its
  // invoice's as they were. A save that sends no lines changes none, and is not asked.
  const lineRule = await lineRuleRefusal(orgId, {
    ...existing, relatedInvoiceId: body.relatedInvoiceId !== undefined ? body.relatedInvoiceId : existing.relatedInvoiceId,
  }, body.lines)
  if (lineRule) return refuse(422, lineRule)
  // #724: a line price this session's role may not type is refused (FR-27 `sales-docs.manual-price`; the
  // document's own lines are not this save's figures), and an outgoing article line's unit is its article's.
  if (Array.isArray(body.lines)) {
    const typed = await typedPriceRefusal(orgId, user, {
      direction: existing.direction,
      contactId: body.contactId !== undefined ? body.contactId : existing.contactId,
      relatedInvoiceId: body.relatedInvoiceId !== undefined ? body.relatedInvoiceId : existing.relatedInvoiceId,
      lines: body.lines,
    }, { stored: existing.lines, excludeId: id })
    if (typed) return refuse(403, typed)
    body.lines = await withArticleUnits(orgId, existing.direction, body.lines, existing.lines, {
      relatedInvoiceId: body.relatedInvoiceId !== undefined ? body.relatedInvoiceId : existing.relatedInvoiceId,
    })
  }
  // ⚠ What is due is derived, never taken (#454): from the total and what was paid, below, or
  // from the sale for an invoice for one. A client's figure was written as sent whenever the
  // total stayed put. Dropped HERE, before anything below derives its own. Still accepted by
  // the schema, so an older form that sends it is not refused.
  delete body.amountDue
  // What the request leaves out, as `POST` derives it, and every write below carries it. ⚠ Before the
  // freeze reads the request: a total only derived here still moves what a receipt printed. An
  // invoice for a cash sale takes all of it from the sale, below.
  // #573: a cash sale's line amounts are the server's, as when it was made. An imported day keeps its file's.
  // FR-27.11.C.4: a role shown a redacted trail does not overwrite the stored one on a line it did not reprice.
  if (Array.isArray(body.lines)) body.lines = keepUnstatedPrices(keepStoredTrails(grantOf(user), body.lines, existing.lines) ?? [], existing.lines)
  if (existing.type === 'cash_sale' && body.lines && originOf(existing) !== 'import') {
    body.lines = body.lines.map((l: any) => ({ ...l, ...cashSaleLineAmounts(l, documentRoundsLines(existing)) }))
  }
  delete body.roundsLines // #1537: a document keeps the rule it was made with.
  if (!existing.cashSaleRef?.cashSaleId) {
    if (leavesDiscountOut(existing, body)) return refuse(409, { ...DISCOUNT_LEFT_OUT })
    Object.assign(body, editedAmounts(existing, body))
  }
  // FR-23 §2.7: a printed receipt cannot change, so what it printed cannot either. Anything else
  // on the document stays editable, as on every other.
  const movesMoney = existing.direction === 'outgoing' && existing.status !== 'draft' && (movesPrintedMoney(existing, body) || correctsAnother(existing, body))
  if (movesMoney) {
    // A receipt whose request died is no reason to refuse, if it never printed.
    await req.finishInterrupted()
    const frozen = await freezeRefusal(orgId, id)
    if (frozen) return refuse(409, frozen)
  }

  // Inline product-master updates (purchase bills only) — extracted before the $set below.
  const productUpdates: any[] | undefined = body.productUpdates
  delete body.productUpdates

  // ⚠ Every document is editable in every status, including after it has been posted to
  // the general ledger. There used to be a 409 here when a posted JournalEntry referenced
  // the invoice, with void/credit-note as the remediation; it was removed deliberately.
  //
  // The consequence is NOT cosmetic and is not handled anywhere downstream: the
  // JournalEntry keeps the amounts it was posted with, so an edit to totals, lines, tax
  // or dates leaves the ledger disagreeing with the document it was derived from. Trial
  // balance, P&L and balance sheet all read the JE, not the invoice — they will report
  // the pre-edit figures with nothing marking them stale. Repost is a manual act.
  //
  // Requested with that trade-off stated and chosen; see the commit for the decision.
  // If accounting integrity is wanted back, the fix is to re-post on edit (void the old
  // JE + post a new one), not to restore the block — the block only moved the problem to
  // whoever needed to correct a document.

  // Reservation-consuming lines: sales invoices only, capped at the reserved quantity
  // across all live invoices (this document's previous version excluded).
  if (body.lines) {
    const refErr = await validateReservationLineRefs(
      orgId,
      { type: existing.type, direction: existing.direction, lines: body.lines },
      id,
    )
    if (refErr) return refuse(422, { message: refErr })
  }

  // A document keeps the party it was made out to, whatever became of the contact since; a party the edit brings in
  // may not be a deactivated contact (`inactive-contact.ts`).
  if (body.contactId !== undefined) {
    const inactiveParty = await inactivePartyRefusal(orgId, {
      contactId: body.contactId,
      relatedInvoiceId: body.relatedInvoiceId !== undefined ? body.relatedInvoiceId : existing.relatedInvoiceId,
    }, existing.contactId)
    if (inactiveParty) return refuse(422, inactiveParty)
  }

  // #171: an invoice issued for a cash sale keeps the sale's lines, prices and payment — the
  // service says what an edit may still change and recomputes the rest. Any other document
  // cannot gain the link through an edit.
  if (existing.cashSaleRef?.cashSaleId) {
    try {
      Object.assign(body, await checkInvoiceForCashSaleEdit(orgId, existing, body))
    } catch (e: any) {
      if (e instanceof CashSaleInvoiceError) return refuse(e.statusCode, { code: e.code, message: e.message, ...(e.details || {}) })
      throw e
    }
  } else {
    delete body.cashSaleRef
    delete body.taxEventDate
    for (const l of body.lines || []) delete l.cashSaleLineId
  }
  // An edit can neither give a document a stock source nor take one away (see POST).
  delete body.stockSource
  // FR-22.31 (D-2): a bill made from goods receipts bills what they received, whole.
  if (isReceiptLinked(existing)) {
    try {
      await checkLinkedBillEdit(orgId, existing, body)
    } catch (e: any) {
      if (e instanceof ReceiptBillError) return refuse(e.statusCode, { code: e.code, message: e.message, ...(e.details || {}) })
      throw e
    }
  }
  // FR-22.61: an invoice made from stock notes invoices what they delivered, whole.
  if (isDispatchLinked(existing)) {
    try {
      await checkLinkedInvoiceEdit(orgId, existing, body)
    } catch (e: any) {
      if (e instanceof DispatchInvoiceError) return refuse(e.statusCode, { code: e.code, message: e.message, ...(e.details || {}) })
      throw e
    }
  }
  // A cash sale's line ids are what its invoices point at, and a PUT of `lines` replaces them.
  if (existing.type === 'cash_sale' && body.lines !== undefined) {
    const invoiced = await liveInvoiceNumbersFor(orgId, id)
    if (invoiced.length) {
      return refuse(409, {
        code: 'cash_sale_invoiced',
        message: `${existing.invoiceNumber} is invoiced by ${invoiced.join(', ')} — void those invoices before changing its lines`,
      })
    }
  }

  // Keep the canonical number/status fields owned by the controller — never let edits
  // overwrite them through the body schema (defence in depth: schema already excludes them).
  delete body.invoiceNumber
  delete body.status
  delete body.draftNumber
  delete body.numberHistory
  // #1365: an issued document's stock follows its lines, below. Lines it could not book are refused here, before
  // anything is written: the document would say one thing and the warehouse another.
  const linesEdited = Array.isArray(body.lines) && existing.status !== 'draft'
  // #1841: goods an edit books again, by its lines or by its discount, at a price below zero they did not have.
  const below = takeBelowZero ? null : await editBelowZero(orgId, existing, { ...existing, ...body })
  if (below) return refuse(409, below)
  if (linesEdited) {
    const stockRefused = await documentStockRefusal(orgId, existing, { ...existing, ...body })
    if (stockRefused) return refuse(422, stockRefused)
  }
  // #1841: goods whose cost moves take their stock entry with them, or the edit is not taken.
  const entryRefused = existing.status === 'draft' ? null : await editEntryRefusal(orgId, existing, { ...existing, ...body })
  if (entryRefused) return refuse(409, { ...entryRefused.params, code: entryRefused.code, message: entryRefused.message })
  if (body.paymentMethod === 'cash_on_delivery' && await owedByMovingToDelivery(orgId, existing)) {
    body.deliveryReceiptOwed = true
  }
  // FR-35: an issued sales document's lines keep their ids, which its deliveries name, and an edit never takes back what
  // they handed over. ⚠ Read from the model, never from `existing`: the repository's read drops every nested `_id`. For
  // every such document, delivered or not, and here, after a cash sale's lines were rebuilt above: a first delivery
  // made since `existing` was read names ids this edit keeps, and the write below holds only while the delivery count
  // read here stands.
  let deliveryGuard: Record<string, unknown> = {}
  if (linesEdited && inDeliveryScope(existing)) {
    const kept = await linesForEdit(orgId, id, body.lines)
    if (kept.refusal) return refuse(422, kept.refusal)
    body.lines = kept.lines
    deliveryGuard = kept.guard
  }
  const guarded = Object.keys(deliveryGuard).length > 0

  // #1789: an edit that moves what received goods cost says so on the document until they are booked again, in its own
  // write; one an earlier edit left is taken over, and its goods are booked below whatever this edit changes.
  delete body.recostDue
  const recostDue = existing.status === 'draft' ? undefined : await recostDueOf(orgId, existing)
  const mark = await recostMark(existing, { ...existing, ...body }) ?? recostDue
  if (mark && mark !== recostDue) body.recostDue = mark

  // An issued invoice edited to cash (or its total changed while cash) is paid; one edited away from cash gives back the
  // payment that rule recorded. A debit note the same, and a credit note its refund. Drafts are untouched.
  // ⚠ FR-23: where LGR prints the rule does not settle. That money goes through the payment action, which prints, and an
  // edit must not take it silently. An imported document never prints, so the rule stays its own.
  // ⚠ #1467 mend: the edit's write and that settlement are ONE transaction (`withEntryUndo`). Before, the edit was saved
  // first, and when the withdrawn payment's entry could not be undone the answer said the invoice "was left as it was"
  // while its new method stood beside the old payment.
  const settling = settlesOnIssue(existing) && existing.status !== 'draft'
  const settles = settling ? await ruleSettles(orgId, { ...existing, ...body }) : false
  let settlement: Settled | undefined
  const writeIssued = (where: Record<string, unknown>): Promise<any> => !settling
    ? r.invoices.updateInOrg(id, orgId, body, where)
    : withEntryUndo({ orgId, number: existing.invoiceNumber }, async (session, undo) => {
      settlement = undefined
      const written = await r.invoices.updateInOrg(id, orgId, body, where, { session })
      if (written) settlement = await settleWithin(orgId, id, user.id, { settles }, { session, undo })
      return written
    })

  let updated: any
  if (Array.isArray(productUpdates) && productUpdates.length > 0) {
    if (!(existing.type === 'invoice' && existing.direction === 'incoming')) {
      return refuse(422, { message: 'productUpdates is only supported for purchase bills' })
    }
    // A bill made from goods receipts updates no product: its receipts brought the goods in at
    // their costs, and receiving the bill carries its prices forward (FR-22 D-2,
    // `applyLinkedBillPrices`). Its form offers no product update; this refuses an older one.
    if (isReceiptLinked(existing)) {
      return refuse(422, {
        code: 'receipt_linked_bill',
        message: `${existing.invoiceNumber} is made from goods receipts (${existing.stockSource?.docNumber}) — it updates no product`,
      })
    }
    const refusal = await foreignCurrencyRefusal(orgId, body.currency ?? existing.currency)
    if (refusal) return refuse(422, refusal)
    // Bill $set + product bulk-update in one transaction; no stock movement here
    // (bills touch stock only via /receive). Not reachable from desktop/SQLite.
    let updatedProductIds: string[] = []
    try {
      const res = await updateInvoiceWithProductUpdates({
        orgId, invoiceId: id, update: body, productUpdates, ...(existing.status === 'draft' ? { where: unclaimedDraft() } : {}),
      })
      updatedProductIds = res.updatedProductIds
    } catch (e: any) {
      if (e instanceof GRValidationError) return refuse(422, { message: e.message })
      if (e instanceof InvoiceWriteLost) return draftTaken(refuse, orgId, id)
      throw e
    }
    updated = await r.invoices.findOne({ id, orgId })
    for (const pid of updatedProductIds) {
      createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'warehouse', entityType: 'product', entityId: pid, correlationId: id })
    }
  } else if (existing.status === 'draft') {
    updated = await r.invoices.updateInOrg(id, orgId, body, unclaimedDraft())
    if (!updated) return draftTaken(refuse, orgId, id)
  } else if (movesMoney) {
    // ⚠ The read above is a check, and this is what makes it hold. A receipt that took its hold
    // since prints the old total, and one that finished since has paid it, and both would leave
    // the document disagreeing with the device. A payment fits the total it reads, so the other
    // order is safe: of an edit and a payment one gives way. ⚠ And an issue still holds its claim
    // here, past its own write: nothing stands on this document until its receipt does, and an
    // edit in that gap printed 36 for a receipt of 24.
    const writing = new Date()
    updated = await writeIssued({
      'receiptHolds.0': { $exists: false }, amountPaid: existing.amountPaid ?? null, $and: [issueLeaseFree(writing), notBeingVoided(writing)],
      ...deliveryGuard,
    })
    if (!updated) {
      const frozen = await freezeRefusal(orgId, id)
      if (frozen) return refuse(409, frozen)
      const now: any = await Invoice.findOne({ _id: id, orgId }, { receiptHolds: 1, voidingUntil: 1, 'issue.leaseUntil': 1 }).lean().exec()
      if (heldOn(now) > 0) return receiptPrinting(refuse, orgId, id)
      if (now?.issue?.leaseUntil && new Date(now.issue.leaseUntil).getTime() >= Date.now()) return refuse(409, ISSUE_IN_PROGRESS)
      return refuse(409, { ...(isBeingVoided(now) ? DOCUMENT_CLAIMED : DOCUMENT_CHANGED) })
    }
  } else {
    updated = await writeIssued(deliveryGuard)
    // FR-35: a delivery was made or reversed while this edit was on its way; what it was checked against is gone.
    if (!updated && guarded) return refuse(409, { ...DOCUMENT_CHANGED })
  }

  createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'invoicing', entityType: 'invoice', entityId: id, entityName: updated?.invoiceNumber || existing?.invoiceNumber, changes: diffChanges(existing, updated) })
  // What the settlement says once it is committed: its audit entry and its event, after the edit's.
  settlement?.after?.()

  // #1365: the movements the document booked itself are booked again as its lines say now. The document is saved by now,
  // and what could refuse was refused above: a failure here is logged, and the next save of its lines puts it right.
  // #1782: so is a received bill's whose header alone gave or took back a discount: its goods cost what it charges. And one
  // whose rate or currency alone changed (#1784). And one an earlier edit left waiting (`recostDue`, #1789).
  const costEdited = !linesEdited && existing.status !== 'draft' && round2(updated?.discountTotal ?? 0) !== round2(existing.discountTotal ?? 0)
    || !linesEdited && existing.status !== 'draft' && (updated?.currency !== existing.currency || (updated?.exchangeRate || 1) !== (existing.exchangeRate || 1))
  if ((linesEdited || costEdited || mark) && updated) {
    await followDocumentStock(orgId, existing, updated, user.id, { mark, due: !!recostDue })
      .catch(e => logger.error({ orgId, documentId: id, err: e?.message }, 'document-stock: the edited document\'s stock was not booked again'))
  }
  // FR-35: what its deliveries handed over is measured against its lines as they are now, in a transaction: a delivery
  // committed meanwhile conflicts with it, and the state is never written from counts read before that delivery.
  if (linesEdited && updated && inDeliveryScope(existing)) {
    await refreshDeliveryStateNow(orgId, id)
      .catch(e => logger.warn({ orgId, documentId: id, err: e?.message }, 'deliveries: the edited document\'s delivery status was not taken again'))
  }
  // Quantity edits on ORD-linked documents shift the derived reservation/receipt state.
  await syncOrderForInvoice(orgId, updated || existing, user.id)
  // The movements and register receipts the document holds name its party (owner, 2026-12-08), and so does what it made
  // when the party moved (#1391, `changeDocumentParty`, which carries the document's own too). The document is saved
  // by now: a failure here is logged, never a refused edit. Its own movements and receipts are put right by its next
  // save (`carryDocumentParty` runs on every save); what it made is NOT: a save with the same contact walks nothing
  // downstream, so a document the walk left (logged `party-change:`) keeps its old party until it is changed itself
  // (a note to its invoice's contact) or this document's contact is changed again. The root is saved: the walk never
  // writes it, and stops if another write moved it since (`rootSaved`), so that write is not reverted.
  const party = String(updated?.contactId?._id ?? updated?.contactId ?? '')
  const previous = String(existing.contactId?._id ?? existing.contactId ?? '')
  if (updated && party && party !== previous) {
    await changeDocumentParty(orgId, id, party, user.id, { rootSaved: true, previousContactId: previous || null })
      .then(moved => { if (moved instanceof Refused) logger.warn({ orgId, documentId: id, refused: moved.body }, 'party-change: what the document made kept its party') })
      .catch(e => logger.warn({ orgId, documentId: id, err: e?.message }, 'party-change: what the document made kept its party'))
  } else {
    await carryDocumentParty(orgId, updated || existing, user.id)
      .catch(e => logger.warn({ orgId, documentId: id, err: e?.message }, 'movement-party: the movements and receipts kept their party'))
  }
  // So do their articles' prices, taken again where they changed (owner, 2026-12-10, `movement-prices.service`).
  await retakeDocumentPrices(orgId, updated || existing, user.id)
    .catch(e => logger.warn({ orgId, documentId: id, err: e?.message }, 'movement-prices: the movements kept the prices they had'))

  // The settlement ran in the edit's transaction (`writeIssued`, above): the document as it left it.
  const settled = !!settlement && settlement.result.action !== 'none'
  if (settled) updated = await r.invoices.findOne({ id, orgId })
  // Whatever that rule left alone: a bill, a draft, a document paid by bank. A cash sale owes
  // nothing, and an invoice for one is the service's above.
  const owes = existing.type !== 'cash_sale' && !existing.cashSaleRef?.cashSaleId
  if (!settled && owes && updated && round2(updated.total) !== round2(existing.total)) {
    const due: any = dueFollowsTotal({ at: new Date(), by: String(user.id) })
    await Invoice.updateOne({ _id: id, orgId }, due).exec()
    updated = await r.invoices.findOne({ id, orgId })
  }

  return { invoice: updated }
}
