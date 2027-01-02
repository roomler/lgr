/**
 * FR-32.22 (#797): the document's party and the documents it draws on. The contact (picked, searched, created, and
 * its billing address), the invoice a note corrects, the reference lists the pickers read (contacts, warehouses,
 * invoices), and what a new document starts as: a copy (`?copyOf=`), a note opened from its invoice
 * (`?relatedInvoiceId=`), or an article (`?productId=`).
 */
import { documentRoundsLines } from 'config/line-rounding'
import { wholeDiscountOf } from 'config/document-discount'
import { computed, ref, toRaw, watch } from 'vue'
import { getDocument, listDocuments, listNotesOf, type DocumentContact, type DocumentListParams } from '../../../api/documents'
import { getContact, listContacts } from '../../../api/contacts'
import { getProduct } from '../../../api/products'
import { listWarehouses } from '../../../api/warehouses'
import { priceAsked, SOURCE_NOT_READ } from 'ui-shared/composables/price-lookups'
import { reportError } from 'ui-shared/composables/report-error'
import { copyOfDocument, noteFromInvoice, round2 } from '../document-payload'
import { NO_NOTES, invoiceDiscountOf, noteShareOf, type InvoiceDiscount, type InvoiceNotes } from '../note-discount'
import { repricesOnContactChange } from '../contact-change'
import type { FormState, Line } from './state'
import type { FormLines } from './lines'
import type { FormPricing } from './pricing'
import type { FormProductUpdate } from './product-update'
import type { FormProducts } from './products'

export function useFormParty(s: FormState, lines: FormLines, pricing: FormPricing, gr: FormProductUpdate, products: FormProducts) {
  const { config, t, showSnackbar, isEdit, form, contacts, warehouses, invoices, loadingContacts, selectedContact, emptyLine, invoiceStatus, baseCurrency, roundsLines, invoiceData, sourceUnread, awaitsArticle, unreadInvoice, productPickerOpen, productPickerRowIdx, feedback, reader } = s
  const { syncDocLevelFromLines } = lines
  const { priceAsks, priceOptionsCache, docPriceKey, useLastPrice, reResolveLinePrices } = pricing
  const { seedUnseededLines } = gr
  const { onProductSelected } = products

  // ── contact change (R6: re-resolve for ALL types, a new document or a draft only (#1391); invoice also captures billing) ──
  function captureBilling(contactId: string) {
    const contact = contacts.value.find((c: any) => c._id === contactId)
    if (!contact || !contact.addresses || contact.addresses.length === 0) return
    const billingAddr =
      contact.addresses.find((a: any) => a.type === 'billing' && a.isDefault) ||
      contact.addresses.find((a: any) => a.type === 'billing') ||
      contact.addresses.find((a: any) => a.isDefault) ||
      contact.addresses[0]
    if (billingAddr) {
      form.billingAddress.street = billingAddr.street || ''
      form.billingAddress.city = billingAddr.city || ''
      form.billingAddress.state = billingAddr.state || ''
      form.billingAddress.postalCode = billingAddr.postalCode || ''
      form.billingAddress.country = billingAddr.country || ''
    }
  }

  function onContactChange(contactId?: string) {
    const id = contactId ?? form.contactId
    if (config.captureBillingAddress && id) captureBilling(id)
    // Tag and contact prices differ per contact: options fetched for the previous one are stale.
    priceOptionsCache.clear()
    // #1391: only a new document or a draft is priced again; an issued one keeps its lines and its total.
    const reprices = repricesOnContactChange({ isNew: !isEdit.value, status: invoiceStatus.value, docType: config.docType })
    if (reprices && (config.reResolveOnChange || docPriceKey.value || useLastPrice.value)) void reResolveLinePrices()
    // Narrow the related-invoice candidates to the newly chosen contact.
    if (config.showRelatedInvoice) void fetchInvoices() // reference data, never rejects
  }

  /** The contact the create dialog made: the route's answer (`ContactAutocompleteWithCreate`), named by its `_id`. */
  function onContactCreated(contact: { _id: string }) {
    contacts.value.push(contact)
    form.contactId = contact._id
    onContactChange(form.contactId)
  }

  /**
   * The party, edited from the document in the picker's dialog (owner, 2026-12-13): the list shows its new data, and
   * the document keeps it. A new document or a draft re-takes what it copies from its party (the billing address);
   * an issued one keeps the party data it was issued with. Not `onContactChange`: prices are not re-resolved, so a
   * fixed name never reprices a line.
   */
  function onContactUpdated(contact: { _id: string }) {
    const id = contact._id
    contacts.value = contacts.value.some((c: any) => c._id === id)
      ? contacts.value.map((c: any) => (c._id === id ? contact : c))
      : [contact, ...contacts.value]
    const draft = !isEdit.value || invoiceStatus.value === 'draft'
    if (id === form.contactId && draft && config.captureBillingAddress) captureBilling(id)
  }

  // ── a note's share of its invoice's discount (#1789, `note-discount.ts`) ──
  /** The invoice's other notes, of both types; read only where it has a discount of the whole document to share. */
  async function otherNotesOf(invoice: any): Promise<InvoiceNotes> {
    if (!wholeDiscountOf(invoice)) return NO_NOTES
    const of = async (type: string) => (await listNotesOf(String(invoice._id), type, config.direction)).invoices
    const [same, other] = await Promise.all([of(config.apiType), of(config.apiType === 'credit_note' ? 'debit_note' : 'credit_note')])
    return { same, other }
  }
  const shareOf = (invoice: InvoiceDiscount) => noteShareOf(invoice, form.lines, roundsLines.value, form, baseCurrency.value)
  if (config.relatedInvoiceAutofill) {
    // The amount follows the lines until the person types one: then theirs stays.
    const share = computed(() => (form.invoiceDiscount && !form.invoiceDiscount.own ? shareOf(form.invoiceDiscount) : null))
    watch(share, (now) => { if (now !== null) form.documentDiscount = now })
    watch(() => form.documentDiscount, (typed) => {
      if (form.invoiceDiscount && share.value !== null && round2(typed) !== share.value) form.invoiceDiscount.own = true
    })
  }
  /** A stored note, and a copy of one, whose amount is its lines' share follows them on; any other amount is the person's. */
  async function followInvoiceDiscount(note: { relatedInvoiceId?: unknown }, { copied = false } = {}) {
    if (!config.relatedInvoiceAutofill || !note.relatedInvoiceId || !form.documentDiscount) return
    const { invoice } = await getDocument(String(note.relatedInvoiceId))
    const discount = invoiceDiscountOf(invoice, await otherNotesOf(invoice), baseCurrency.value, copied ? '' : String(invoiceData.value?._id ?? ''))
    if (!discount) return
    const share = shareOf(discount)
    // A copy is one more note of the invoice, so it starts at its share, like a new one.
    if (copied) form.documentDiscount = share
    if (form.documentDiscount === share) form.invoiceDiscount = discount
  }

  // ── what the form is filled from (#1898) ──
  let sources = 0
  /**
   * Reads it; a save waits, as for a price: before it the note was stored with no lines and a total of 0. Only the source
   * asked for last holds a save, and only its failure is told: one picked again after another was refused for its first reading.
   * `start`: the form's own, which writes the form whenever it comes, so it is waited for in any case.
   */
  async function readSource(run: (latest: () => boolean) => Promise<unknown>, { start = false, unread = true } = {}) {
    const mine = ++sources
    const latest = () => mine === sources
    sourceUnread.value = unread
    await priceAsked(async () => {
      try {
        await run(latest)
      } finally {
        if (latest()) sourceUnread.value = false
      }
    }, () => priceAsks.here() && (start || latest()), { stands: () => !latest(), notRun: SOURCE_NOT_READ })
  }

  /**
   * #1898: what the person may change on one line of a note. What is chosen for all lines at once (their VAT rate, their
   * warehouse, a price for the whole document) is no change of the line: it would keep every line of an invoice replaced.
   */
  const says = (l: Line) => JSON.stringify([l.productId || '', l.description || '', l.unit, +l.quantity, docPriceKey.value ? l.chargedPrice : +l.unitPrice, +l.discount || 0])
  /**
   * The lines of the document `id`, each once, for the form to hold. What came from another document goes, and so does what
   * came from this one before; a line the person typed stays, and one of this document they changed, in its own place.
   */
  function linesWithOwn(id: string, source: Line[], stays: (l: Line) => boolean = () => true): Line[] {
    const from = source.map((l, i) => ({ ...l, sourceLine: { of: `${id}#${i}`, was: says(l) } }) as Line)
    const all = [...from]
    const own = form.lines.filter((l) => (l.productId || l.description?.trim() || +l.unitPrice) && stays(l)
      && (l.sourceLine ? l.sourceLine.of.startsWith(`${id}#`) && l.sourceLine.was !== says(l) : l.chargedPrice === undefined))
    for (const l of own) {
      const at = from.findIndex((s) => s.sourceLine.of === l.sourceLine?.of)
      if (at < 0) all.push(l)
      else all[at] = l
    }
    if (own.length) showSnackbar(t('invoicing.ownLinesStay', { n: own.length }), 'warning', 8000)
    return all
  }

  // ── a note's invoice that could not be read (#1915) ──
  const relatedInvoiceText = ref('')
  const numberOf = (id: string) => String(invoices.value.find((i: any) => i._id === id)?.invoiceNumber || (unreadInvoice.value?.id === id && unreadInvoice.value.number) || '')
  let toldUnread = ''
  /**
   * It is not named: a note that named it was stored with the lines of the one before. The field is empty, so Save asks for an
   * invoice, and the person is told which one it was.
   */
  function invoiceNotRead(id: string) {
    if (!priceAsks.here()) return
    unreadInvoice.value = { id, number: numberOf(id), failed: true }
    form.relatedInvoiceId = ''
    // The number stands in the field as a search too, and the list was narrowed to it.
    relatedInvoiceText.value = ''
    onRelatedInvoiceSearch('')
    toldUnread = unreadInvoice.value.number ? t('invoicing.invoiceNotRead', { number: unreadInvoice.value.number }) : t('invoicing.invoiceNotReadNoNumber')
    feedback.refused(toldUnread)
  }

  /** A save that waited its ten seconds goes on: an invoice with no answer by then is not named either (#1915). */
  reader.unanswered = () => {
    const { id, failed } = unreadInvoice.value ?? {}
    if (!id || failed || isEdit.value || form.relatedInvoiceId !== id) return false
    invoiceNotRead(id)
    return true
  }

  // ── related-invoice autofill (credit / debit) ──
  /** The invoice the form's lines already come from (copied, or kept with them): the watcher below must not copy it again. */
  let prefilledFrom = ''
  /**
   * #1793: the form was just filled from Pending Changes (`load.ts`), its invoice with it. The lines and the amounts are
   * the person's: the invoice is not copied over them. Its party and its invoice are read, for the pickers to name them.
   */
  function takeKept() {
    prefilledFrom = form.relatedInvoiceId
    void ensureSelectedContactLoaded(form.contactId)
    if (config.showRelatedInvoice) void fetchInvoices()
  }
  if (config.relatedInvoiceAutofill) {
    watch(
      () => form.relatedInvoiceId,
      async (newId, oldId) => {
        if (!newId && !isEdit.value) form.sourceRoundsLines = null // #1537: no invoice to follow, so the org's rule
        // #1789: another invoice's discount is not this one's. The one just loaded or copied is.
        if (!newId || newId !== (isEdit.value ? String(invoiceData.value?.relatedInvoiceId || '') : prefilledFrom)) form.invoiceDiscount = null
        if (isEdit.value) return
        if (!newId) { // none is waited for any more
          sources++
          sourceUnread.value = false
          if (!unreadInvoice.value?.failed) unreadInvoice.value = null
          return
        }
        if (newId === prefilledFrom) {
          prefilledFrom = ''
          return
        }
        unreadInvoice.value = { id: newId, number: numberOf(newId) }
        if (toldUnread && feedback.refusal.value === toldUnread) feedback.dismissRefusal()
        // #1892: what the person types while the invoice loads is theirs, and is not lost with the lines it replaces.
        // So is what they typed before it, once the note had an invoice: a first one replaces it (#1793).
        const before = new Map(form.lines.map((l) => [toRaw(l), JSON.stringify(l)]))
        const discountBefore = form.documentDiscount
        await readSource(async (latest) => {
          try {
            const { invoice } = await getDocument(newId)
            const notes = await otherNotesOf(invoice)
            // The user may have picked another invoice while this one loaded.
            if (form.relatedInvoiceId !== newId || !latest()) return
            unreadInvoice.value = null
            const note = noteFromInvoice(invoice, baseCurrency.value, notes)
            form.sourceRoundsLines = note.sourceRoundsLines
            // Before anything is awaited, with the lines and the discount: in the form's own currency its share of the
            // invoice's discount is another number, and the amount was taken for the person's (#1789).
            if (note.currency) form.currency = note.currency
            form.exchangeRate = note.exchangeRate
            if (note.lines.length) {
              const had = !!oldId || !!toldUnread || form.lines.some((l) => l.chargedPrice !== undefined)
              const discount = form.documentDiscount
              form.lines = linesWithOwn(newId, note.lines as Line[], (l) => had || before.get(toRaw(l)) !== JSON.stringify(l))
              sourceUnread.value = false
              form.documentDiscount = note.documentDiscount
              form.invoiceDiscount = note.invoiceDiscount
              if (discount !== discountBefore) {
                form.documentDiscount = discount
                if (form.invoiceDiscount) form.invoiceDiscount = { ...form.invoiceDiscount, own: true }
              }
              // The doc-level tax-rate / warehouse controls show what the copied lines carry.
              syncDocLevelFromLines()
            }
            // #1339: and the invoice's customer, currency and rate, as a note opened from the invoice takes them. Picked
            // first, the invoice left the customer empty, and picking it then (`onContactChange`) re-priced the copied
            // lines at today's selling price. Set without `onContactChange`, as `prefillFromInvoice` does; the API
            // refuses a note for another customer than its invoice's anyway.
            if (note.contactId && note.contactId !== form.contactId) {
              form.contactId = note.contactId
              await ensureSelectedContactLoaded(invoice.contactId)
              void fetchInvoices() // the related-invoice candidates narrow to this customer
            }
            // #1247: and its payment method. A note started in cash kept cash for an invoice paid by bank, and its issue
            // tried to give back cash nobody took.
            if (note.paymentMethod) form.paymentMethod = note.paymentMethod
          } catch (e) {
            reportError(e)
            if (form.relatedInvoiceId !== newId || !latest()) throw e
            invoiceNotRead(newId)
          }
        })
      },
    )
  }

  /**
   * FR-22.21: a note opened from the invoice it corrects (`?relatedInvoiceId=` — „Кредитно
   * известие" / „Дебитно известие" on the invoice) starts as that invoice: its customer, the
   * invoice itself, its currency and method, and its lines as they were sold. The user then keeps
   * what is returned or charged. The customer is set without `onContactChange`, whose price
   * re-resolution would replace the prices the invoice charged.
   */
  async function prefillFromInvoice(id: string) {
    const picked = form.relatedInvoiceId
    try {
      const { invoice } = await getDocument(id)
      const note = noteFromInvoice(invoice, baseCurrency.value, await otherNotesOf(invoice))
      await ensureSelectedContactLoaded(invoice.contactId)
      if (form.relatedInvoiceId !== picked) return true // #1898: the person picked another meanwhile, which fills the form
      unreadInvoice.value = null
      form.sourceRoundsLines = note.sourceRoundsLines
      form.contactId = note.contactId
      if (note.currency) form.currency = note.currency
      form.exchangeRate = note.exchangeRate
      if (note.paymentMethod) form.paymentMethod = note.paymentMethod
      form.lines = linesWithOwn(id, note.lines as Line[])
      sourceUnread.value = false
      form.documentDiscount = note.documentDiscount
      form.invoiceDiscount = note.invoiceDiscount
      if (form.relatedInvoiceId !== note.relatedInvoiceId) prefilledFrom = note.relatedInvoiceId // else no watcher runs that takes it
      if (!invoices.value.some((i: any) => i._id === note.relatedInvoiceId)) {
        invoices.value = [invoice, ...invoices.value]
      }
      form.relatedInvoiceId = note.relatedInvoiceId
      syncDocLevelFromLines()
      // The related-invoice candidates narrow to this customer, as a pick of the customer does.
      void fetchInvoices()
      return true
    } catch {
      // The person picks it by hand, unless they have picked another meanwhile.
      if (form.relatedInvoiceId === picked) invoiceNotRead(id)
      return true
    }
  }

  /**
   * FR-22.24 — „Копирай" (`?copyOf=`): a new draft that starts as another document of this form
   * (`copyOfDocument` says what comes along). Dated today, numbered when it is saved. A copied
   * note keeps the invoice it corrects, and its own lines rather than that invoice's.
   */
  async function prefillFromCopy(id: string) {
    const picked = form.relatedInvoiceId
    try {
      const { invoice: source } = await getDocument(id)
      const copy = copyOfDocument(source, baseCurrency.value)
      await ensureSelectedContactLoaded(source.contactId)
      if (form.relatedInvoiceId !== picked) return true
      form.contactId = copy.contactId
      if (copy.currency) form.currency = copy.currency
      form.exchangeRate = copy.exchangeRate
      if (config.paymentMethodMode !== 'fixed') form.paymentMethod = copy.paymentMethod
      for (const text of ['notes', 'terms', 'footer', 'reason'] as const) form[text] ||= copy[text] // #1898: typed meanwhile, it stays
      form.tags = copy.tags
      if (copy.placeOfTransaction) form.placeOfTransaction = copy.placeOfTransaction
      if (config.captureBillingAddress && copy.billingAddress) form.billingAddress = { ...copy.billingAddress } as any
      // #1339: a copied note's lines keep the prices they credit or charge, as its source's did.
      const copied = (copy.lines as Line[]).map((l) => (config.relatedInvoiceAutofill ? { ...l, chargedPrice: l.unitPrice } : l))
      form.lines = [...linesWithOwn(id, copied), emptyLine()]
      sourceUnread.value = false
      form.documentDiscount = copy.documentDiscount
      if (config.showRelatedInvoice && copy.relatedInvoiceId) {
        prefilledFrom = copy.relatedInvoiceId
        form.relatedInvoiceId = copy.relatedInvoiceId
        form.sourceRoundsLines = documentRoundsLines(source) // #1537: the copied note's rule is its invoice's
        await ensureSelectedRelatedInvoiceLoaded(copy.relatedInvoiceId)
        await followInvoiceDiscount(copy, { copied: true })
      }
      syncDocLevelFromLines()
      await seedUnseededLines()
      return true
    } catch {
      /* A blank form, as „Нов" opens. */
      return false
    }
  }

  /**
   * FR-22.47 — „Продай" on an article (`?productId=`): a new document whose first line is that
   * article, filled through `onProductSelected` exactly as picking it on the line fills it: its
   * unit and VAT, the price the pricing chain resolves (the purchase price on a purchase document,
   * B-10), the document-wide and last-customer prices when those are on, and the next blank line.
   * It runs after the form's own defaults, so the line sits in the document's warehouse. An article
   * that cannot be read leaves the blank form „Нов" opens.
   * #1914: a line the person gave an article or a text meanwhile, or is choosing one for, is theirs: it goes on the next free one.
   */
  async function prefillFromProduct(id: string) {
    try {
      const { product } = await getProduct(encodeURIComponent(id))
      let at = form.lines.findIndex((l, i) => !l.productId && !l.description?.trim() && !(productPickerOpen.value && i === productPickerRowIdx.value))
      if (at < 0) at = form.lines.push(emptyLine()) - 1
      const line = form.lines[at]
      line.productId = product._id
      line.description = product.name
      sourceUnread.value = false
      awaitsArticle.value = false
      await onProductSelected(at, product)
      return true
    } catch {
      // A blank form, as „Нов" opens; with a line below it, the one that waited goes: an empty row holds a save back.
      awaitsArticle.value = false
      const [first, next] = form.lines
      const chosenFor = productPickerOpen.value && productPickerRowIdx.value === 0
      if (next && !chosenFor && !first.productId && !first.description?.trim() && !+first.unitPrice) form.lines.shift()
      return false
    }
  }

  // ── data loading ──
  async function fetchContacts(search?: string) {
    loadingContacts.value = true
    try {
      // FR-22.25: this document's side first — customers on an outgoing document, suppliers on an
      // incoming one — the most recently used at the top of the list the box opens on. A typed
      // search lists the side by name (owner, 2026-12-08).
      const params: Record<string, any> = {
        ...(config.contactFetchParams || {}),
        size: 20,
        prefer: config.direction === 'incoming' ? 'supplier' : 'customer',
        // FR-30.7: the picker's rows: the party block's addresses and tax numbers, without the notes and mirrors.
        fields: 'list',
        // FR-30.12: a type-ahead shows no total, so nothing is counted.
        count: 'none',
      }
      if (search) params.search = search
      contacts.value = (await listContacts(params)).contacts
      // A filtered result may drop the currently selected contact — keep it resolvable.
      if (form.contactId) await ensureSelectedContactLoaded(form.contactId)
    } catch { /* Reference data: a refusal leaves the choice empty, and the HTTP client says a network failure or a 5xx. */ } finally {
      loadingContacts.value = false
    }
  }

  let contactSearchTimer: ReturnType<typeof setTimeout> | null = null
  function onContactSearch(text: string) {
    // Vuetify echoes the selected item's title into the search box — not a user query.
    if (selectedContact.value && text === selectedContact.value.companyName) return
    if (contactSearchTimer) clearTimeout(contactSearchTimer)
    contactSearchTimer = setTimeout(() => fetchContacts(text || undefined), 300)
  }

  // ── contact picker dialog (wide server-searched table, mirrors the product picker) ──
  const contactPickerOpen = ref(false)
  /** A row of the wide picker (`ContactPickerDialog`): the list route's contact, named by its `_id`. */
  function onContactPicked(c: { _id: string }) {
    const id = c._id
    if (!contacts.value.some((x: any) => x._id === id)) contacts.value = [c, ...contacts.value]
    form.contactId = id
    onContactChange(id)
  }

  /** Ensure the invoice's selected contact is in the picker list even when it falls outside the
   * (paginated / type-filtered) contact fetch — otherwise the autocomplete shows the raw id and the
   * party block shows "—". Fetches the full contact (with addresses + tax numbers) by id. */
  async function ensureSelectedContactLoaded(rawContactId: DocumentContact | string | undefined) {
    // A document's read names its contact; the form holds the id.
    const id = typeof rawContactId === 'object' ? rawContactId._id : rawContactId
    if (!id) return
    if (contacts.value.some((c: any) => c._id === id)) return
    try {
      const { contact } = await getContact(id)
      contacts.value = [contact, ...contacts.value]
    } catch {
      // Fallback to the invoice's populated contact (name only) so the picker isn't blank.
      if (typeof rawContactId === 'object' && rawContactId.companyName) contacts.value = [rawContactId, ...contacts.value]
    }
  }

  async function fetchWarehouses() {
    try {
      // The endpoint paginates with size=10 by default — request all for the per-line DDL.
      warehouses.value = (await listWarehouses({ size: 1000 })).warehouses
    } catch { /* Reference data: a refusal leaves the choice empty, and the HTTP client says a network failure or a 5xx. */ }
  }

  /**
   * Server-searched candidates for the related-invoice picker (credit/debit notes).
   * Only issued invoices from the SAME side qualify (mirrors the backend 422 rules), and
   * the list narrows to the chosen contact once one is selected.
   */
  async function fetchInvoices(search?: string) {
    try {
      const params: DocumentListParams = {
        type: 'invoice',
        direction: config.direction,
        status: 'sent,received,partially_paid,paid,overdue',
        size: 20,
      }
      if (search) params.search = search
      if (form.contactId) params.contactId = form.contactId
      invoices.value = (await listDocuments(params)).invoices
      // A filtered result may drop the currently selected invoice — keep it resolvable.
      if (form.relatedInvoiceId) await ensureSelectedRelatedInvoiceLoaded(form.relatedInvoiceId)
    } catch { /* Reference data: a refusal leaves the choice empty, and the HTTP client says a network failure or a 5xx. */ }
  }

  let relatedSearchTimer: ReturnType<typeof setTimeout> | null = null
  function onRelatedInvoiceSearch(text: string) {
    // Vuetify echoes the selected item's title into the search box — not a user query.
    const selected = invoices.value.find((i: any) => i._id === form.relatedInvoiceId)
    if (selected && text === selected.invoiceNumber) return
    if (relatedSearchTimer) clearTimeout(relatedSearchTimer)
    relatedSearchTimer = setTimeout(() => fetchInvoices(text || undefined), 300)
  }

  async function ensureSelectedRelatedInvoiceLoaded(id: string) {
    if (!id || invoices.value.some((i: any) => i._id === id)) return
    try {
      const { invoice } = await getDocument(id)
      invoices.value = [invoice, ...invoices.value]
    } catch { /* The list keeps what it had: the picked id stays on the form. */ }
  }

  return {
    readSource, onContactChange, onContactCreated, onContactUpdated, followInvoiceDiscount, takeKept, prefillFromInvoice, prefillFromCopy, prefillFromProduct,
    fetchContacts, onContactSearch, contactPickerOpen, onContactPicked, ensureSelectedContactLoaded,
    fetchWarehouses, fetchInvoices, onRelatedInvoiceSearch, relatedInvoiceText, ensureSelectedRelatedInvoiceLoaded,
  }
}

export type FormParty = ReturnType<typeof useFormParty>
