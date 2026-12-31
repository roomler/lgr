/**
 * FR-32.22 (#797): saving the document — the payload, the validation every save, issue and print asks first, the party
 * an issue asks for (#1263), the save itself (which returns to the document's list, #1264), and the two actions that
 * save and then go on: a bill's „Запази и получи" and a quote's conversion.
 */
import { ref, watch } from 'vue'
import { convertQuote, createDocument, receiveBill, updateDocument, type DocumentBody } from '../../../api/documents'
import { checkForm } from 'ui-shared/composables/check-form'
import { createIdempotentAction } from 'ui-shared/composables/idempotency'
import { flushPriceLookups } from 'ui-shared/composables/price-lookups'
import { stockRefusalMessage } from 'ui-shared/composables/stock-refusals'
import { upsertAmountInWords } from 'config/amount-in-words'
import { contactRequiredKey, missingParty } from 'config/document-party'
import { receiptRefusalKey, receiptRefusalMessage } from 'ui-shared/cash-register/receipt-refusal'
import { receiptOverlapOf, type ReceiptOverlap } from '../../receipt-overlap'
import { buildPayload as buildPayloadPure, buildProductUpdates, type DocumentFormState } from '../document-payload'
import type { BeforeCreateResult, UseDocumentFormOptions } from '../types'
import type { FormState } from './state'
import type { FormTotals } from './totals'
import type { FormLines } from './lines'
import type { FormLoad } from './load'
import type { FormLineChecks } from './line-checks'

export function useFormSaving(s: FormState, totalsPart: FormTotals, lines: FormLines, load: FormLoad, opts: UseDocumentFormOptions, checks: FormLineChecks) {
  const {
    config, t, route, router, appStore, feedback, showSuccess, isEdit, loading, form, baseCurrency, formRef, issueDateRef,
    partyRef, grColumnsVisible, payMethodMemory, showSnackbar, wasLeft, markSaved, printNote, companionNote, isDirtyNow, mayWrite, documentChanged,
  } = s
  const { totals } = totalsPart
  const { showPlaceOfDeal } = lines
  const { loadDocument } = load
  // #1485: no line at 0 and no blank row on a document we issue, marked on its row.
  const { linesFit, refusedByServer } = checks

  // ── persistence ──
  function buildPayload(): Record<string, any> {
    const p = buildPayloadPure(form as unknown as DocumentFormState, config, s.roundsLines.value, s.storedDocument.value)
    // A purchase bill with the switch on carries what its lines change on their products, and only
    // that: a bill saved untouched updates no product and takes the plain save path.
    if (grColumnsVisible.value) {
      const updates = buildProductUpdates(form.lines)
      if (updates.length) p.productUpdates = updates
    }
    // Auto amount-in-words ("Словом") on outgoing documents, in the user's UI language,
    // refreshed on every save (replaces any prior line, never stacks). Writes into the
    // notes field and mirrors it back onto the form so an immediate re-save is stable.
    if (config.direction === 'outgoing') {
      const key = config.notesFieldModel
      const words = upsertAmountInWords(
        (form as any)[key] || '',
        totals.value.total,
        totals.value.subtotal,
        form.currency || baseCurrency.value,
        appStore.locale,
      )
      ;(form as any)[key] = words
      p[key] = words
    }
    // Stored with the document so every later print repeats it; an empty box clears it.
    p.printNote = printNote.value.trim()
    p.companionNote = companionNote.value.trim()
    // FR-22.27: the place of deal is a field of its own on an outgoing document, so a cleared one
    // is saved as cleared (the shared builder sends it only when set).
    if (showPlaceOfDeal) p.placeOfTransaction = (form.placeOfTransaction || '').trim()
    return p
  }

  async function validate(): Promise<boolean> {
    // Every save, issue and print asks here first, so a line's price still waiting for its quantity's typing to stop
    // is looked up now (FR-31.5): what is saved is the price of the quantity on the screen.
    await flushPriceLookups()
    if (s.reader.unanswered()) return false
    // The date and the form are both asked, one after the other and never short-circuited, so every
    // field that is wrong says so on the one press of Save (a bill with no supplier invoice number
    // AND no date).
    const dateErrors = issueDateRef.value ? await issueDateRef.value.validate() : []
    const main = formRef.value ? (await checkForm(formRef.value)).valid : true
    // The lines last: their refusal is the one the top of the form keeps.
    const lines = await linesFit()
    return dateErrors.length === 0 && main && lines
  }

  /**
   * #1263 (owner, 2026-12-15): a document is issued, and a bill received, only with its party. A draft is saved without
   * one; an issue or a receive asks here first, before any dialog, save or request: without a party the field is
   * marked and takes the focus, and the form says why where it says a refusal (FR-31.8). The server refuses the same
   * (`422 contact_required`, `config/document-party`).
   */
  function partyChosen(): boolean {
    if (!missingParty({ contactId: form.contactId, type: config.docType })) return true
    feedback.refused(t(contactRequiredKey(config.partyRole)))
    void partyRef.value?.markRequired()
    return false
  }
  // Once the party is chosen, what was said of its want is no longer true, and goes (FR-31.8 keeps a refusal until then).
  watch(() => form.contactId, (id) => {
    if (id && feedback.refusal.value === t(contactRequiredKey(config.partyRole))) feedback.dismissRefusal()
  })

  /**
   * #1264 (owner, 2026-12-15; it reverses FR-22.16): an action that saved, issued or received the document, and left
   * nothing for the person to answer here, returns to the document's list. The list comes back as it was left
   * (`list-query-memory`), and the form was saved, so the pending-changes guard has nothing to ask.
   */
  async function leaveToList() {
    await router.push({ name: config.listRouteName })
  }

  const createAttempt = createIdempotentAction()

  /** #1898: the page was left while the document was checked for its save: it is under Pending Changes, and is not stored as well. */
  async function stillHere(): Promise<boolean> {
    if (!(await wasLeft())) return true
    showSnackbar(t('pendingChanges.notSaved'), 'warning', 8000)
    return false
  }

  /**
   * Save the payload. The document's id, or null when nothing was saved (the reason was shown).
   * `quiet`: no "saved" message — the save is a step of a longer action that reports itself.
   * `leave`: the save is the action („Запази"), and its list is where the next step starts (#1264). Otherwise the save
   * is a step (issue, receive, print, convert): the form stays on the document, and a new one moves onto its own edit
   * route, so a following step acts on it. A cash sale always goes to its journal: it is issued as it is saved, and the
   * journal is where the next one starts (FR-21 owns that screen; FR-22.58 plans „Запази и нова").
   */
  async function persist(payload: Record<string, any>, persistOpts: { quiet?: boolean; leave?: boolean } = {}): Promise<string | null> {
    loading.value = true
    try {
      let id = route.params.id ? String(route.params.id) : ''
      const created = !isEdit.value
      if (!created) {
        if (!(await mayWrite())) return null
        if (!(await stillHere())) return null
        await updateDocument(id, payload)
      } else {
        if (!(await stillHere())) return null
        // #155: an unanswered save keeps its key, so saving again returns the document it made
        // (a cash sale is issued and moves stock on create) instead of making a second one.
        // `buildPayload` writes the schema's fields (`document-payload.ts`, held to the routes by its tests).
        const { invoice } = await createAttempt.run(payload, headers => createDocument(payload as DocumentBody, headers))
        id = invoice._id
      }
      markSaved()
      feedback.succeeded()
      documentChanged.value = false
      // FR-22.26: the method a new document was saved with is where the next one starts. Editing an
      // older document changes nothing about the next.
      if (created) payMethodMemory?.write(form.paymentMethod || '')
      if (!persistOpts.quiet) showSuccess(t(config.successKey))
      if (persistOpts.leave || config.docType === 'cash_sale') {
        await leaveToList()
        return id
      }
      if (String(route.params.id || '') !== id) {
        // On the saved document before anything else happens to it: should a following step fail
        // (issue, receive, print), pressing again acts on this one rather than saving a second.
        opts.onCreated?.(id)
        await router.replace({ name: `${config.listRouteName}.edit`, params: { id } })
      }
      await loadDocument()
      return id
    } catch (e: any) {
      // FR-35: a delivery changed the document while it was edited; the refusal says so, and the form offers a reload.
      if (e?.response?.status === 409 && e.response.data?.code === 'document_changed') documentChanged.value = true
      // #1485: a refusal of the lines is marked on them, and said in the reader's words.
      if (refusedByServer(e?.response?.data)) return null
      // A receipt's refusal in its own words (FR-23); a stock refusal in the user's language (#168, FR-22.61: an
      // invoice made from a stock note keeps its quantities); any other as the server said it. Said at the top of the
      // form, where it stays until it is closed or the next save succeeds (FR-31.8).
      feedback.refused(receiptRefusalKey(e?.response?.data) ? receiptRefusalMessage(t, e, t('common.operationFailed')) : stockRefusalMessage(e, t))
      return null
    } finally {
      loading.value = false
    }
  }

  /**
   * The document as the form shows it, stored: its id, or null when it is invalid or was refused.
   * `noProductUpdates`: its lines are about to be thrown away, so what they staged for their products
   * must not reach the catalog on the way.
   */
  async function saveIfNeeded(opts: { noProductUpdates?: boolean } = {}): Promise<string | null> {
    if (isEdit.value && !isDirtyNow.value) return String(route.params.id)
    if (!(await validate())) return null
    const payload = buildPayload()
    if (opts.noProductUpdates) delete payload.productUpdates
    return persist(payload, { quiet: true })
  }

  /**
   * #1808: what is on the screen is what a button acts on. Every action on the stored document that is no save itself
   * (its e-mail, a payment, a note for it, its deliveries, the sheet of what it booked) runs through here: figures not
   * stored yet are saved first, as Print and Issue do, and refused, or waiting for a choice, the action does not run.
   */
  const acting = ref(false)
  async function onStored(act: () => unknown): Promise<void> {
    if (acting.value) return
    acting.value = true
    try {
      if (await saveIfNeeded()) await act()
    } finally {
      acting.value = false
    }
  }

  async function onSave() {
    const ok = await validate()
    if (!ok) return
    const payload = { ...buildPayload(), ...(!isEdit.value && opts.extraPayload ? opts.extraPayload() : {}) }
    if (!isEdit.value && opts.onBeforeCreate) {
      loading.value = true
      let res: BeforeCreateResult
      try {
        res = await opts.onBeforeCreate(payload)
      } catch {
        res = { proceed: true } // mirror legacy: a failed pre-check proceeds anyway
      }
      if (!res || !res.proceed) {
        loading.value = false
        return
      }
    }
    await persist(payload, { leave: true })
  }

  /**
   * #1391 (owner, 2026-12-19): a saved cash sale is read-only on its terminal, and its party is the one thing it still
   * changes. The body names the party alone: a till's sale takes exactly that, and refuses any other field
   * (`409 register_document_immutable`). Refused, it says why at the top of the form, as every save does.
   */
  async function onSaveParty() {
    if (!isEdit.value || !form.contactId) return
    await persist({ contactId: form.contactId }, { leave: true })
  }

  /** Low-level create used by hooks after a suspended `onBeforeCreate` (e.g. transfer confirm). */
  async function submitCreate(extra?: Record<string, any>) {
    const payload = { ...buildPayload(), ...(opts.extraPayload ? opts.extraPayload() : {}), ...(extra || {}) }
    await persist(payload, { leave: true })
  }

  /**
   * FR-22.33 — „Запази и получи": save the bill, then receive it (it takes its issued number,
   * and books its goods unless it was made from receipts that already did). Received, it returns to
   * the bills (#1264); refused, or asked about receipts that may hold its goods, it stays on the bill,
   * saved. Receiving was a list-row icon only.
   */
  const receiving = ref(false)
  /** FR-22.31c: the server asked first; `ReceiptOverlapDialog` carries the answer. */
  const receiptOverlap = ref<ReceiptOverlap | null>(null)
  async function onSaveAndReceive() {
    // The keyboard reaches a button that shows its spinner: Enter again would receive it again.
    if (receiving.value) return
    if (!partyChosen()) return
    receiving.value = true
    let id: string | null = null
    try {
      if (!(await validate())) return
      // On the saved bill before receiving it: should receiving fail, pressing again receives
      // this one rather than saving a second.
      id = await persist(buildPayload(), { quiet: true })
      if (!id) return
      const { invoice: received } = await receiveBill(id)
      // A bill made from receipts books no stock: its receipts did (FR-22.31).
      feedback.succeeded()
      showSuccess(t(received.stockSource?.marker ? 'invoicing.linkDelivery.received' : 'invoicing.invoiceReceived'))
      await leaveToList()
    } catch (e: any) {
      receiptOverlap.value = id ? receiptOverlapOf(e, id) : null
      // A refusal stays on the form, and goes with the next success (FR-31.8).
      if (!receiptOverlap.value) feedback.refused(stockRefusalMessage(e, t))
      // Saved but not received: show what was saved, still a draft.
      if (route.params.id) await loadDocument()
    } finally {
      receiving.value = false
    }
  }

  /**
   * FR-22.22 — „Преобразувай във фактура" on a quote, and „Преобразувай в проформа" on an offer: what it
   * becomes opens at once, ready to be issued. The list used to stay where it was, the new invoice only a
   * link in its row. A quote that is new or edited is saved first.
   */
  const converting = ref(false)
  const convertingTo = ref<'' | 'invoice' | 'proforma'>('')
  async function onConvert(target: 'invoice' | 'proforma' = 'invoice') {
    if (converting.value) return
    // #1485: what it becomes takes no line at 0, so a quote stored with one is corrected first (the server asks too).
    if (!(await linesFit()) || converting.value) return
    converting.value = true
    convertingTo.value = target
    try {
      const id = await saveIfNeeded()
      if (!id) return
      const { invoice } = await convertQuote(id, { target })
      feedback.succeeded()
      showSuccess(t(target === 'proforma' ? 'invoicing.convertedToProforma' : 'invoicing.convertedToInvoice'))
      await router.push({ name: target === 'proforma' ? 'invoicing.proforma.edit' : 'invoicing.sales.edit', params: { id: invoice._id } })
    } catch (e: any) {
      if (!refusedByServer(e?.response?.data)) feedback.refused(e?.response?.data?.message || t('common.operationFailed'))
    } finally {
      converting.value = false
      convertingTo.value = ''
    }
  }

  return {
    buildPayload, validate, partyChosen, leaveToList, saveIfNeeded, onStored, onSave, onSaveParty, submitCreate, onSaveAndReceive,
    receiving, receiptOverlap, onConvert, converting, convertingTo,
  }
}

export type FormSaving = ReturnType<typeof useFormSaving>
