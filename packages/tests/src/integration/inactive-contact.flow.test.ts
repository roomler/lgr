import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestProduct, createTestWarehouse, createTestStockLevel } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { Contact, Invoice, InternalOrder, Order, Reservation } from 'db/models'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { createReservation, generateExternalOrder, updateReservation } from 'services/biz/reservation-ops.service'
// The form's own code, reached by path (`web/src/modules/invoicing` is not a workspace package): each document is
// posted exactly as its form posts it.
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import type { DocType } from '../../../web/src/modules/invoicing/composables/document-form/types'

/**
 * Owner, 2026-12-08: regal-pz deleted a customer on the Contacts page, which only deactivates a contact, and could
 * still choose it on invoices, proformas and notes. A deactivated contact is no party to a new document, reservation
 * or supplier order (`services/biz/inactive-contact.ts`, the `contact_inactive` refusal); what a record already names
 * keeps it — a document its party, a credit note the customer of the invoice it corrects.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController)
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await clearCollections()
}, 30_000)

const { Types } = mongoose
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const days = (n: number) => new Date(Date.now() + n * 86_400_000)

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const retired = await createTestContact(org._id, { companyName: 'ПРИМЕР ООД', type: 'both' } as any)
  const other = await createTestContact(org._id, { companyName: 'Друг ЕООД', type: 'both' } as any)

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoices${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  /** The Contacts page's delete: a soft delete. */
  const deactivate = (c: any) => Contact.updateOne({ _id: c._id }, { $set: { isActive: false, deactivatedAt: new Date() } }).exec()
  // A free-text line moves no stock, so no document here needs a warehouse.
  const payload = (type: DocType, contact: any, extra: Record<string, unknown> = {}) => buildPayload({
    contactId: contact ? String(contact._id) : '', issueDate: '2026-12-08', dueDate: '2026-12-18', validUntil: '2026-12-18',
    paymentMethod: '', currency: 'EUR', exchangeRate: 1, tags: [], supplierInvoiceNumber: 'F-1',
    lines: [{ description: 'Монтаж', quantity: 1, unit: 'pcs', unitPrice: 50, discount: 0, taxRate: 20 }],
    ...extra,
  } as any, DOCUMENT_CONFIGS[type])
  const create = (type: DocType, contact: any, extra: Record<string, unknown> = {}) => call('POST', '', payload(type, contact, extra))
  const load = (id: unknown) => Invoice.findById(id).lean().exec() as Promise<any>
  const count = () => Invoice.countDocuments({ orgId: org._id }).exec()
  return { org, orgId, user, retired, other, call, deactivate, payload, create, load, count }
}

describe('a deactivated contact is no party to a new document', () => {
  it('an invoice, a proforma, an offer and a bill are refused with the contact named, and nothing is written', async () => {
    const w = await world()
    await w.deactivate(w.retired)
    for (const type of ['invoice', 'proforma', 'offer', 'purchase_invoice'] as DocType[]) {
      const res = await w.create(type, w.retired)
      expect({ type, status: res.status, code: res.json?.code, name: res.json?.name, ids: res.json?.contactIds })
        .toEqual({ type, status: 422, code: 'contact_inactive', name: 'ПРИМЕР ООД', ids: [String(w.retired._id)] })
    }
    expect(await w.count()).toBe(0)
    // An active contact goes through, and takes the first number: a refusal draws none.
    const ok = await w.create('invoice', w.other)
    expect(ok.status).toBe(200)
    expect((await w.load(ok.json.invoice.id)).invoiceNumber).toMatch(/-0*1$/)
  })

  it('a document made out to it before keeps it: edited, re-saved whole by its form, and issued', async () => {
    const w = await world()
    const made = await w.create('invoice', w.retired)
    expect(made.status).toBe(200)
    const id = made.json.invoice.id
    await w.deactivate(w.retired)

    expect((await w.call('PUT', `/${id}`, { notes: 'Доставка до обекта' })).status).toBe(200)
    // The form sends its whole payload back, the party included.
    expect((await w.call('PUT', `/${id}`, w.payload('invoice', w.retired, { notes: 'Втора бележка' }))).status).toBe(200)
    expect((await w.call('POST', `/${id}/send`, {})).status).toBe(200)
    const stored = await w.load(id)
    expect([String(stored.contactId), stored.status]).toEqual([String(w.retired._id), 'sent'])
  })

  it('an edit may not bring it in: neither in place of another party nor back after the party was changed', async () => {
    const w = await world()
    const made = await w.create('invoice', w.other)
    const id = made.json.invoice.id
    await w.deactivate(w.retired)

    const swapped = await w.call('PUT', `/${id}`, w.payload('invoice', w.retired))
    expect([swapped.status, swapped.json?.code]).toEqual([422, 'contact_inactive'])
    expect(String((await w.load(id)).contactId)).toBe(String(w.other._id))

    // A draft made out to it may leave it, and then it is gone for good.
    const second = await w.create('invoice', w.other)
    await Invoice.updateOne({ _id: second.json.invoice.id }, { $set: { contactId: w.retired._id } }).exec()
    expect((await w.call('PUT', `/${second.json.invoice.id}`, w.payload('invoice', w.other))).status).toBe(200)
    const back = await w.call('PUT', `/${second.json.invoice.id}`, w.payload('invoice', w.retired))
    expect([back.status, back.json?.code]).toEqual([422, 'contact_inactive'])
  })

  it('a credit and a debit note may name the customer of the invoice they correct', async () => {
    const w = await world()
    const invoice = await w.create('invoice', w.retired)
    expect((await w.call('POST', `/${invoice.json.invoice.id}/send`, {})).status).toBe(200)
    await w.deactivate(w.retired)

    for (const type of ['credit_note', 'debit_note'] as DocType[]) {
      const note = await w.create(type, w.retired, { relatedInvoiceId: invoice.json.invoice.id, reason: 'Корекция' })
      expect({ type, status: note.status }).toEqual({ type, status: 200 })
    }
    // A new invoice to it is still refused.
    expect((await w.create('invoice', w.retired)).json?.code).toBe('contact_inactive')
  })

  it('reactivated, it is a party again', async () => {
    const w = await world()
    await w.deactivate(w.retired)
    expect((await w.create('invoice', w.retired)).status).toBe(422)
    await Contact.updateOne({ _id: w.retired._id }, { $set: { isActive: true }, $unset: { deactivatedAt: 1 } }).exec()
    expect((await w.create('invoice', w.retired)).status).toBe(200)
  })
})

describe('a deactivated contact is no client of a new reservation, nor the supplier of a new order', () => {
  async function stocked(w: Awaited<ReturnType<typeof world>>) {
    const product = await createTestProduct(w.org._id, { name: 'ГАЙКА М10 - DIN 934' } as any)
    const wh = await createTestWarehouse(w.org._id, { isDefault: true } as any)
    await createTestStockLevel(w.org._id, product._id, wh._id, { quantity: 500, availableQuantity: 500, avgCost: 0.05 } as any)
    return { product, wh }
  }

  it('a reservation for a deactivated client is refused, with its name and code', async () => {
    const w = await world()
    const { product, wh } = await stocked(w)
    await w.deactivate(w.retired)

    const err: any = await captureRejection(createReservation(w.orgId, String(w.user._id), {
      source: 'stock', productId: String(product._id), quantity: 5, contactId: String(w.retired._id), warehouseId: String(wh._id),
    }))
    expect(err).toBeTruthy()
    expect([err.statusCode, err.details?.code, err.details?.name]).toEqual([422, 'contact_inactive', 'ПРИМЕР ООД'])
    expect(await Reservation.countDocuments({ orgId: w.org._id }).exec()).toBe(0)

    const ok = await createReservation(w.orgId, String(w.user._id), {
      source: 'stock', productId: String(product._id), quantity: 5, contactId: String(w.other._id), warehouseId: String(wh._id),
    })
    expect(ok.status).toBe('active')
  })

  it('a reservation keeps the client it holds for, may not move to a deactivated one, and a missing one is still not found', async () => {
    const w = await world()
    const { product, wh } = await stocked(w)
    const reserve = (contactId: string, quantity = 5) => createReservation(w.orgId, String(w.user._id), {
      source: 'stock', productId: String(product._id), quantity, contactId, warehouseId: String(wh._id),
    })
    const held = await reserve(String(w.retired._id))
    const moving = await reserve(String(w.other._id))
    await w.deactivate(w.retired)
    const nobody = String(new Types.ObjectId())

    // Its own client, deactivated since, stays through an edit that names it again.
    const kept = await updateReservation(w.orgId, String(w.user._id), String(held._id), { quantity: 4, contactId: String(w.retired._id) })
    expect([String(kept.contactId), kept.quantity]).toEqual([String(w.retired._id), 4])

    const toGone: any = await captureRejection(updateReservation(w.orgId, String(w.user._id), String(moving._id), { contactId: String(w.retired._id) }))
    expect([toGone?.statusCode, toGone?.details?.code, toGone?.details?.name]).toEqual([422, 'contact_inactive', 'ПРИМЕР ООД'])
    // The lookup that refuses a deactivated client still answers a missing one as before.
    const toNobody: any = await captureRejection(updateReservation(w.orgId, String(w.user._id), String(moving._id), { contactId: nobody }))
    expect([toNobody?.statusCode, toNobody?.message, toNobody?.details]).toEqual([404, 'Client not found', undefined])
    const forNobody: any = await captureRejection(reserve(nobody, 1))
    expect([forNobody?.statusCode, forNobody?.message, forNobody?.details]).toEqual([404, 'Client not found', undefined])

    const after: any = await Reservation.findById(moving._id).lean().exec()
    expect(String(after?.contactId)).toBe(String(w.other._id))
    expect(await Reservation.countDocuments({ orgId: w.org._id }).exec()).toBe(2)
  })

  it('a client order\'s shortfall cannot go to a deactivated supplier; a draft order\'s own supplier group can still take it', async () => {
    const w = await world()
    const { product } = await stocked(w)
    const ordi: any = await InternalOrder.create({
      orgId: w.org._id, orderNumber: 'ORDI-2026-00001', status: 'confirmed', statusHistory: [{ status: 'confirmed', changedAt: new Date() }],
      contactId: w.other._id, issueDate: new Date(), requestedDeliveryDate: days(7), priority: 'normal', currency: 'EUR', exchangeRate: 1,
      lines: [{ productId: product._id, description: 'line', quantity: 900, unit: 'pcs' }], createdBy: new Types.ObjectId(),
    } as any)
    const line = String(ordi.lines[0]._id)
    // A draft supplier order already made with the retired contact's group, before it was deleted.
    const draft = await generateExternalOrder(w.orgId, String(w.user._id), String(ordi._id), {
      draftOrderNumber: 'DRF-ORDO-2026-00001', lines: [{ internalOrderLineId: line, quantity: 100, supplierId: String(w.retired._id) }],
    })
    await w.deactivate(w.retired)
    const before = await Promise.all([Order.countDocuments({ orgId: w.org._id }).exec(), Reservation.countDocuments({ orgId: w.org._id }).exec()])

    const refused: any = await captureRejection(generateExternalOrder(w.orgId, String(w.user._id), String(ordi._id), {
      draftOrderNumber: 'DRF-ORDO-2026-00002', lines: [{ internalOrderLineId: line, quantity: 100, supplierId: String(w.retired._id) }],
    }))
    expect([refused?.statusCode, refused?.details?.code]).toEqual([422, 'contact_inactive'])
    expect(await Promise.all([Order.countDocuments({ orgId: w.org._id }).exec(), Reservation.countDocuments({ orgId: w.org._id }).exec()])).toEqual(before)

    // Appended to the draft that already has its group, it is no new supplier.
    const appended = await generateExternalOrder(w.orgId, String(w.user._id), String(ordi._id), {
      orderId: String(draft.order._id), lines: [{ internalOrderLineId: line, quantity: 50, supplierId: String(w.retired._id) }],
    })
    expect(appended.order.supplierGroups.map((g: any) => String(g.supplierId))).toEqual([String(w.retired._id)])
  })
})
