import { mongoose } from 'db/connection'
import { Contact, InternalOrder, Invoice, Order, Reservation } from 'db/models'
import { kindOfDocument, writesKind } from 'config/access'
import { logger } from '../logger/logger.js'
import { grantOf, type AccessCaller } from './access/evaluate.js'
import { createAuditEntry, type AuditEntry } from './audit-log.service.js'
import { partyMovesAlone } from './cash-register/immutability.js'
import { changeDocumentParty, type PartyChanged } from './document/party-change.js'
import { refuse, Refused } from './document/refused.js'
import { NOT_PAYMENT_RECEIPT } from './sale-counting.js'
import { OrdersFromProductsError, checkOrderReferences, customerOrderRefs, type OrderRefs } from './orders-from-products.service.js'

/**
 * #1391 (owner, 2026-12-19): the party of an order changes in EVERY status, and what the order made follows it, every
 * status, never upward. Only the party moves: no line, price, quantity or total, on the order or on what it made.
 *
 * - A customer order (ORDI): its `contactId`. Its reservations (`internalOrderId`) take the new client, so the rule
 *   that an ORDI's reservation names the ORDI's client (`order-reservations.service`, `reservation-ops#validateDemand`)
 *   still holds, and each sales document it made (`internalOrderId` on the head, `orderRef.internalOrderId` or a
 *   reservation of it on a line) goes through `changeDocumentParty`, which carries it on to that document's movements,
 *   receipts and notes.
 * - A supplier order (ORDO): one supplier group's `supplierId`. The bills of THAT group (`orderGroupId`, or a line's
 *   `orderRef.groupId`; a bill of the order that names no group of it, by the supplier it names, when no other group
 *   of the order names that supplier) go through `changeDocumentParty`. The other groups and their bills are
 *   untouched, and so are the sales invoices the order's reservations made (they are the clients'). Two groups of one
 *   order never take one supplier by a change (422).
 *
 * ⚠ A document follows ONLY if it named the order's OLD party, or already names the new one (coordinator's ruling on
 * #1397): one made out to a third party since, or naming nobody, keeps its party, and the 403 for a document the
 * person may not change counts only the documents that move. The same rule holds below them (`changeDocumentParty`).
 *
 * Every write is a compare-and-set on what it read, audited, and correlated by the order. A change already made is not
 * written again, and what still names the new party is walked again (its movements and receipts). ⚠ A later save does
 * NOT repair a walk left half done: a document the walk left still names the OLD party, which the order no longer
 * names, so a second change with the same party passes it by. Change that document itself. A document the walk could
 * not move (another write moved it meanwhile, a note that may not leave its invoice's contact) stays as it was and is
 * named in `kept`.
 */

/** What an order's party change wrote: the documents and what they carried, the reservations, and what it could not move. */
export interface OrderPartyChanged extends PartyChanged {
  reservations: number
  kept: Array<{ id: string; number: string; message: string }>
}

interface Options { audit?: (entry: AuditEntry) => unknown }

const NOTES = ['credit_note', 'debit_note']
const DOC_FIELDS = {
  type: 1, direction: 1, invoiceNumber: 1, contactId: 1, relatedInvoiceId: 1, orderGroupId: 1, 'lines.orderRef': 1,
} as const

const idStr = (v: any): string => (v == null ? '' : String(v?._id ?? v))
const validId = (v: unknown): v is string => typeof v === 'string' && mongoose.isValidObjectId(v) && /^[0-9a-f]{24}$/i.test(v)

/** A refusal of `checkOrderReferences` as the route answers it. */
async function referencesRefusal(orgId: string, refs: OrderRefs): Promise<Refused | null> {
  try {
    await checkOrderReferences(orgId, refs)
    return null
  } catch (e) {
    if (e instanceof OrdersFromProductsError) return refuse(e.statusCode, { message: e.message, ...e.details }) as Refused
    throw e
  }
}

/**
 * The documents a customer order made that follow its client, the head documents only: a receipt, a till storno and a
 * payment follow their document. Only one naming one of `parties` (the order's client before and after the change)
 * follows: one made out to a third client since keeps its party. Its notes are among them when they name the order;
 * `changeDocumentParty` reaches the rest from their invoice.
 */
export async function customerOrderDocuments(orgId: string, ordiId: string, parties: string[]): Promise<any[]> {
  const reservationIds = (await Reservation.find({ orgId, internalOrderId: ordiId }, { _id: 1 }).lean().exec())
    .map((r: any) => r._id)
  const or: Record<string, unknown>[] = [{ internalOrderId: ordiId }, { 'lines.orderRef.internalOrderId': ordiId }]
  if (reservationIds.length) or.push({ 'lines.orderRef.reservationId': { $in: reservationIds } })
  const docs = await Invoice.find({ orgId, direction: 'outgoing', ...NOT_PAYMENT_RECEIPT, $or: or }, DOC_FIELDS).lean().exec()
  const named = parties.filter(Boolean)
  return docs.filter((d: any) => partyMovesAlone(d) && named.includes(idStr(d.contactId)))
}

/**
 * The bills of one supplier group of an order that follow its supplier: those naming one of `parties` (the group's
 * supplier before and after the change) that name the group (on the head or on a line), and those of the order that
 * name no group of it, when no OTHER group of the order (`order`, as stored before the change) names their supplier:
 * such a bill is that group's as much as this one's, and keeps its party.
 */
export async function supplierGroupBills(orgId: string, order: any, groupId: string, parties: string[]): Promise<any[]> {
  const orderId = idStr(order._id)
  const docs = await Invoice.find(
    { orgId, direction: 'incoming', $or: [{ orderId: order._id }, { 'lines.orderRef.orderId': order._id }] },
    DOC_FIELDS,
  ).lean().exec()
  const groups: any[] = order.supplierGroups ?? []
  const groupIds = new Set(groups.map((g: any) => idStr(g._id)))
  const othersSuppliers = new Set(groups.filter((g: any) => idStr(g._id) !== groupId).map((g: any) => idStr(g.supplierId)))
  const named = parties.filter(Boolean)
  return docs.filter((d: any) => {
    if (!partyMovesAlone(d)) return false
    const contact = idStr(d.contactId)
    if (!named.includes(contact)) return false
    const marks = new Set<string>()
    if (d.orderGroupId) marks.add(idStr(d.orderGroupId))
    for (const l of d.lines ?? []) {
      const ref = l?.orderRef
      if (ref?.groupId && (!ref.orderId || idStr(ref.orderId) === orderId)) marks.add(idStr(ref.groupId))
    }
    if (marks.has(groupId)) return true
    if ([...marks].some((m) => groupIds.has(m))) return false
    return !othersSuppliers.has(contact)
  })
}

/**
 * 422 when `supplierId` is the supplier of another group of the order than `groupId`, `groups` being the groups as
 * they will stand (a full save's body: a swap of two groups' suppliers passes). Two groups of one supplier would
 * leave a bill naming no group of the order without a group to follow.
 */
export async function sharedSupplierRefusal(
  orgId: string, groups: ReadonlyArray<{ _id?: unknown; supplierId?: unknown }>, groupId: string, supplierId: string,
): Promise<Refused | null> {
  const at = groups.findIndex((g) => idStr(g?._id).toLowerCase() !== groupId && idStr(g?.supplierId).toLowerCase() === supplierId)
  if (at < 0) return null
  const c: any = await Contact.findOne({ _id: supplierId, orgId }, { companyName: 1, firstName: 1, lastName: 1 }).lean().exec()
  const name = c?.companyName || [c?.firstName, c?.lastName].filter(Boolean).join(' ') || 'This supplier'
  return refuse(422, {
    code: 'supplier_in_another_group',
    message: `${name} is already the supplier of group ${at + 1} of this order: pick another supplier, or change that group`,
  }) as Refused
}

/**
 * 403 when the person may not change one of these documents (FR-27.6: a sale's party is `sales-docs`', a bill's
 * `bills`'): the order's change would move it, so it is refused before anything is written.
 */
export function documentsRefusal(user: AccessCaller | null | undefined, docs: any[], to?: string): Refused | null {
  const grant = grantOf(user)
  if (grant.all) return null
  for (const d of docs) {
    // A document already naming the new party does not move: it asks nothing of the person.
    if (to && idStr(d.contactId) === to) continue
    const kind = kindOfDocument(d)
    if (writesKind(grant, kind, 'edit')) continue
    const feature = kind === 'sales' ? 'sales-docs' : kind
    return refuse(403, {
      code: 'capability_required',
      capabilities: [`${feature}.edit`],
      message: `The order made ${d.invoiceNumber}, which your role may not change: its contact would change with the order's`,
    }) as Refused
  }
  return null
}

/** Each document through `changeDocumentParty`, notes last (they then find their invoice already moved). */
async function moveDocuments(
  orgId: string, docs: any[], contactId: string, userId: string, correlationId: string, opts: Options, out: OrderPartyChanged,
): Promise<void> {
  const sorted = [...docs].sort((a, b) => Number(NOTES.includes(a.type)) - Number(NOTES.includes(b.type)))
  const moved = new Set<string>()
  for (const d of sorted) {
    const id = idStr(d._id)
    if (moved.has(id)) continue
    const r = await changeDocumentParty(orgId, id, contactId, userId, { correlationId, audit: opts.audit })
    if (r instanceof Refused) {
      const message = String((r.body as { message?: unknown })?.message ?? '')
      logger.warn({ orgId, documentId: id, status: r.statusCode, message }, 'order party change: a document kept its party')
      out.kept.push({ id, number: String(d.invoiceNumber ?? ''), message })
      continue
    }
    for (const x of r.documents) moved.add(x.id)
    out.documents.push(...r.documents)
    out.movements += r.movements
    out.receipts += r.receipts
  }
}

const emptyResult = (): OrderPartyChanged => ({ documents: [], movements: 0, receipts: 0, reservations: 0, kept: [] })

/**
 * What follows a customer order's client: its reservations, then the documents it made (`docs`, read before the
 * order's own write, by `customerOrderDocuments`). The order already names `contactId`.
 */
export async function carryCustomerOrderParty(
  orgId: string, ordi: { _id: unknown; orderNumber?: string }, contactId: string, userId: string, docs: any[], opts: Options = {},
): Promise<OrderPartyChanged> {
  const audit = opts.audit ?? createAuditEntry
  const out = emptyResult()
  const ordiId = idStr(ordi._id)
  const party = new mongoose.Types.ObjectId(contactId)
  // Every reservation of the order, every status: it names the order's client (`validateDemand`).
  const reservations: any[] = await Reservation.find(
    { orgId, internalOrderId: ordiId, contactId: { $ne: party } },
    { reservationNumber: 1, contactId: 1 },
  ).lean().exec()
  for (const r of reservations) {
    const res = await Reservation.updateOne({ _id: r._id, orgId, contactId: r.contactId }, { $set: { contactId: party } }).exec()
    if (res.modifiedCount !== 1) {
      logger.warn({ orgId, reservationId: idStr(r._id) }, 'order party change: a reservation changed since it was read and kept its client')
      continue
    }
    out.reservations++
    await audit({
      orgId, userId, action: 'update', module: 'invoicing', entityType: 'reservation', entityId: idStr(r._id),
      entityName: r.reservationNumber, correlationId: ordiId,
      changes: [{ field: 'contactId', oldValue: idStr(r.contactId) || null, newValue: contactId }],
    })
  }
  await moveDocuments(orgId, docs, contactId, userId, ordiId, opts, out)
  return out
}

/** What follows a supplier group's supplier: the group's bills (`docs`, read by `supplierGroupBills`). */
export async function carrySupplierGroupParty(
  orgId: string, order: { _id: unknown }, supplierId: string, userId: string, docs: any[], opts: Options = {},
): Promise<OrderPartyChanged> {
  const out = emptyResult()
  await moveDocuments(orgId, docs, supplierId, userId, idStr(order._id), opts, out)
  return out
}

/**
 * `PUT /invoicing/internal-orders/:id/contact`: the customer order's client, in any status, and what follows it.
 * 404 for an order or contact the org does not have, 422 for a contact that may not be a client, 403 for a document
 * it made that the person may not change, 409 when another write changed the client meanwhile.
 */
export async function changeCustomerOrderParty(
  orgId: string, ordiId: string, contactId: string, user: AccessCaller & { id: string }, opts: Options = {},
): Promise<{ internalOrder: any; changed: OrderPartyChanged } | Refused> {
  const audit = opts.audit ?? createAuditEntry
  if (!validId(ordiId)) return refuse(404, { message: 'Incoming order not found' }) as Refused
  // An id in capitals is the same id: compared as stored (lower case), it is no change.
  ordiId = ordiId.toLowerCase()
  const ordi: any = await InternalOrder.findOne({ _id: ordiId, orgId }, { orderNumber: 1, contactId: 1 }).lean().exec()
  if (!ordi) return refuse(404, { message: 'Incoming order not found' }) as Refused
  if (!validId(contactId)) return refuse(404, { code: 'client_not_found', message: 'Client not found' }) as Refused
  contactId = contactId.toLowerCase()
  const refused = await referencesRefusal(orgId, customerOrderRefs({ contactId }, ordi))
  if (refused) return refused
  const from = idStr(ordi.contactId)
  const docs = await customerOrderDocuments(orgId, ordiId, [from, contactId])
  const cannot = documentsRefusal(user, docs, contactId)
  if (cannot) return cannot

  if (from !== contactId) {
    const res = await InternalOrder.updateOne(
      { _id: ordi._id, orgId, contactId: ordi.contactId },
      { $set: { contactId: new mongoose.Types.ObjectId(contactId) } },
    ).exec()
    if (res.modifiedCount !== 1) {
      return refuse(409, { code: 'party_changed', message: `${ordi.orderNumber} was changed a moment ago: open it again` }) as Refused
    }
    await audit({
      orgId, userId: user.id, action: 'update', module: 'invoicing', entityType: 'internal_order', entityId: ordiId,
      entityName: ordi.orderNumber, correlationId: ordiId,
      changes: [{ field: 'contactId', oldValue: from || null, newValue: contactId }],
    })
  }
  const changed = await carryCustomerOrderParty(orgId, ordi, contactId, user.id, docs, opts)
  const internalOrder = await InternalOrder.findOne({ _id: ordiId, orgId }).lean().exec()
  return { internalOrder, changed }
}

/**
 * `PUT /invoicing/orders/:id/groups/:groupId/supplier`: one supplier group's supplier, in any status of the order,
 * and that group's bills with it. The refusals are `changeCustomerOrderParty`'s.
 */
export async function changeSupplierGroupParty(
  orgId: string, orderId: string, groupId: string, supplierId: string, user: AccessCaller & { id: string }, opts: Options = {},
): Promise<{ order: any; changed: OrderPartyChanged } | Refused> {
  const audit = opts.audit ?? createAuditEntry
  if (!validId(orderId)) return refuse(404, { message: 'Order not found' }) as Refused
  // An id in capitals is the same id: compared as stored (lower case).
  orderId = orderId.toLowerCase()
  groupId = String(groupId ?? '').toLowerCase()
  const order: any = await Order.findOne({ _id: orderId, orgId }, { orderNumber: 1, supplierGroups: 1 }).lean().exec()
  if (!order) return refuse(404, { message: 'Order not found' }) as Refused
  const gi = (order.supplierGroups ?? []).findIndex((g: any) => idStr(g._id) === groupId)
  if (gi < 0) return refuse(404, { message: 'Supplier group not found' }) as Refused
  const group = order.supplierGroups[gi]
  if (!validId(supplierId)) return refuse(404, { code: 'supplier_not_found', message: 'Supplier not found' }) as Refused
  supplierId = supplierId.toLowerCase()
  const from = idStr(group.supplierId)
  const refused = await referencesRefusal(orgId, {
    suppliers: [{ id: supplierId, at: `Group ${gi + 1}`, fresh: from !== supplierId }],
    clients: [], products: [], warehouses: [],
  })
  if (refused) return refused
  if (from !== supplierId) {
    const shared = await sharedSupplierRefusal(orgId, order.supplierGroups, groupId, supplierId)
    if (shared) return shared
  }
  const docs = await supplierGroupBills(orgId, order, groupId, [from, supplierId])
  const cannot = documentsRefusal(user, docs, supplierId)
  if (cannot) return cannot

  if (from !== supplierId) {
    const res = await Order.updateOne(
      { _id: order._id, orgId, supplierGroups: { $elemMatch: { _id: group._id, supplierId: group.supplierId } } },
      { $set: { 'supplierGroups.$.supplierId': new mongoose.Types.ObjectId(supplierId) } },
    ).exec()
    if (res.modifiedCount !== 1) {
      return refuse(409, { code: 'party_changed', message: `${order.orderNumber} was changed a moment ago: open it again` }) as Refused
    }
    await audit({
      orgId, userId: user.id, action: 'update', module: 'invoicing', entityType: 'order', entityId: orderId,
      entityName: order.orderNumber, correlationId: orderId,
      changes: [{ field: `supplierGroups.${gi}.supplierId`, oldValue: from || null, newValue: supplierId }],
    })
  }
  const changed = await carrySupplierGroupParty(orgId, order, supplierId, user.id, docs, opts)
  const saved = await Order.findOne({ _id: orderId, orgId }).lean().exec()
  return { order: saved, changed }
}
