/**
 * PURE payload + totals math for invoicing documents.
 *
 * No Vue, no I/O, no app store — every input is a plain object. This is the
 * correctness-critical core of the unified document form and is unit-tested in
 * isolation (`packages/tests/src/unit/document-payload.test.ts`).
 *
 * Parity contract: for each of the six document types, `buildPayload` reproduces the
 * exact object the legacy *FormView.vue `handleSubmit`/`buildPayload` produced — same
 * keys, same `dueDate || issueDate` fallback, and the
 * same omit-when-empty behaviour (empty optional fields become `undefined`, which axios
 * drops on JSON serialisation; the spread-style forms instead keep empty strings).
 *
 * The totals use one discount-aware formula. For the non-discount document types the
 * line math branches to the legacy non-discount expressions so the rounded results are
 * byte-identical (discount defaults to 0 either way).
 */

import type { DocumentTypeConfig } from './types'
import { MAX_PRICE_TIERS } from 'config/constants'
import { computePosTotals, deviceTotals, fullPrecision, roundMoney } from 'config/pos-totals'
import { hasDiscounts, taxUnderDiscount, termsOf, wholeDiscountOf, type DiscountedDocument } from 'config/document-discount'
import { cashSaleLineAmounts, discountOnLine, lineAmounts } from 'config/line-amounts'
import { documentRoundsLines } from 'config/line-rounding'
import { documentRate } from 'config/document-rate'
import { buildProductUpdates as buildGRProductUpdates, type GRBase, type GRTier } from 'ui-shared/composables/gr-product-update'
import { NO_NOTES, invoiceDiscountOf, noteShareOf, type InvoiceDiscount, type InvoiceNotes } from './note-discount'

/**
 * Price-tier slots a product can hold. The number lives in config, where the Product model and
 * `sanitizeProductUpdates` read it too (FR-22 B-1); re-exported for this module's callers.
 */
export { MAX_PRICE_TIERS }

export interface PriceStep {
  type: string
  label: string
  price: number
}

export interface LineInput {
  productId?: string
  description?: string
  quantity?: number
  unit?: string
  unitPrice?: number
  discount?: number
  taxRate?: number
  taxAmount?: number
  lineTotal?: number
  accountId?: string
  warehouseId?: string
  priceExplanation?: PriceStep[]
  /** Order linkage (conversion invoices / ORDO-linked bills) — round-tripped verbatim. */
  orderRef?: {
    orderId?: string
    groupId?: string
    lineId?: string
    allocationId?: string
    reservationId?: string
    internalOrderId?: string
    internalOrderLineId?: string
  }
  /** Original OCR wording — round-tripped verbatim (feeds supplier alias learning). */
  sourceText?: string
  /** An imported bill's line whose document prints no price (#1580) — round-tripped while the line has none. */
  priceUnstated?: boolean
  /** An invoice for a cash sale (#171): the cash-sale line it invoices — round-tripped verbatim. */
  cashSaleLineId?: string
  resolvedPrice?: number
  /** Purchase bills with-product-update: staged product-master field edits. */
  productUpdate?: Record<string, any>
  /** Purchase bills with-product-update: the staged tiers, by name — the product's own and any added. */
  priceTiers?: GRTier[]
  /** Purchase bills with-product-update: the product as the line was seeded from it — never edited. */
  productBase?: GRBase
}

export interface BillingAddress {
  street?: string
  city?: string
  state?: string
  postalCode?: string
  country?: string
}

/** Canonical (normalised) form state owned by `useDocumentForm`. The `form.date` vs
 *  `form.issueDate` split of the legacy forms is collapsed onto `issueDate`. */
export interface DocumentFormState {
  contactId?: string
  supplierInvoiceNumber?: string
  relatedInvoiceId?: string
  issueDate?: string
  dueDate?: string
  validUntil?: string
  paymentMethod?: string
  preparedBy?: string
  placeOfTransaction?: string
  currency?: string
  exchangeRate?: number
  notes?: string
  terms?: string
  footer?: string
  reason?: string
  /** The discount of the whole document, in its currency (#1784, `config/document-discount`). */
  documentDiscount?: number
  billingAddress?: BillingAddress
  tags?: string[]
  lines?: LineInput[]
}

export interface DocumentTotals {
  /** Σ quantity × unitPrice. */
  subtotal: number
  /** Σ line discount amount, and the discount of the whole document. */
  discountTotal: number
  /** Σ line tax amount. */
  taxTotal: number
  /** subtotal − discountTotal + taxTotal. */
  total: number
}

/** Coerce anything to a finite number (mirrors v-model.number which yields numbers but
 *  can leave 0/NaN for blank fields). */
export function num(v: unknown): number {
  if (typeof v === 'number') return isNaN(v) ? 0 : v
  const n = Number(v)
  return isNaN(n) ? 0 : n
}

/**
 * Money to the cent, half away from zero (`config/pos-totals#roundMoney`): a document's totals. It was
 * `+(x).toFixed(2)`, which rounds 24.615 down to 24.61. A line's own amounts are never rounded (#1368).
 */
export function round2(v: number): number {
  return roundMoney(num(v))
}

/**
 * Per-line raw (unrounded) amounts. In config since #573: the server stores a back-office cash sale's
 * line amounts by the same rule, rather than as the request sends them.
 */
export { lineAmounts }
export type { LineAmounts } from 'config/line-amounts'

/** Lines that count toward totals / get persisted: those linked to a product OR
 *  free-text lines with a description (e.g. OCR-imported lines whose product had no
 *  catalog match). Only truly empty placeholder rows (no product, no description —
 *  the auto-appended blank row) are dropped. */
export function filledLines(lines: LineInput[] | undefined): LineInput[] {
  return (lines || []).filter((l) => !!l.productId || !!(l.description && l.description.trim()))
}

/** Aggregate totals. Subtotal/discount/tax are unrounded (the payload rounds them; the
 *  UI formats them); `total` is the sum of the ROUNDED components so the displayed trio
 *  is always self-consistent (586.29 + 117.26 must show 703.55, not round2(703.5447) =
 *  703.54 — components-first rounding, as on Bulgarian fiscal documents). `rounds`: each line's net is to the
 *  cent before it is summed (#1537, `config/line-rounding`).
 *
 *  `whole`: the discount of the whole document (#1784). `stored`: the document as it was read; while neither its lines'
 *  terms nor that discount changed, a discounted one keeps the figures of its paper (`keptTotals`). */
export function computeTotals(
  lines: LineInput[] | undefined,
  config: DocumentTypeConfig,
  rounds = false,
  { whole = 0, stored }: { whole?: number; stored?: StoredDocument | null } = {},
): DocumentTotals {
  const hasDiscount = config.line.hasDiscount
  // FR-21.30: a cash sale is a cash-register document, totalled as the till, the server's check and
  // the fiscal device total one: the gross rounded once per VAT rate, VAT taken back out of it. The
  // components-first rounding below can be a cent away, and a joined sale prints on the device.
  if (config.docType === 'cash_sale') {
    const filled = filledLines(lines)
    const t = computePosTotals(filled.map((l) => ({
      quantity: num(l.quantity), unitPrice: num(l.unitPrice), taxRate: num(l.taxRate), discount: hasDiscount ? num(l.discount) : 0,
    })), rounds)
    // #554: the VAT and net the server stores, out of the gross per rate the saved lines give the device. So the
    // form, its „Словом" note and the stored document say the same.
    const stored = deviceTotals({
      total: t.total, discountTotal: t.discountTotal,
      lines: filled.map((l) => ({ taxRate: num(l.taxRate), lineTotal: savedLineAmounts(l, config, rounds).lineTotal })),
    })
    return { subtotal: stored?.subtotal ?? t.subtotal, discountTotal: t.discountTotal, taxTotal: stored?.taxTotal ?? t.taxTotal, total: t.total }
  }
  let subtotal = 0
  let discountTotal = 0
  let taxTotal = 0
  const nets: { net: number; tax: number }[] = []
  for (const l of filledLines(lines)) {
    const a = lineAmounts(l, discountOnLine(l, hasDiscount, !!config.line.discountWhereGiven), rounds)
    subtotal += a.net
    discountTotal += a.discountAmount
    taxTotal += a.taxAmount
    if (num(whole)) nets.push({ net: a.taxable, tax: a.taxAmount })
  }
  if (rounds) taxTotal = fullPrecision(taxTotal)
  const kept = keptTotals(lines, config, num(whole), stored)
  if (kept) return kept
  if (nets.length) {
    const off = round2(round2(discountTotal) + num(whole))
    const tax = round2(taxUnderDiscount(taxTotal, nets, num(whole)))
    const total = round2(round2(subtotal) - off + tax)
    // ⚠ Counted only where the server will read it back as one (cents beside the lines' own are their rounding).
    if (wholeDiscountOf({ lines: filledLines(lines), roundsLines: rounds, discountTotal: off, taxTotal: tax, total })) {
      return { subtotal, discountTotal: off, taxTotal: tax, total }
    }
  }
  return { subtotal, discountTotal, taxTotal, total: round2(subtotal) - round2(discountTotal) + round2(taxTotal) }
}

/** A stored document's figures and lines, as its read gives them. */
export type StoredDocument = DiscountedDocument & { subtotal?: number }

/**
 * #1784: the stored totals of a discounted document nobody changed: a paper's discount can leave its VAT as it was, or a
 * cent elsewhere, and a save that changed nothing changes no amount. Of the whole document on every type; a line's own on
 * a bill, whose page took none before (every other type reckons, as it did). Null: reckon them.
 */
function keptTotals(lines: LineInput[] | undefined, config: DocumentTypeConfig, whole: number, stored?: StoredDocument | null): DocumentTotals | null {
  if (!stored || !(config.line.discountWhereGiven ? hasDiscounts(stored) : wholeDiscountOf(stored))) return null
  if (wholeDiscountOf(stored) !== round2(whole) || termsOf(filledLines(lines)) !== termsOf(stored.lines ?? [])) return null
  return { subtotal: num(stored.subtotal), discountTotal: num(stored.discountTotal), taxTotal: num(stored.taxTotal), total: num(stored.total) }
}

/**
 * A line's VAT and gross as the document stores them: at full precision (owner, 2026-12-18, #1368: a line keeps its
 * precision, and only a display rounds it). A cash sale's are the server's own (`cashSaleLineAmounts`, #573), so the
 * form shows and sends what is stored: its discount comes off where a line has one (owner, 2026-12-13).
 */
function savedLineAmounts(l: LineInput, config: DocumentTypeConfig, rounds: boolean): { taxAmount: number; lineTotal: number } {
  if (config.docType === 'cash_sale') return cashSaleLineAmounts(l, rounds)
  const a = lineAmounts(l, discountOnLine(l, config.line.hasDiscount, !!config.line.discountWhereGiven), rounds)
  return { taxAmount: fullPrecision(a.taxAmount), lineTotal: fullPrecision(a.total) }
}

/** The persisted line objects (one per filled line), with config-gated keys. `saysDiscount`: whether they name one (#1784). */
export function buildPayloadLines(
  lines: LineInput[] | undefined,
  config: DocumentTypeConfig,
  rounds = false,
  saysDiscount = config.line.hasDiscount,
): Record<string, any>[] {
  const { hasAccountId, unitFallback } = config.line
  return filledLines(lines).map((l) => {
    const a = savedLineAmounts(l, config, rounds)
    const out: Record<string, any> = {
      productId: l.productId || undefined,
      description: l.description,
      quantity: l.quantity,
      unit: unitFallback ? (l.unit || 'pcs') : l.unit,
      unitPrice: l.unitPrice,
    }
    if (saysDiscount) out.discount = config.line.discountWhereGiven ? num(l.discount) : l.discount
    out.taxRate = l.taxRate
    out.taxAmount = a.taxAmount
    out.lineTotal = a.lineTotal
    if (hasAccountId) out.accountId = l.accountId || undefined
    out.warehouseId = l.warehouseId || undefined
    out.priceExplanation = l.priceExplanation || undefined
    // Preserve ORD-linkage on edit — dropping these would detach the line from its
    // order reservation/receipt and the next order sync would release it.
    if (l.orderRef) out.orderRef = l.orderRef
    if (l.sourceText) out.sourceText = l.sourceText
    if (l.priceUnstated && !l.unitPrice) out.priceUnstated = true
    if (l.cashSaleLineId) out.cashSaleLineId = l.cashSaleLineId
    return out
  })
}

/**
 * The lines a credit or debit note starts with once the user picks the invoice it corrects
 * (FR-22.4): what was sold, as it was sold. The line's discount and unit come along — the copy
 * used to zero the discount and drop the unit, so a note on a discounted sale credited the
 * undiscounted price and every line became „бр." (B-6).
 *
 * Each line is marked `loaded`: the price is the invoice's, and a price editor must not swap it
 * for whatever the article resolves to today. And `chargedPrice` (#1339): nothing that re-prices the
 * lines in bulk touches it either, neither a pick of the customer (`reResolveLinePrices`, which
 * re-priced a hand-picked invoice's lines at today's selling price) nor „Automatic" for all lines.
 * Only another article on the line, or a price the user chooses, replaces it. Order and reservation
 * references stay behind — only a sales invoice may consume a reservation (the API refuses them on a note).
 */
export function linesFromRelatedInvoice(lines: any[] | undefined): Array<LineInput & { loaded: true; chargedPrice: number; invoiceText?: string }> {
  return (lines || []).map((l: any) => ({
    productId: l.productId ? String(l.productId) : undefined,
    description: l.description || '',
    quantity: num(l.quantity),
    unit: l.unit || 'pcs',
    unitPrice: num(l.unitPrice),
    discount: num(l.discount),
    taxRate: num(l.taxRate),
    warehouseId: l.warehouseId ? String(l.warehouseId) : undefined,
    resolvedPrice: num(l.unitPrice),
    loaded: true as const,
    chargedPrice: num(l.unitPrice),
    ...(l.productId ? {} : { invoiceText: l.description || '' }), // #1789: a line of text is told by them, whatever it says on the note
  }))
}

/**
 * The contact of a document as its one read (`GET /invoices/:id`) gives it: named (`{ _id, companyName… }`) when it
 * exists, else the stored id.
 */
function contactIdOf(contact: unknown): string {
  if (contact && typeof contact === 'object') return String((contact as { _id: unknown })._id)
  return contact ? String(contact) : ''
}

/**
 * A credit or debit note started FROM an issued invoice (FR-22.21: „Кредитно известие" /
 * „Дебитно известие" on the invoice): everything the note takes from it — the customer, the
 * invoice it corrects, its currency and how it was paid, and its lines as they were sold
 * (`linesFromRelatedInvoice`). The user then keeps what is returned or charged.
 *
 * The currency is the invoice's: a note corrects amounts in the currency they were charged in,
 * and starting from the org's base currency put a USD invoice's note in EUR.
 *
 * `notes`: the invoice's other notes, where it has a discount of the whole: what they took is theirs (#1789).
 */
export function noteFromInvoice(invoice: any, baseCurrency: string | undefined, notes: InvoiceNotes = NO_NOTES): Required<Pick<DocumentFormState, 'contactId' | 'relatedInvoiceId' | 'currency' | 'exchangeRate' | 'paymentMethod' | 'documentDiscount' | 'lines'>> & { sourceRoundsLines: boolean; invoiceDiscount: InvoiceDiscount | null } {
  const lines = linesFromRelatedInvoice(invoice?.lines)
  const invoiceDiscount = invoice ? invoiceDiscountOf(invoice, notes, baseCurrency) : null
  return {
    contactId: contactIdOf(invoice?.contactId),
    relatedInvoiceId: String(invoice?._id ?? ''),
    currency: invoice?.currency || '',
    exchangeRate: documentRate(invoice ?? {}, baseCurrency), // #1587: a new document in the org's own currency has none
    paymentMethod: invoice?.paymentMethod || '',
    lines,
    // #1784: a note over the whole invoice comes to what it charged; one for a part takes its lines' share (#1789).
    documentDiscount: invoiceDiscount ? noteShareOf(invoiceDiscount, lines, documentRoundsLines(invoice), invoice, baseCurrency) : 0,
    invoiceDiscount,
    // #1537: a note is reckoned by its invoice's rule, so a full credit equals the invoice.
    sourceRoundsLines: documentRoundsLines(invoice),
  }
}

/** #1580: the goods a bill's document prints no price for, by name, once each: '' when there are none. */
export function unpricedGoods(lines: LineInput[] | undefined): string {
  return [...new Set((lines ?? []).filter(l => l.priceUnstated && l.productId && !num(l.unitPrice)).map(l => `„${l.description}“`))].join(', ')
}

/**
 * FR-22.24 — „Копирай": a new draft that starts as another document — the same partner, lines,
 * prices, method, terms and notes — dated today and numbered when it is saved. Left behind: what
 * belongs to the original alone — its numbers and dates, the supplier's own invoice number, the
 * reservations its lines consumed (a copy must not draw on them a second time), the import's OCR
 * wording, and its print notes.
 */
export function copyOfDocument(doc: any, baseCurrency: string | undefined): Required<Pick<DocumentFormState, 'contactId' | 'relatedInvoiceId' | 'currency' | 'exchangeRate' | 'paymentMethod' | 'notes' | 'terms' | 'footer' | 'reason' | 'placeOfTransaction' | 'tags' | 'documentDiscount' | 'lines'>> & { billingAddress?: BillingAddress } {
  const b = doc?.billingAddress
  return {
    contactId: contactIdOf(doc?.contactId),
    relatedInvoiceId: doc?.relatedInvoiceId ? String(doc.relatedInvoiceId) : '',
    currency: doc?.currency || '',
    exchangeRate: documentRate(doc ?? {}, baseCurrency),
    paymentMethod: doc?.paymentMethod || '',
    notes: doc?.notes || '',
    terms: doc?.terms || '',
    footer: doc?.footer || '',
    reason: doc?.reason || '',
    placeOfTransaction: doc?.placeOfTransaction || '',
    tags: Array.isArray(doc?.tags) ? [...doc.tags] : [],
    documentDiscount: wholeDiscountOf(doc),
    ...(b ? { billingAddress: { street: b.street || '', city: b.city || '', state: b.state || '', postalCode: b.postalCode || '', country: b.country || '' } } : {}),
    lines: (doc?.lines || []).map((l: any) => ({
      productId: l.productId ? String(l.productId) : undefined,
      description: l.description || '',
      quantity: num(l.quantity),
      unit: l.unit || 'pcs',
      unitPrice: num(l.unitPrice),
      discount: num(l.discount),
      taxRate: num(l.taxRate),
      warehouseId: l.warehouseId ? String(l.warehouseId) : undefined,
      priceExplanation: l.priceExplanation || undefined,
      // #1580: its goods come in as the original's do, never at a 0 nobody stated.
      ...(l.priceUnstated && !num(l.unitPrice) ? { priceUnstated: true } : {}),
      resolvedPrice: num(l.unitPrice),
      // The copied price is the document's: the price editor must not swap it for today's.
      loaded: true,
    })),
  }
}

/**
 * Whether a document's lines take their price from `/pricing/resolve`. That endpoint walks the
 * SALES chain (selling price → category → tag → tier → contact), so only a document priced from
 * the selling price may use it. A purchase document keeps the article's purchase price: resolving
 * there replaced the supplier's price with what we sell the article for (B-10).
 */
export function resolvesSalesPrice(config: Pick<DocumentTypeConfig, 'priceField'>): boolean {
  return config.priceField === 'sellingPrice'
}

/**
 * productUpdates[] for the with-product-update flow: one entry per filled line that changes its
 * product, carrying only what changed from what the line was seeded with — the receipt form
 * builds its payload with the same rules (`ui-shared/composables/gr-product-update.ts`).
 */
export function buildProductUpdates(lines: LineInput[] | undefined): Record<string, any>[] {
  return buildGRProductUpdates(filledLines(lines))
}

/**
 * Build the create/update request body for `config`'s document type.
 *
 * Returns a plain object that may contain `undefined`-valued keys; on the wire those are
 * dropped by JSON serialisation (the omit-when-empty behaviour). Callers must NOT strip
 * undefined themselves — that mirrors how axios sends it.
 *
 * `stored`: the document as it was read, on an edit (#1784).
 */
export function buildPayload(
  state: DocumentFormState,
  config: DocumentTypeConfig,
  rounds = false,
  stored?: StoredDocument | null,
): Record<string, any> {
  const pc = config.payload
  const whole = num(state.documentDiscount)
  const totals = computeTotals(state.lines, config, rounds, { whole, stored })
  // #1784: a discount of the whole document that is there, or was, is said, with the VAT under it. A bill speaks of
  // discounts only then: without one its request is what it always was, and the server tells a page that knows none by it.
  const saysWhole = config.docType !== 'cash_sale' && (whole !== 0 || wholeDiscountOf(stored) > 0)
  const billDiscount = saysWhole || filledLines(state.lines).some(l => num(l.discount) !== 0) || hasDiscounts(stored)
  const saysDiscount = config.line.hasDiscount && (!config.line.discountWhereGiven || billDiscount)
  const saysTotals = saysWhole || (!!config.line.discountWhereGiven && billDiscount)
  const subtotal = round2(totals.subtotal)
  const total = round2(totals.total)
  const exchangeRate = pc.exchangeRateFallback
    ? (num(state.exchangeRate) || 1)
    : state.exchangeRate

  const p: Record<string, any> = {}

  // identity
  p.contactId = pc.contactIdOmitEmpty ? (state.contactId || undefined) : state.contactId
  p.type = config.apiType
  p.direction = config.direction

  // header extras
  // The supplier's own invoice number is stored in `reference` — that is the field the
  // model has, the controller accepts, and the Bills list renders under "Supplier Invoice #".
  // Emitting `supplierInvoiceNumber` alone silently dropped it (not in the body schema).
  if (pc.emitSupplierInvoiceNumber) {
    p.reference = state.supplierInvoiceNumber
    p.supplierInvoiceNumber = state.supplierInvoiceNumber
  }
  if (pc.emitRelatedInvoiceId) p.relatedInvoiceId = state.relatedInvoiceId

  // dates
  if (pc.emitDateField) p.date = state.issueDate
  if (pc.emitIssueDate) p.issueDate = state.issueDate
  if (pc.emitDueDate) {
    p.dueDate = pc.dueDateFallbackToIssue ? (state.dueDate || state.issueDate) : state.dueDate
  }
  // A proforma's validity is its `dueDate`: the model has no `validUntil`, so sent under its own
  // name the date was dropped and the server stored the issue date instead (B-11).
  if (pc.emitValidUntil) p.dueDate = state.validUntil || state.issueDate

  // payment
  if (pc.emitPaymentMethod) p.paymentMethod = state.paymentMethod

  // signature footer (Съставил / Място на сделката) — emitted when present
  if ((state as any).preparedBy) p.preparedBy = (state as any).preparedBy
  if ((state as any).placeOfTransaction) p.placeOfTransaction = (state as any).placeOfTransaction

  // money
  p.currency = state.currency
  p.exchangeRate = exchangeRate

  // lines + totals
  p.lines = buildPayloadLines(state.lines, config, rounds, saysDiscount)
  p.subtotal = subtotal
  if (config.totals.emitDiscountTotal || saysTotals) p.discountTotal = round2(totals.discountTotal)
  if (config.totals.emitTaxTotal || saysTotals) p.taxTotal = round2(totals.taxTotal)
  p.total = total
  if (config.totals.emitTotalBase) p.totalBase = round2(total * num(exchangeRate))

  // free-text fields
  for (const f of pc.textFields) {
    const v = (state as any)[f] ?? ''
    p[f] = pc.omitEmptyText ? (v || undefined) : v
  }

  // billing address (sales invoice)
  if (pc.emitBillingAddress) {
    const b = state.billingAddress || {}
    p.billingAddress = {
      street: b.street,
      city: b.city,
      state: b.state || undefined,
      postalCode: b.postalCode,
      country: b.country,
    }
  }

  // tags
  p.tags = state.tags || []

  return p
}
