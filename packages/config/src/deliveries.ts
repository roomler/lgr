import { QTY_DECIMALS, roundTo } from './price-precision'

/**
 * FR-35: deliveries of a sales document, their handover protocols (PPP) and certificates (CERT). The rules the server,
 * the web app and the tests read alike. Import-pure.
 *
 * A delivery is paperwork only (R1): it moves no stock and touches no ledger.
 */

/** R2: the documents that are delivered: sales invoices (a cash sale's invoice too), credit notes, debit notes. */
export const DELIVERY_DOCUMENT_TYPES = ['invoice', 'credit_note', 'debit_note'] as const

/** R2: whether a document is delivered by deliveries. Every other one keeps its one-per-document CERT/PPP print. */
export function inDeliveryScope(doc: { type?: string | null; direction?: string | null } | null | undefined): boolean {
  return doc?.direction === 'outgoing' && (DELIVERY_DOCUMENT_TYPES as readonly string[]).includes(String(doc?.type))
}

/** The document statuses a delivery cannot be made for: not issued yet, or reversed. */
export const UNDELIVERABLE_STATUSES = ['draft', 'voided', 'cancelled'] as const

export type DeliveryStatus = 'none' | 'partial' | 'full'
export const DELIVERY_STATUSES: readonly DeliveryStatus[] = ['none', 'partial', 'full']

/** The payment method keys a document carries (`Invoice.paymentMethod`, `payments[].method`). */
export const PAYMENT_METHOD_KEYS = ['cash', 'bank_transfer', 'card', 'cash_on_delivery', 'other', 'mobile', 'voucher'] as const

/** R6: what an org that never chose requires. Cash on delivery is delivered when paid, so it is not in it. */
export const DEFAULT_DELIVERY_REQUIRED_METHODS: readonly string[] = ['bank_transfer']

/** R6: the methods whose documents must be delivered, as the org set them (`settings.invoicing`), else the default. */
export function deliveryRequiredMethodsOf(org: { settings?: { invoicing?: { deliveryRequiredPaymentMethods?: unknown } | null } | null } | null | undefined): string[] {
  const set = org?.settings?.invoicing?.deliveryRequiredPaymentMethods
  return Array.isArray(set) ? set.map(String) : [...DEFAULT_DELIVERY_REQUIRED_METHODS]
}

/** How a document is paid: its header's method, else the methods of its payments. */
export function paymentMethodsOf(doc: { paymentMethod?: string | null; payments?: Array<{ method?: string | null }> | null }): string[] {
  if (doc?.paymentMethod) return [doc.paymentMethod]
  return [...new Set((doc?.payments ?? []).map(p => p?.method).filter((m): m is string => !!m))]
}

/** R6: whether this document must be delivered (shown, never blocking). */
export function deliveryRequired(
  doc: { type?: string | null; direction?: string | null; status?: string | null; paymentMethod?: string | null; payments?: Array<{ method?: string | null }> | null },
  methods: readonly string[],
): boolean {
  if (!inDeliveryScope(doc) || (UNDELIVERABLE_STATUSES as readonly string[]).includes(String(doc.status))) return false
  return paymentMethodsOf(doc).some(m => methods.includes(m))
}

/** A document line's key on a delivery: its id, or its index when lines carry none. */
export function lineKeyOf(line: { _id?: unknown; id?: unknown } | null | undefined, index: number): string {
  const id = line?._id ?? line?.id
  return id ? String(id) : String(index)
}

const qty = (n: unknown) => roundTo(Number(n) || 0, QTY_DECIMALS)

/** A line's quantity to deliver: a line of zero or less delivers nothing. */
export function deliverableQuantity(line: { quantity?: unknown }): number {
  const q = qty(line?.quantity)
  return q > 0 ? q : 0
}

export interface DeliveryLineProgress {
  lineId: string
  index: number
  productId?: string
  name: string
  unit: string
  /** What the document says. */
  quantity: number
  /** What its active deliveries handed over. */
  delivered: number
  /** What is still to deliver: never below zero, an over-delivery left by an edit of the document reads as none. */
  remaining: number
}

/**
 * Per line of a document, what its active deliveries handed over and what remains, and the document's delivery status:
 * `none` when nothing deliverable was delivered, `full` when nothing deliverable remains, else `partial`.
 */
export function deliveryProgress(
  lines: ReadonlyArray<{ _id?: unknown; id?: unknown; productId?: unknown; description?: string; unit?: string; quantity?: unknown }> | null | undefined,
  deliveries: ReadonlyArray<{ status?: string; lines?: ReadonlyArray<{ lineId?: string; quantity?: unknown }> }>,
): { lines: DeliveryLineProgress[]; status: DeliveryStatus } {
  const delivered = new Map<string, number>()
  for (const d of deliveries) {
    if (d.status && d.status !== 'active') continue
    for (const l of d.lines ?? []) delivered.set(String(l.lineId), qty((delivered.get(String(l.lineId)) ?? 0) + qty(l.quantity)))
  }
  const out: DeliveryLineProgress[] = (lines ?? []).map((l, index) => {
    const lineId = lineKeyOf(l, index)
    const quantity = deliverableQuantity(l)
    const done = delivered.get(lineId) ?? 0
    return {
      lineId,
      index,
      ...(l.productId ? { productId: String(l.productId) } : {}),
      name: l.description ?? '',
      unit: l.unit ?? '',
      quantity,
      delivered: done,
      remaining: Math.max(0, qty(quantity - done)),
    }
  })
  const deliverable = out.filter(l => l.quantity > 0)
  const any = deliverable.some(l => l.delivered > 0)
  const status: DeliveryStatus = !any ? 'none' : deliverable.every(l => l.remaining === 0) ? 'full' : 'partial'
  return { lines: out, status }
}

/**
 * A save of a document's lines makes new line ids (the body carries none), and a delivery names its lines by id. So a
 * document with deliveries keeps each line's id where the line at the same place is the same article (or, with none,
 * the same text): an edit of a price or a quantity leaves its deliveries pointing at it. A line moved, replaced or
 * removed gets a new id, and what was delivered of the old one no longer counts against any line.
 */
export function keepDeliveredLineIds<T extends Record<string, any>>(lines: T[], stored: ReadonlyArray<Record<string, any>> | null | undefined): T[] {
  return lines.map((line, i) => {
    const was = stored?.[i]
    const id = was?._id ?? was?.id
    if (!was || !id || line?._id) return line
    const article = (l: any) => (l?.productId ? String(l.productId?._id ?? l.productId) : '')
    const same = article(line) || article(was) ? article(line) === article(was) : String(line?.description ?? '') === String(was?.description ?? '')
    return same ? { ...line, _id: id } : line
  })
}
