/**
 * Canonical contracts for the document-import engine.
 *
 * `DocumentExtraction` mirrors `packages/ocr-server/src/schema.ts` — the sidecar is a
 * separate deployable with its own package.json, so the shape is declared on both sides
 * and kept honest by a parity unit test. This copy is the authority for the app.
 *
 * `MappedInvoice` / `MappedMovement` are deliberately FORM-shaped: the same object feeds
 * the batch path (persisted as a draft) and the single-document path (merged into an open
 * form via a field diff), so a mapping is never translated twice.
 */

export interface Party {
  name?: string | null
  /** ЕИК / БУЛСТАТ (registration number, no prefix). */
  company_id?: string | null
  /** ИН по ДДС (with country prefix, e.g. BG123456786). */
  vat_id?: string | null
  address?: string | null
  city?: string | null
  iban?: string | null
}

export interface ExtractedLineItem {
  description: string
  quantity?: number | null
  unit?: string | null
  unit_price?: number | null
  /** Percentage, e.g. 20. */
  vat_rate?: number | null
  total?: number | null
  /**
   * Extra price columns a стокова разписка carries per item: the supplier cost under
   * "Цена" plus the sale tiers "Цена 1".."Цена N". Absent on invoices.
   */
  prices?: Record<string, number> | null
}

/** What kind of legacy document the text came from. Drives profile + mapping. */
export type DocKind =
  | 'invoice'          // ФАКТУРА (either direction)
  | 'goods_receipt'    // стокова разписка (stokrazp) — receipt IN
  | 'correction'       // stokrazp "2000 КОРЕКЦИЯ" — signed quantities
  | 'transfer_note'    // складова разписка (sklrazp) — transfer OUT
  | 'issue_note'       // искане за отпускане на материали (sklisk) — write-off OUT
  | 'cash_register'    // salesAnalysis (XLSX)
  | 'store_operations' // storeOperations (XLSX)
  | 'unknown'

export interface DocumentExtraction {
  document_number?: string | null
  /** ISO 8601 YYYY-MM-DD. */
  issue_date?: string | null
  due_date?: string | null
  /** ISO 4217, e.g. EUR / BGN. */
  currency?: string | null
  /** e.g. 1.95583 when a EUR invoice quotes лв. */
  exchange_rate?: number | null
  supplier: Party
  customer: Party
  line_items: ExtractedLineItem[]
  net_total?: number | null
  vat_total?: number | null
  gross_total?: number | null
  /** A discount on the whole document, in percent, where its source states one (#1535). */
  discount_percent?: number | null
  payment_terms?: string | null
  notes?: string | null
  // ── stock-note extras (absent on invoices) ──
  doc_kind?: DocKind | null
  /** Source store as printed on the note (сладова разписка / искане). */
  warehouse_from?: string | null
  /** Destination store as printed on the note (стокова разписка). */
  warehouse_to?: string | null
  /** True for a "2000 КОРЕКЦИЯ" stokrazp, whose quantities may be negative. */
  correction?: boolean | null
}

export interface ValidationCheck {
  check: string
  status: 'pass' | 'fail' | 'warn' | 'skip'
  details: string
}

export interface ValidationResult {
  status: 'valid' | 'needs_review'
  checks: ValidationCheck[]
}

export interface DraftResult {
  extraction: DocumentExtraction
  validation: ValidationResult
  model: string
  engine: string
  /** Which extraction profile the sidecar used. */
  profile?: string
}

// ── mapped output ────────────────────────────────────────────────────────────

/** How a line got its product. `null` when nothing matched (stays free-text). */
export type MatchedBy = 'alias' | 'exact' | 'ws' | 'token' | 'ai' | null

export interface MappedInvoiceLine {
  productId?: string
  description: string
  quantity: number
  unit: string
  unitPrice: number
  discount: number
  taxRate: number
  taxAmount: number
  lineTotal: number
  warehouseId?: string
  /** Original OCR wording, round-tripped verbatim — feeds supplier alias learning. */
  sourceText?: string
  /** #1580: a bill's line the document prints neither a price nor a value for (`IInvoiceLine.priceUnstated`). */
  priceUnstated?: boolean
  /** #1530: the price the document prints, where `unitPrice` was derived from the line's value. For the review only. */
  printedPrice?: number
  orderRef?: {
    orderId?: string
    groupId?: string
    lineId?: string
    allocationId?: string
    reservationId?: string
    internalOrderId?: string
    internalOrderLineId?: string
  }
}

/** Form-shaped invoice mapping. Mirrors the invoicing `DocumentFormState` + `LineInput[]`. */
export interface MappedInvoice {
  /**
   * #1535: the lines came to `amount` (without VAT) more than the document's net, and were reduced by `percent`, which the
   * document does not state. A guess for a person to check: the document is not pre-selected for a commit.
   */
  guessedDiscount?: { percent: number; amount: number }
  type: string
  direction: 'outgoing' | 'incoming'
  contactId?: string
  /** #1700: the contact was found by a part of its name alone: a guess, which says nothing of whose document this is. */
  contactGuess?: string
  /** #484: a matched contact's empty fields the document fills, written at commit (`settleMappedContact`). */
  contactFill?: import('./matching.js').ContactFill
  /** #484: a counterparty no contact matched, created at commit after matching it again. */
  newContact?: import('./matching.js').NewContact
  /** Display name of the resolved counterparty — the review table and field diff show this. */
  contactName?: string
  /** The legacy/supplier document number — becomes the issued number on convert. */
  reference?: string
  /** Credit/debit note only: the legacy number of the document it corrects („Известие към:"). */
  relatedReference?: string
  issueDate?: string
  dueDate?: string
  currency: string
  exchangeRate: number
  paymentMethod?: string
  notes?: string
  terms?: string
  preparedBy?: string
  placeOfTransaction?: string
  billingAddress?: { street: string; city: string; state?: string; postalCode: string; country: string }
  lines: MappedInvoiceLine[]
  subtotal: number
  taxTotal: number
  total: number
  orderId?: string
  orderGroupId?: string
  tags: string[]
}

export interface MappedMovementLine {
  productId?: string
  productName: string
  quantity: number
  unitCost: number
  /** #1530: the price the document prints, for the review only. `unitCost` of a known product is OUR average cost. */
  printedPrice?: number
  /** #1571: `unitCost` is 0 because the document prints a value of 0 for it, not because nobody knows its cost. */
  free?: boolean
  /** #1602: `unitCost` is what the document says the goods cost, and moves the article's average. Kept on the booked line. */
  documentCost?: boolean
  /** #1602: `unitCost` is the article's average, which stays. Read again as it is booked: a document before it in the batch may have moved it. */
  atAverage?: boolean
  /** #1602: beside `atAverage`, a cost the document states that is not certain. It counts only when a person takes it (`takeStatedCosts`). */
  statedCost?: number
  /**
   * Such a cost that is the very average of now: there is nothing to ask. ⚠ But a document's own goods may have made that
   * average, so a new version of it is compared by what is stated (`files/doc-reconcile.service`).
   */
  statedAsAverage?: number
  /** Staged product-master edits (goods receipts with price columns). */
  productUpdate?: Record<string, any>
  priceTiers?: Array<{ name: string; percent: number; finalPrice: number; manualOverride: boolean; contactIds?: string[]; tags?: string[] }>
  sourceText?: string
}

/** A catalog-new product a goods receipt wants to create before booking its quantity. */
export interface NewProductDraft {
  name: string
  unit: string
  cost: number
  selling?: number
  tiers: Record<string, number>
}

/** Form-shaped movement mapping. Mirrors `MovementFormView`'s `form`. */
export interface MappedMovement {
  type: 'receipt' | 'dispatch' | 'transfer' | 'adjustment' | 'return'
  date?: string
  fromWarehouseId?: string
  toWarehouseId?: string
  contactId?: string
  /** #1700: as `MappedInvoice.contactGuess`. */
  contactGuess?: string
  /** #1700: the partner the note prints, where no contact is found for it. It tells two suppliers apart, and is not stored. */
  contactName?: string
  /** #484: the partner's empty fields the note fills, written at commit. A partner is never created. */
  contactFill?: import('./matching.js').ContactFill
  /** Carries the idempotency marker, e.g. "Доставки — 2026-07-27 (stokrazp:3000619107)". */
  notes: string
  /** The marker alone, for duplicate detection. */
  marker: string
  /** The source document's file stem — "stokrazp_3000619317" — persisted on the movement. */
  reference?: string
  /** The document names this warehouse, and it is one of ours. Else it is the one the import chose. */
  namesWarehouse?: boolean
  lines: MappedMovementLine[]
  totalAmount: number
  newProducts: NewProductDraft[]
}

// ── analysis envelope ────────────────────────────────────────────────────────

export interface LineDiagnostic {
  sourceText: string
  matched: boolean
  productId?: string
  matchedBy: MatchedBy
  /** Present when the line found no product but the source carries enough to create one. */
  candidateNew?: NewProductDraft
}

export interface ContactSuggestion {
  name: string
  eik?: string
  vat?: string
  address?: string
  city?: string
  /** Set when an existing contact matched — the UI can select it rather than create. */
  existingId?: string
  existingName?: string
}

export interface DuplicateHit {
  id: string
  number: string
  status?: string
  reason: string
  /** #1763: the deliveries entered by hand that the question is about: a person says of each whether it is this one. */
  hand?: HandDelivery[]
}
/** A delivery in the system, as a person knows it again. */
export interface HandDelivery {
  id: string; number: string; date: string
  supplier: string | null
  warehouse: string | null
  quantity: number; articles: number
  /** Not confirmed: its goods are not in stock, and no paper is kept with it before they are. */
  draft?: true
}

/** One analyzed source file. Returned by /analyze — nothing here is persisted. */
export interface AnalyzedDoc {
  fileId: string
  filename: string
  docKind: DocKind
  direction?: 'outgoing' | 'incoming'
  /** Direction/identity could not be established from the org's ЕИК — needs review. */
  uncertain?: boolean
  validation?: ValidationResult
  /** #1530: the figures that do not add up (`arithmetic.ts`). Empty: they do. */
  arithmetic?: import('./arithmetic.js').ArithmeticMismatch[]
  /** #1530: its lines were compared with a total it prints. False: a scan of it has to be compared by a person. */
  summed?: boolean
  duplicate?: DuplicateHit
  mapped?: MappedInvoice | MappedMovement
  /**
   * Additional movements the same document produces. Only a "2000 КОРЕКЦИЯ" uses this: its
   * increases and decreases book as two movements, because a movement's type carries the
   * sign, not its quantities.
   */
  extraMovements?: MappedMovement[]
  /**
   * The document was read completely and has nothing to book — a PRICE-ONLY стокова разписка,
   * whose Кол column is empty throughout and whose footer is zero. Distinct from an error: there
   * is no movement because the document delivers nothing, not because it could not be read.
   */
  nothingToMove?: boolean
  /**
   * The price-only document's lines, carrying the sale prices it restates. Present with
   * `nothingToMove` on receipt-side families; the commit applies them, which is the document's
   * entire purpose. It has to travel on the analysis because there is no movement to hang it on.
   */
  priceOnly?: MappedMovementLine[]
  diagnostics: {
    perLine: LineDiagnostic[]
    contactSuggestion?: ContactSuggestion
    warnings: string[]
  }
  error?: string
}

/** Which surface an import is targeting. */
export type ImportTarget = 'sales_invoice' | 'bill' | 'cash_sale' | 'movement'
