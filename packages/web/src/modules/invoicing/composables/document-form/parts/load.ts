/**
 * FR-32.22 (#797): what fills the form. A stored document (`loadDocument`, the form's clean state), an imported one
 * merged into it (`applyImportedDocument`), the next number a new one would take, and the form's start on mount: the
 * reference lists, a restored draft, or a new document's defaults (and its copy, note or article).
 *
 * ⚠ `mountForm` registers the form's `onMounted`, and `useDocumentForm` calls it LAST, where the hook always was:
 * after `usePendingChanges`'s own (`state.ts`), so the clean state is taken when the load resolves (FR-31 A1).
 */
import { onMounted, ref, watch } from 'vue'
import { wholeDiscountOf } from 'config/document-discount'
import { getDocument, peekNextDocumentNumber } from '../../../api/documents'
import { useOrgDay } from 'ui-shared/composables/useOrgDay'
import { reportError } from 'ui-shared/composables/report-error'
import { keptEntry } from 'ui-shared/composables/usePendingChanges'
import { takeHandedDocument } from '../document-preread'
import { recordStateOf } from '../contact-change'
import { emptyBillingAddress, type FormState, type Line } from './state'
import type { FormLines } from './lines'
import type { FormProductUpdate } from './product-update'
import type { FormParty } from './party'

export function useFormLoad(s: FormState, lines: FormLines, gr: FormProductUpdate, party: FormParty) {
  const {
    config, t, route, showSuccess, feedback, baseCurrency, defaultVatRate, isEdit, warehouses,
    invoiceStatus, invoiceNumber, invoiceData, peekedNumber, docTaxRate, userDefaultWarehouseId, loadUserDefaultWarehouse,
    form, emptyLine, rememberedPaymentMethod, markLoaded, tryRestore, grColumnsVisible, printNote, companionNote,
    companionNumbers, deliveryState, noteRead, reader, unreadInvoice, awaitsArticle,
  } = s
  const { filledFormLines, syncDocLevelFromLines, onDocWarehouseChange, seedPlaceOfDeal } = lines
  const { seedUnseededLines, fetchGRCategories } = gr
  const {
    ensureSelectedContactLoaded, ensureSelectedRelatedInvoiceLoaded, fetchContacts, fetchWarehouses, fetchInvoices,
    readSource, followInvoiceDiscount, takeKept, prefillFromCopy, prefillFromInvoice, prefillFromProduct,
  } = party
  const { dayOf } = useOrgDay()

  /**
   * Merge an imported document (single-file PDF import) into THIS open form.
   *
   * Nothing was persisted server-side — the user reviewed a field diff and this applies
   * the subset they kept. Three things are deliberate:
   *  - lines are built directly, never through `onProductSelected`, which would overwrite
   *    the document's own price with the catalog price and append a blank row;
   *  - every imported line is marked `loaded` so `PriceCombobox` treats its price as a
   *    historical fact instead of re-resolving it the moment a productId appears;
   *  - `syncDocLevelFromLines()` runs afterwards, or the doc-level tax-rate/warehouse
   *    controls keep showing the values from before the import.
   */
  async function applyImportedDocument(payload: {
    fields: Record<string, any>
    lines: any[]
    lineMode: 'replace' | 'append' | 'keep'
  }) {
    for (const [k, v] of Object.entries(payload.fields || {})) {
      if (v === undefined || v === null || v === '') continue
      ;(form as any)[k] = v
    }
    // The matched counterparty is rarely on the autocomplete's currently loaded page, and
    // an unloaded id renders as a blank field.
    if (payload.fields?.contactId) await ensureSelectedContactLoaded(payload.fields.contactId)

    if (payload.lineMode !== 'keep' && payload.lines?.length) {
      const mapped: Line[] = payload.lines.map((l: any) => ({
        productId: l.productId || undefined,
        description: l.description || '',
        quantity: Number(l.quantity) || 0,
        unit: l.unit || 'pcs',
        unitPrice: Number(l.unitPrice) || 0,
        discount: Number(l.discount) || 0,
        taxRate: Number(l.taxRate) || 0,
        taxAmount: Number(l.taxAmount) || 0,
        lineTotal: Number(l.lineTotal) || 0,
        accountId: undefined,
        warehouseId: l.warehouseId || undefined,
        orderRef: l.orderRef || undefined,
        // Original OCR wording — persisted, and what supplier alias learning trains on.
        sourceText: l.sourceText || undefined,
        priceUnstated: l.priceUnstated || undefined,
        resolvedPrice: Number(l.unitPrice) || undefined,
        productUpdate: {},
        priceTiers: [],
        loaded: true,
      }))
      const kept = payload.lineMode === 'append' ? filledFormLines() : []
      form.lines = [...kept, ...mapped, emptyLine()]
      // The paper's own discount is in its lines' prices; the one of the lines it replaced went with them (#1784).
      if (payload.lineMode === 'replace') Object.assign(form, { documentDiscount: 0, invoiceDiscount: null })
    }

    syncDocLevelFromLines()
    await seedUnseededLines()
    showSuccess(t('docImport.applied'))
  }

  /** The next number for the issue date the form holds: its year's series, as the issue will draw it (#1402). */
  async function fetchPeekedNumber() {
    try {
      peekedNumber.value = (await peekNextDocumentNumber({ ...config.peekParams, ...(form.issueDate ? { issueDate: form.issueDate } : {}) })).next
    } catch {
      /* keep empty */
    }
  }
  // A new document dated into another year shows that year's next number.
  watch(() => (isEdit.value ? '' : String(form.issueDate || '').slice(0, 4)), (year, before) => {
    if (year && before && year !== before) void fetchPeekedNumber()
  })

  function mapLoadedLine(l: any): Line {
    return {
      productId: l.productId || undefined,
      description: l.description || '',
      // A stored 0 is shown as the 0 it is (#1485): shown as 1, the row the server refuses for it looked right.
      quantity: l.quantity ?? 1,
      unit: l.unit || 'pcs',
      unitPrice: l.unitPrice || 0,
      discount: l.discount || 0,
      taxRate: l.taxRate || 0,
      taxAmount: l.taxAmount || 0,
      lineTotal: l.lineTotal || 0,
      accountId: l.accountId || undefined,
      warehouseId: l.warehouseId || undefined,
      priceExplanation: l.priceExplanation || undefined,
      orderRef: l.orderRef || undefined,
      sourceText: l.sourceText || undefined,
      priceUnstated: l.priceUnstated || undefined,
      cashSaleLineId: l.cashSaleLineId || undefined,
      resolvedPrice: l.unitPrice || undefined,
      productUpdate: {},
      priceTiers: [],
      // FR-30.10: the article's name as the document's read gave it, so the line reads no article to show it. It names
      // its article only while the line still holds that article (`ProductLineDescription#known`).
      ...(l.productId && typeof l.productName === 'string' ? { knownProduct: { id: String(l.productId), name: l.productName } } : {}),
      // Marks the line as loaded from a persisted document — the price combobox must
      // not overwrite its historical price with the currently-resolved one.
      loaded: true,
      // #1339: a saved note's line credits or charges what its invoice did; no bulk re-pricing replaces it.
      ...(config.relatedInvoiceAutofill && l.productId ? { chargedPrice: l.unitPrice || 0 } : {}),
    }
  }

  /** The document's own state, beside the form's fields: its status, its number, and the read itself. */
  function takeRecordState(inv: any) {
    const state = recordStateOf(inv)
    invoiceStatus.value = state.status
    invoiceNumber.value = state.number
    invoiceData.value = inv
    form.documentDiscount = wholeDiscountOf(inv)
    form.invoiceDiscount = null
    printNote.value = inv.printNote || ''
    companionNote.value = inv.companionNote || ''
  }

  /**
   * Read the document into the form. True when it was read; otherwise the form says why (`loadError`, FR-31.6): not
   * found, not allowed, or not loaded. It used to swallow the failure, and an id that did not exist showed „Edit
   * Invoice", a Draft chip, an empty form and enabled Issue and Save.
   */
  async function loadDocument(): Promise<boolean> {
    feedback.loadStarted()
    try {
      // FR-30.10: what the view read to choose this form, when it did; else the document is read here.
      const id = String(route.params.id)
      const data = takeHandedDocument<Awaited<ReturnType<typeof getDocument>>>(id) ?? (await getDocument(id))
      const inv = data.invoice
      noteRead(inv)
      // What was just loaded is the clean state (FR-22.13, FR-31.2), with whatever it awaits: the contact, a bill's
      // seeded lines. An edit made while it loaded stays an edit. After a save that stays on the document (FR-22.16)
      // this is the clean state again.
      await markLoaded(async () => {
        takeRecordState(inv)
        // The read names the contact (`{ _id, companyName… }`), or gives the stored id when it is gone.
        form.contactId = typeof inv.contactId === 'object' ? inv.contactId._id : inv.contactId ?? ''
        // The supplier's own invoice number is stored in `reference` (the model has no `supplierInvoiceNumber`).
        form.supplierInvoiceNumber = inv.reference || ''
        form.relatedInvoiceId = inv.relatedInvoiceId || ''
        form.issueDate = dayOf(inv.issueDate) // a cash sale keeps the moment it was rung (#1910)
        form.dueDate = dayOf(inv.dueDate)
        // A proforma's validity is stored as its dueDate (B-11): the model has no validUntil.
        form.validUntil = config.secondaryDate === 'validUntil' ? form.dueDate : ''
        form.currency = inv.currency || baseCurrency.value
        form.exchangeRate = inv.exchangeRate || 1
        form.paymentMethod = inv.paymentMethod || config.paymentMethodDefault
        form.notes = inv.notes || ''
        companionNumbers.value = { certificate: inv.certificateNumber || '', ppprotocol: inv.ppProtocolNumber || '' }
        deliveryState.value = { deliveryStatus: inv.deliveryStatus || 'none', deliveryCount: inv.deliveryCount || 0, certificateCount: inv.certificateCount || 0 }
        form.terms = inv.terms || ''
        form.footer = inv.footer || ''
        form.reason = inv.reason || ''
        form.preparedBy = inv.preparedBy || ''
        form.placeOfTransaction = inv.placeOfTransaction || ''
        form.tags = inv.tags || []
        if (config.captureBillingAddress) {
          form.billingAddress = inv.billingAddress
            ? {
                street: inv.billingAddress.street || '',
                city: inv.billingAddress.city || '',
                state: inv.billingAddress.state || '',
                postalCode: inv.billingAddress.postalCode || '',
                country: inv.billingAddress.country || '',
              }
            : emptyBillingAddress()
        }
        form.lines = (inv.lines || []).map(mapLoadedLine)
        syncDocLevelFromLines()
        await ensureSelectedContactLoaded(inv.contactId)
        if (form.relatedInvoiceId) await ensureSelectedRelatedInvoiceLoaded(form.relatedInvoiceId)
        // A bill's lines take their product's current values before the clean state is taken:
        // seeding is loading, not an edit, and must not leave an untouched bill "unsaved".
        await seedUnseededLines()
        // #1789: not read, the amount stays as it is stored, and the person is told.
        await followInvoiceDiscount(inv).catch(reportError)
      })
      return true
    } catch (e) {
      feedback.loadFailed(e)
      return false
    }
  }

  /**
   * #1793: this new invoice was kept from a note, which the panel used to bring back as an invoice. It says which invoice
   * it corrected, and nothing says whether it was a credit or a debit note: the form tells the person.
   */
  const keptFromNote = ref(false)

  function fillKept() {
    syncDocLevelFromLines()
    void seedUnseededLines()
  }
  reader.load = loadDocument
  reader.keptBack = () => { takeKept(); fillKept() }

  /**
   * FR-22.24: a copy starts as its source; FR-22.21: a note opened from the invoice it corrects starts as that invoice;
   * FR-22.47: a document opened from an article starts with it on the first line. False: it was not read.
   */
  async function fillFromAddress(): Promise<boolean> {
    const { copyOf, relatedInvoiceId, productId } = route.query
    if (copyOf) return prefillFromCopy(String(copyOf))
    if (relatedInvoiceId && config.relatedInvoiceAutofill) return prefillFromInvoice(String(relatedInvoiceId))
    return productId ? prefillFromProduct(String(productId)) : true
  }
  /** #1898: kept before that was read: it is read now, the invoice picked last where there is one (`party.ts#linesWithOwn`). */
  async function readAgain(): Promise<boolean> {
    if (form.relatedInvoiceId) return prefillFromInvoice(form.relatedInvoiceId)
    const [first] = form.lines
    if (route.query.productId && (first?.productId || first?.description?.trim())) form.lines.unshift(emptyLine()) // the article goes on the first line
    return fillFromAddress()
  }

  /** Registers the form's `onMounted`. Called once, last, by `useDocumentForm` (see the head of this file). */
  function mountForm() {
    onMounted(async () => {
      const { copyOf, relatedInvoiceId, productId, restore } = route.query
      const entry = keptEntry(restore)
      const unread = !!entry?.record?.sourceUnread
      if (isEdit.value || !(copyOf || relatedInvoiceId || productId || unread)) return void await start(false)
      awaitsArticle.value = !!productId && !copyOf && !(relatedInvoiceId && config.relatedInvoiceAutofill) && (!entry || unread)
      // #1898: a save waits until the form is filled from it: before that it stored a document with no lines.
      await readSource(async () => {
        if ((await start(unread)) === false) throw new Error('not read')
      }, { start: true, unread: !entry || unread })
    })
    /** False: what a new document is made from was not read. `again`: the entry it opens was kept before that came. */
    async function start(again: boolean): Promise<boolean | void> {
      let read = true
      const tasks: Promise<any>[] = [fetchContacts(), fetchWarehouses()]
      if (config.showRelatedInvoice) tasks.push(fetchInvoices())
      // The switch starts on: the category column's options are loaded as the switch would load them.
      if (grColumnsVisible.value) tasks.push(fetchGRCategories())
      await Promise.all(tasks)
      userDefaultWarehouseId.value = loadUserDefaultWarehouse()
      // #1808: a stored document is read first, a kept edit of it too, which then goes over what is stored (`tryRestore`): its
      // status (#1391), what it may still do and where the two differ are the document's own.
      if (isEdit.value && !(await loadDocument())) return void tryRestore() // it waits for Retry (#1815)
      const kept = keptEntry(route.query.restore)?.record
      if (tryRestore()) {
        if (again && form.relatedInvoiceId) unreadInvoice.value = { id: form.relatedInvoiceId, number: String(kept?.unreadInvoice || '') }
        takeKept()
        keptFromNote.value = !isEdit.value && !config.showRelatedInvoice && !!form.relatedInvoiceId
        if (!isEdit.value) void fetchPeekedNumber() // as a new document's own start does
        fillKept()
        return again ? readAgain() : undefined
      }
      if (!isEdit.value) {
        // What a new document starts with (its defaults, the copy or the invoice it was opened from) is its clean state,
        // not an edit (FR-31.2).
        await markLoaded(async () => {
          // Seed doc-level controls: org default VAT rate; user default WH → org default WH.
          docTaxRate.value = defaultVatRate.value
          const userWh = userDefaultWarehouseId.value
          const candidate =
            (userWh && warehouses.value.some((w) => w._id === userWh) ? userWh : '') ||
            (warehouses.value as any[]).find((w: any) => w.isDefault)?._id ||
            null
          if (candidate) onDocWarehouseChange(candidate)
          else seedPlaceOfDeal()
          void fetchPeekedNumber() // a preview, never rejects
          // FR-22.26: how this user last paid a document of this type.
          const method = rememberedPaymentMethod()
          if (method !== null) form.paymentMethod = method
          read = await fillFromAddress()
        })
        return read
      }
    }
  }

  return { applyImportedDocument, loadDocument, mountForm, keptFromNote }
}

export type FormLoad = ReturnType<typeof useFormLoad>
