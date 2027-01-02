/**
 * FR-32.22 (#797): the document form's state — what every other part of `useDocumentForm` reads and writes. The
 * app's services (i18n, route, store, messages), the org's tax and currency settings, the collections the pickers
 * read, the line and product-update columns, the form itself, its payment-method memory, the pending-changes guard,
 * and the print notes with what says the form differs from what is stored.
 *
 * ⚠ It is built FIRST: `usePendingChanges` registers its own `onMounted` here, before the form's (`load.ts#mountForm`),
 * as it always did (FR-31 A1: the clean state is taken when the load resolves).
 */
import { intlLocale } from 'ui-shared/format'
import { documentRoundsLines, lineRoundingOf } from 'config/line-rounding'
import { ref, reactive, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useAppStore } from '../../../store/app.store'
import type { DeliveryState } from '../../../api/deliveries'
import { useOrgDay } from 'ui-shared/composables/useOrgDay'
import { useFormFeedback } from 'ui-shared/composables/useFormFeedback'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { useCurrency } from 'ui-shared/composables/useCurrency'
import { usePaymentMethods } from 'ui-shared/composables/usePaymentMethods'
import { usePendingChanges } from 'ui-shared/composables/usePendingChanges'
import type { StoredDocument } from '../document-payload'
import type { InvoiceDiscount } from '../note-discount'
import { useInvoiceLineColumns, type LineColumnControls } from 'ui-shared/composables/useInvoiceLineColumns'
import { useLineProductCodes } from 'ui-shared/composables/line-product-codes'
import { listProducts } from '../../../api/products'
import { getDocument } from '../../../api/documents'
import { useProductUnits } from 'ui-shared/composables/useProductUnits'
import { jwtUserId } from 'ui-shared/composables/useStorageIdentity'
import { rememberedSetting } from 'ui-shared/composables/useUserDefaults'
import { billUpdateMemory, billUpdateOffered, foreignBillCurrencyOf, isReceiptLinked } from '../bill-update-offer'
import type { DocumentTypeConfig } from '../types'
import { newDocumentKey } from '../useDocumentRouteKey'
import { firstLineText } from 'ui-shared/composables/kept-preview'
import type { CompanionDoc } from 'ui-shared/composables/useInvoicingExport'

/** #1815: a payment, a receipt of it or a due date moves an issued document among these, and nobody edited it. */
const ISSUED_STATUSES = ['sent', 'received', 'partially_paid', 'paid', 'overdue']

export type Line = Record<string, any>

/** Concrete (non-optional) shape of the reactive form so template bindings are well-typed. */
export interface DocFormReactive {
  contactId: string
  supplierInvoiceNumber: string
  relatedInvoiceId: string
  issueDate: string
  dueDate: string
  validUntil: string
  paymentMethod: string
  currency: string
  exchangeRate: number
  notes: string
  terms: string
  footer: string
  reason: string
  preparedBy: string
  placeOfTransaction: string
  billingAddress: { street: string; city: string; state: string; postalCode: string; country: string }
  tags: string[]
  lines: Line[]
  /** #1537: the rule of the invoice a new note corrects (`config/line-rounding`); null on any other document. */
  sourceRoundsLines: boolean | null
  /** The discount of the whole document, in its currency (#1784). */
  documentDiscount: number
  /** The discount of the invoice a note corrects, which the note takes a share of (#1789); null where it has none. */
  invoiceDiscount: InvoiceDiscount | null
}

export function emptyBillingAddress() {
  return { street: '', city: '', state: '', postalCode: '', country: '' }
}

export function useFormState(config: DocumentTypeConfig) {
  const { t, locale } = useI18n()
  const route = useRoute()
  const router = useRouter()
  const appStore = useAppStore()
  const { showSuccess, showError, showSnackbar } = useSnackbar()
  // FR-31.6 / .8: a document that did not load says so; a refused save stays at the top of the form.
  const feedback = useFormFeedback()
  const { formatCurrency } = useCurrency()

  const vatRates = computed(() => appStore.currentOrg?.settings?.taxConfig?.vatRates ?? [])
  const defaultVatRate = computed(() => appStore.currentOrg?.settings?.taxConfig?.defaultVatRate ?? 0)
  const baseCurrency = computed(() => appStore.currentOrg?.baseCurrency || 'EUR')
  const localeCode = computed(
    () => intlLocale(appStore.locale),
  )

  const isEdit = computed(() => !!route.params.id)
  /** #1808: `load.ts#loadDocument`, which is built after the guard that asks for it. */
  const reader = { load: async (): Promise<unknown> => undefined, keptBack: () => {}, unanswered: () => false }

  // ── refs / collections ──
  const formRef = ref<any>()
  /**
   * FR-28.35: the header banner sits OUTSIDE `formRef`'s <v-form>, which is why its party select's
   * `required` has never taken part in a save. Its issue date, moved up there from inside the form,
   * was required and still has to be, so `validate()` asks the date itself as well as the form.
   * Only the date: the party select must stay out of it, or a draft could no longer be saved before
   * its party is chosen. (`DateField` exposes `validate()`; no second <form> is added to the page,
   * which specs and `.v-form` selectors would see.)
   */
  const issueDateRef = ref<{ validate: (silent?: boolean) => Promise<string[]> } | null>(null)
  /**
   * The party select itself (`ContactAutocompleteWithCreate`): its create and edit dialogs, and, #1263, the mark an
   * issue without a party puts on it (`saving.ts#partyChosen`). A save still never asks it.
   */
  const partyRef = ref<{ openCreateDialog: () => void; openEditDialog: () => void; markRequired: () => Promise<void> } | null>(null)
  const loading = ref(false)
  const loadingContacts = ref(false)
  const contacts = ref<any[]>([])
  const warehouses = ref<{ _id: string; name: string }[]>([])
  const invoices = ref<{ _id: string; invoiceNumber: string }[]>([])

  const invoiceStatus = ref('draft')
  const invoiceNumber = ref('')
  const invoiceData = ref<any>(null)
  const peekedNumber = ref('')

  const ledgerDialog = ref(false)
  const productPickerOpen = ref(false)
  const productPickerRowIdx = ref(-1)
  /** FR-28.25: what the user had typed in the line's field when they asked for Details (F4, "Show all N results"). */
  const productPickerText = ref('')
  const importDialogOpen = ref(false)

  const { uomOptions } = useProductUnits()

  // ── GR product-update mode (purchase bills only) ──
  /**
   * „С актуализация на продукт" starts ON, and is remembered per user and org under its own key
   * (the receipt form remembers its own switch, `gr-with-update`). ON is safe on a bill opened and
   * saved untouched: the payload carries only what the user changed on a line's product
   * (`ui-shared/composables/gr-product-update.ts`).
   */
  const billUpdates = config.supportsProductUpdate ? billUpdateMemory() : null
  const withProductUpdate = ref(!!config.supportsProductUpdate && billUpdates?.read() !== false)
  function onWithProductUpdateChange(on: boolean | null) {
    withProductUpdate.value = !!on
    billUpdates?.write(!!on)
  }
  /**
   * FR-22 D-2: a bill made from goods receipts updates no product. Its receipts brought the goods in
   * at their costs, and receiving it carries its prices forward (`applyLinkedBillPrices`). It shows
   * no switch and no product columns, and its payload carries no updates (the server refuses them).
   */
  const receiptLinked = computed(() => isReceiptLinked(invoiceData.value))
  /** The rule a print from the list applies too (`../bill-update-offer`). */
  const billUpdateInput = () => ({
    supports: !!config.supportsProductUpdate, receiptLinked: receiptLinked.value, currency: form.currency, baseCurrency: baseCurrency.value,
  })
  /**
   * The currency of a bill that cannot update its products, or ''. A product's prices are kept in
   * the org's currency and nothing converts, so the server refuses such an update and the form
   * offers none, and says why.
   */
  const foreignBillCurrency = computed(() => foreignBillCurrencyOf(billUpdateInput()))
  const productUpdateOffered = computed(() => billUpdateOffered(billUpdateInput()))
  const grCategories = ref<Array<{ _id: string; name: string }>>([])
  /** The bill updates its products: the product columns are in the line grid, and the lines stage their updates. */
  const grColumnsVisible = computed(() => productUpdateOffered.value && withProductUpdate.value)

  // ── line columns: ONE choice, the line's own and (a supplier bill updating its products) the product ones ──
  const columnPickerOpen = ref(false)
  const {
    selected: selectedCols,
    availableColumns: availableLineColumns,
    activeColumns: activeLineColumns,
    entries: lineColumnEntries,
    toggle: toggleCol,
    move: moveCol,
    reorder: reorderCol,
    selectAll: selectAllCols,
    selectNone: selectNoCols,
    resetDefaults: resetColDefaults,
  } = useInvoiceLineColumns(config.docType, {
    // From the session token, not `appStore.user`: that is null on a fresh load until `/auth/me`
    // answers, and the preference would be read under `anon` meanwhile.
    userId: jwtUserId,
    orgId: () => appStore.currentOrg?.id,
    productUpdate: config.supportsProductUpdate ? () => grColumnsVisible.value : undefined,
  })
  const isColActive = (key: string) => selectedCols.value.includes(key)
  /** The same choice as the Print dialog edits it, and prints it (owner, 2026-12-10: the print's lines ARE the grid's). */
  const lineChoice = computed<LineColumnControls>(() => ({
    entries: lineColumnEntries.value, toggle: toggleCol, move: moveCol, reorder: reorderCol,
    selectAll: selectAllCols, selectNone: selectNoCols, resetDefaults: resetColDefaults,
  }))

  // ── doc-level single-value controls (used while the per-line column is hidden) ──
  // null docTaxRate = mixed/unset (label shows placeholder); picking a value applies to all lines.
  const docTaxRate = ref<number | null>(null)
  const docWarehouseId = ref<string | null>(null)
  const userDefaultWarehouseId = ref('')

  /**
   * The pinned warehouse is the user's, per org. The user comes from the session token: the app
   * store's `user` is null on a fresh page load until `/auth/me` answers, and this is read during
   * the form's first load, so it used to look under `anon` and the pin silently did not load.
   */
  function userDefaultWhKey(userId = jwtUserId()) {
    return `lgr:default-wh:${userId}:${appStore.currentOrg?.id || 'no-org'}`
  }
  function loadUserDefaultWarehouse(): string {
    try {
      // A pin saved while the user was still unknown sits under `anon`: keep honouring it until
      // the user pins again.
      return localStorage.getItem(userDefaultWhKey()) || localStorage.getItem(userDefaultWhKey('anon')) || ''
    } catch {
      return ''
    }
  }

  // ── form state (normalised — collapses form.date / form.issueDate) ──
  function emptyLine(): Line {
    return {
      description: '',
      quantity: 1,
      unit: 'pcs',
      unitPrice: 0,
      discount: 0,
      taxRate: docTaxRate.value ?? defaultVatRate.value,
      taxAmount: 0,
      lineTotal: 0,
      accountId: undefined,
      warehouseId: docWarehouseId.value || undefined,
      // GR-with-update extras (populated only when the toggle is ON)
      productUpdate: {},
      priceTiers: [],
    }
  }

  // The org's day, never the UTC one: from 00:00 to 02:00 Sofia time that was the day before (#1402).
  const { today: todayStr, plusDays, plusMonths } = useOrgDay()
  const form = reactive<DocFormReactive>({
    contactId: '',
    supplierInvoiceNumber: '',
    relatedInvoiceId: '',
    issueDate: todayStr(),
    dueDate: config.secondaryDate === 'dueDate' ? plusMonths(1) : '',
    validUntil: config.secondaryDate === 'validUntil' ? plusDays(config.validUntilDefaultDays || 30) : '',
    paymentMethod: config.paymentMethodOnCreate ?? (config.paymentMethodDefault || 'cash'),
    currency: baseCurrency.value,
    exchangeRate: 1,
    notes: '',
    terms: '',
    footer: '',
    reason: '',
    // Signature footer: author defaults to the logged-in user; imported docs carry the OCR name.
    preparedBy: '',
    placeOfTransaction: '',
    billingAddress: emptyBillingAddress(),
    tags: [],
    lines: [emptyLine()],
    sourceRoundsLines: null,
    documentDiscount: 0,
    invoiceDiscount: null,
  })

  /**
   * #1537: whether this document rounds each line to the cent before it sums them: a stored one's own rule, a new
   * note's invoice's, else the org's.
   */
  const roundsLines = computed(() => (isEdit.value
    ? documentRoundsLines(invoiceData.value)
    : form.sourceRoundsLines ?? lineRoundingOf(appStore.currentOrg)))

  /** The document as it was read, on an edit: what a discounted one's totals are while nobody changed it (#1784). */
  const storedDocument = computed<StoredDocument | null>(() => (isEdit.value ? invoiceData.value : null))

  // ── the article's codes for their two line columns (`line-product-codes.ts`): read only while one is shown ──
  const lineCodes = useLineProductCodes({
    productIds: () => form.lines.map((l) => l.productId),
    enabled: () => isColActive('code') || isColActive('tariffCode'),
    read: async (ids) => (await listProducts({ ids: ids.join(','), size: ids.length })).products,
  })

  const selectedContact = computed(() => contacts.value.find((c: any) => c._id === form.contactId) || null)

  // A cash sale is paid at the till, so cash on delivery is not one of its choices.
  const paymentMethods = usePaymentMethods({ cashOnDelivery: config.docType !== 'cash_sale' })

  /**
   * FR-22.26: the payment method this user last saved a document of this type with — where a new
   * one starts. A counter that takes cards all day picked „С карта" on every invoice. Nothing
   * remembered yet: the type's own default, as before. A till's method is fixed, and not chosen.
   */
  const payMethodMemory = config.paymentMethodMode === 'fixed' ? null : rememberedSetting<string>(`pay-method:${config.docType}`)
  function rememberedPaymentMethod(): string | null {
    const m = payMethodMemory?.read()
    if (typeof m !== 'string') return null
    return m === '' || paymentMethods.value.some((p) => p.value === m) ? m : null
  }

  // The notes textarea binds to either `notes` or `reason` depending on the doc type.
  const notesModel = computed<string>({
    get: () => ((form as any)[config.notesFieldModel] as string) || '',
    set: (v: string) => {
      ;(form as any)[config.notesFieldModel] = v
    },
  })

  // ── the print notes ──
  /**
   * Free text printed under the number block. Kept outside `form` (it is edited from the
   * export panel, not from the field grid) but stored with the document all the same, so a
   * reprint months later carries the same note: saved with the payload, and by the print
   * request itself when the user types it and goes straight to Print.
   */
  const printNote = ref('')
  /**
   * Free text printed in the "Допълнителна информация" block of the two companion documents
   * (декларация за съответствие / приемо-предавателен протокол). Same lifecycle as
   * `printNote` — stored with the document, so every later reprint of either companion
   * repeats it — but a separate field: the companion forms have their own layout and the
   * invoice's header note has no place on them.
   */
  const companionNote = ref('')

  /** #1898: what the form is filled from (a note's invoice, a copy's source, an article) is asked for and not on it yet. */
  const sourceUnread = ref(false)
  /** #1914: the article a new document is opened with is not on it yet: its first line waits for it. */
  const awaitsArticle = ref(false)
  /**
   * #1915: the invoice a note asked for and has not read: its lines are not on the note. Not read, the field is empty (`party.ts`),
   * and what is kept still names it, so that opening the entry reads it again.
   */
  const unreadInvoice = ref<{ id: string; number: string; failed?: boolean } | null>(null)

  // ── pending changes ──
  const { wasLeft, markSaved, markLoaded, tryRestore, unsaved, mayWrite, noteRead } = usePendingChanges({
    appId: 'invoicing',
    entityType: config.pendingEntityType,
    icon: config.pendingIcon,
    // #1801: the two print notes with them. They live outside `form`, and what was typed there was neither asked about nor kept.
    getFormData: () => ({ ...form, relatedInvoiceId: form.relatedInvoiceId || unreadInvoice.value?.id || '', lines: [...form.lines], printNote: printNote.value, companionNote: companionNote.value }),
    // Kept before that came, it is read when the entry is opened (`load.ts`): it held no line, and no invoice.
    getRecord: () => (sourceUnread.value || unreadInvoice.value ? { sourceUnread: true, unreadInvoice: unreadInvoice.value?.number } : {}),
    // What tells it from another of its kind: its number, its party, its first article.
    getPreviewFields: () => [
      { label: t('invoicing.invoiceNumber'), value: invoiceNumber.value },
      { label: t(config.partyLabelKey), value: selectedContact.value?.companyName || '' },
      { label: t('common.description'), value: firstLineText(form.lines) },
    ],
    setFormData: ({ printNote: printed, companionNote: companion, ...data }) => {
      Object.assign(form, data)
      // Not in an entry from before #1801: the document's own then stay as they were read.
      if (printed !== undefined) printNote.value = printed
      if (companion !== undefined) companionNote.value = companion
      // A draft from before a typed price was pinned: its trail says the person set this price.
      for (const l of form.lines) if (l.priceExplanation?.some((s: any) => s.type === 'override')) l.pricePinned = true
    },
    isEdit: () => isEdit.value,
    entityId: () => route.params.id as string,
    // #1808: a kept edit goes over the document as it is now, and says when somebody changed or issued it since.
    record: { load: () => reader.load(), read: async () => (await getDocument(String(route.params.id))).invoice,
      heldAs: { supplierInvoiceNumber: 'reference', documentDiscount: 'discountTotal', validUntil: 'dueDate', invoiceDiscount: null, sourceRoundsLines: null },
      statusOf: status => (ISSUED_STATUSES.includes(status) ? 'issued' : status),
      keptBack: () => reader.keptBack() },
    // #1801: another type, or made from something else, is another new document: its form takes this one's place.
    opensAnother: (to, from) => !to.params.id && !from.params.id && newDocumentKey(to.query) !== newDocumentKey(from.query),
  })

  const rules = { required: (v: string) => !!v || t('validation.required') }

  function orgUrl() {
    return `/org/${appStore.currentOrg?.id}`
  }

  // ── what the prints gave it, and whether the form differs from what is stored ──
  /**
   * The numbers the two companion documents were given at their first print (`certificateNumber`, `ppProtocolNumber`):
   * the Print dialog shows each under its box, since every reprint keeps it. Empty: not printed yet. Read on load, and
   * taken from the answer of the print that gave it (`x-document-number`).
   */
  const companionNumbers = ref<Record<CompanionDoc, string>>({ certificate: '', ppprotocol: '' })
  /**
   * FR-35: what the document's deliveries left on it (`deliveryStatus`, `deliveryCount`, `certificateCount`, the
   * server's): read on load, and taken from the answer of every delivery write made from the form (its Deliveries
   * button, its Print dialog). Null until a stored document is read.
   */
  const deliveryState = ref<DeliveryState | null>(null)
  /** FR-35: a save was refused because a delivery changed the document meanwhile (409 `document_changed`): offer a reload. */
  const documentChanged = ref(false)

  /** The form differs from what is stored — always, for a document not saved yet. */
  const isDirtyNow = computed(() => !isEdit.value || unsaved.value)

  return {
    config, t, locale, route, router, appStore, showSuccess, showError, showSnackbar, feedback, formatCurrency,
    vatRates, defaultVatRate, baseCurrency, localeCode, isEdit,
    formRef, issueDateRef, partyRef, loading, loadingContacts, contacts, warehouses, invoices,
    invoiceStatus, invoiceNumber, invoiceData, peekedNumber,
    ledgerDialog, productPickerOpen, productPickerRowIdx, productPickerText, importDialogOpen,
    columnPickerOpen, selectedCols, availableLineColumns, activeLineColumns, lineColumnEntries,
    toggleCol, moveCol, reorderCol, selectAllCols, selectNoCols, resetColDefaults, isColActive, lineChoice, uomOptions,
    codeOf: lineCodes.codeOf, rememberCodes: lineCodes.remember,
    withProductUpdate, onWithProductUpdateChange, foreignBillCurrency, productUpdateOffered,
    grCategories, grColumnsVisible,
    docTaxRate, docWarehouseId, userDefaultWarehouseId, userDefaultWhKey, loadUserDefaultWarehouse,
    emptyLine, form, roundsLines, storedDocument, selectedContact, paymentMethods, payMethodMemory, rememberedPaymentMethod, notesModel,
    sourceUnread, awaitsArticle, unreadInvoice, wasLeft, markSaved, markLoaded, tryRestore, rules, orgUrl,
    printNote, companionNote, companionNumbers, deliveryState, documentChanged, isDirtyNow, mayWrite, noteRead, reader,
  }
}

export type FormState = ReturnType<typeof useFormState>
