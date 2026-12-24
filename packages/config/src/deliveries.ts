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

/**
 * #1620: whether a document is voided and deliveries or certificates of it still stand: a void whose storno of them
 * failed (R5; the server's word is `hasActiveDeliveries`, and every write of a delivery keeps the two counts). Voiding
 * it again finishes the storno, and only then.
 */
export function voidUnfinished(
  doc: { type?: string | null; direction?: string | null; status?: string | null; deliveryCount?: number | null; certificateCount?: number | null } | null | undefined,
): boolean {
  return inDeliveryScope(doc) && doc?.status === 'voided' && ((doc.deliveryCount ?? 0) > 0 || (doc.certificateCount ?? 0) > 0)
}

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

/** What a line is: its article, or, a line with none, its text. Two lines are "the same line" only when this agrees. */
function articleOf(l: Record<string, any> | null | undefined): string {
  const p = l?.productId
  if (p) return `p:${String(p?._id ?? p)}`
  return `t:${String(l?.description ?? '').trim()}`
}

/**
 * A save of a document's lines makes new line ids (the web form sends none), and a delivery names its lines by id. So
 * an issued sales document keeps each stored line's id on the line of the edit that is the SAME article (or, a line
 * with none, the same text), whatever its place:
 *  1. a line that sends a stored line's id (`_id`) keeps it, when that stored line is the same article;
 *  2. else the stored line at the same place, when it is the same article and not taken;
 *  3. else the first stored line of that article not taken.
 * Each stored id goes to one line at most. A sent id that names no stored line of the same article is dropped: a body
 * never points a delivery at another article. A line inserted anywhere, or moved, leaves the others their ids; a line of
 * an article the document had not gets a new id. Whether the edit may stand against what was delivered is
 * `deliveredLinesRefusal`'s.
 */
export function keepDeliveredLineIds<T extends Record<string, any>>(lines: T[], stored: ReadonlyArray<Record<string, any>> | null | undefined): T[] {
  const was = (stored ?? []).map(s => ({ id: s?._id ?? s?.id, article: articleOf(s) }))
  const taken = new Set<number>()
  const assigned: Array<unknown> = lines.map(() => undefined)
  const take = (i: number, j: number) => { taken.add(j); assigned[i] = was[j]!.id }
  const fits = (i: number, j: number) => j >= 0 && j < was.length && !taken.has(j) && !!was[j]!.id && was[j]!.article === articleOf(lines[i])
  // 1. an id the line sends.
  lines.forEach((l, i) => {
    const sent = l?._id ?? l?.id
    if (!sent) return
    const j = was.findIndex(w => w.id && String(w.id) === String(sent))
    if (fits(i, j)) take(i, j)
  })
  // 2. the same place.
  lines.forEach((_, i) => { if (assigned[i] === undefined && fits(i, i)) take(i, i) })
  // 3. the first of the same article.
  lines.forEach((_, i) => {
    if (assigned[i] !== undefined) return
    const j = was.findIndex((_w, k) => fits(i, k))
    if (j >= 0) take(i, j)
  })
  return lines.map((line, i) => {
    const { _id: _sent, id: _sentId, ...rest } = (line ?? {}) as Record<string, any>
    return (assigned[i] !== undefined ? { ...rest, _id: assigned[i] } : rest) as unknown as T
  })
}

export interface DeliveredLinesRefusal {
  code: 'delivered_line_removed' | 'below_delivered'
  message: string
  lineId: string
  /** What the document's active deliveries handed over of that line. */
  delivered: number
  /** `below_delivered`: what the edited line says. */
  quantity?: number
}

/**
 * An edit of an issued sales document may not take back what its deliveries handed over: a line with active
 * deliveries is neither removed nor brought below what they delivered of it, until those deliveries are reversed
 * (storno). `lines` are the edit's, after `keepDeliveredLineIds`; `stored` the document's lines before it; a delivery
 * line that names no stored line was orphaned already and is not this edit's.
 */
export function deliveredLinesRefusal(
  lines: ReadonlyArray<Record<string, any>>,
  stored: ReadonlyArray<Record<string, any>> | null | undefined,
  deliveries: ReadonlyArray<{ status?: string; lines?: ReadonlyArray<{ lineId?: string; name?: string; quantity?: unknown }> }>,
): DeliveredLinesRefusal | null {
  const storedIds = new Set((stored ?? []).map(s => s?._id ?? s?.id).filter(Boolean).map(String))
  const delivered = new Map<string, { quantity: number; name: string }>()
  for (const d of deliveries) {
    if (d.status && d.status !== 'active') continue
    for (const l of d.lines ?? []) {
      const key = String(l.lineId)
      if (!storedIds.has(key)) continue
      const was = delivered.get(key)
      delivered.set(key, { quantity: qty((was?.quantity ?? 0) + qty(l.quantity)), name: was?.name || String(l.name ?? '') })
    }
  }
  const byId = new Map(lines.filter(l => l?._id).map(l => [String(l._id), l]))
  for (const [lineId, { quantity: done, name }] of delivered) {
    if (!(done > 0)) continue
    const line = byId.get(lineId)
    if (!line) {
      return {
        code: 'delivered_line_removed', lineId, delivered: done,
        message: `„${name}": ${done} of it is already delivered, so the line stays on the document. Reverse (storno) its deliveries first to remove it.`,
      }
    }
    const quantity = deliverableQuantity(line)
    if (quantity < done) {
      return {
        code: 'below_delivered', lineId, delivered: done, quantity,
        message: `„${name}": ${done} is already delivered, so the line cannot say ${quantity}. Reverse (storno) the delivery first, or keep at least ${done}.`,
      }
    }
  }
  return null
}
