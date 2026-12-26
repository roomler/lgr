import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { Contact, InternalOrder, Order, Org } from 'db/models'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { deliveryController, invoiceDeliveriesController } from 'api/src/invoicing/controllers/delivery.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser } from '../helpers/factories'
import { pdfTexts } from '../../../e2e/tests/helpers/pdf-text'

/**
 * Owner, 2026-12-12: „МОЛ" is never printed on any document: INV, BILL, CRS, ORDO / ORDI, PRF, OFR, credit and debit
 * notes. The parties keep it (the contact, the company, the screens and the imports): no printed document names it,
 * nor its label. Through the real routes, with every party naming one: each kind of invoicing document in both
 * directions and as a draft, as PDF and as sheet, its two companions, the list export, and both order sheets. A mail
 * attaches the download's file.
 *
 * Fake data only. NOTE: no `.rejects` / `.resolves` (they deadlock the Windows runner).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceExportController).use(orderController).use(internalOrderController).use(deliveryController).use(invoiceDeliveriesController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetAllHomes()
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sign = (claims: Record<string, unknown>): Promise<string> => (signer as any).decorator.jwt.sign(claims)

/** Each party's МОЛ: words no document prints otherwise. */
const NAMES = ['Лице Издателско', 'Лице Клиентско', 'Лице Доставчиково']
/** The label, in every print language. */
const LABELS = ['МОЛ', 'Representative', 'Vertreter', 'Застапник']

const LINE = { description: 'Test bolt', quantity: 2, unit: 'pcs', unitPrice: 50, discount: 0, taxRate: 20, taxAmount: 20, lineTotal: 120 }

async function world() {
  const org = await createTestOrg({ name: 'Example Ltd' } as any)
  await homeNewOrg(org._id)
  await Org.updateOne({ _id: org._id }, { $set: { representative: NAMES[0] } }).exec()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const token = await sign({
    id: String(admin._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'User', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const customer = await createTestContact(org._id, { companyName: 'Buyer One', representative: NAMES[1] } as any)
  const supplier = await createTestContact(org._id, { type: 'supplier', companyName: 'Supplier One', representative: NAMES[2] } as any)
  // The data stays: both contacts keep theirs.
  expect((await Contact.find({ orgId: org._id, representative: { $in: NAMES } }).lean().exec()).length).toBe(2)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Test bolt', unit: 'pcs', sellingPrice: 9, taxRate: 20 } as any)

  let seq = 0
  const invoice = async (kind: Record<string, unknown>) => String((await createTestInvoice(org._id, customer._id as any, {
    invoiceNumber: `DOC-${String(++seq).padStart(5, '0')}`, status: 'sent', lines: [LINE], subtotal: 100, taxTotal: 20, total: 120,
    ...(kind.direction === 'incoming' ? { contactId: supplier._id } : {}), ...kind,
  } as any))._id)

  const get = (path: string) => app.handle(new Request(`http://localhost/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  const post = (path: string, body: unknown) => app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }))

  async function supplierOrder() {
    const order: any = await Order.create({
      orgId: org._id, orderNumber: 'ORDO-00007', status: 'sent', statusHistory: [{ status: 'sent', changedAt: new Date() }],
      issueDate: new Date('2026-12-01T00:00:00Z'), currency: 'EUR', exchangeRate: 1,
      supplierGroups: [{ supplierId: supplier._id, lines: [{ productId: bolt._id, description: 'Test bolt', quantity: 10, unit: 'pcs', expectedUnitPrice: 4.5, allocations: [] }] }],
      createdBy: admin._id,
    } as any)
    return { id: String(order._id), groupId: String(order.supplierGroups[0]._id) }
  }
  async function customerOrder() {
    const order: any = await InternalOrder.create({
      orgId: org._id, orderNumber: 'ORDI-2026-00003', status: 'confirmed', statusHistory: [{ status: 'confirmed', changedAt: new Date() }],
      contactId: customer._id, issueDate: new Date('2026-12-01T00:00:00Z'), requestedDeliveryDate: new Date('2026-12-05T00:00:00Z'),
      priority: 'normal', currency: 'EUR', exchangeRate: 1,
      lines: [{ productId: bolt._id, description: 'Test bolt', quantity: 12, unit: 'pcs', expectedUnitPrice: 9 }],
      createdBy: admin._id,
    } as any)
    return String(order._id)
  }
  return { invoice, get, post, supplierOrder, customerOrder }
}

/** What a printed file says: a PDF's text through each of its fonts, a sheet's cells. */
async function said(res: Response): Promise<string> {
  expect(res.status).toBe(200)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.subarray(0, 4).toString() === '%PDF') return pdfTexts(bytes).join('\n')
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(bytes as any)
  const cells: string[] = []
  for (const ws of wb.worksheets) ws.eachRow((row) => { for (const v of (row.values as any[])) if (v !== undefined && v !== null) cells.push(String(typeof v === 'object' ? JSON.stringify(v) : v)) })
  return cells.join('\n')
}

/** Neither the label nor a party's МОЛ, spaces aside (a PDF can place a run word by word). */
function namesNoRepresentative(what: string, text: string) {
  const flat = text.replace(/\s+/g, '')
  for (const word of [...LABELS, ...NAMES]) expect({ what, prints: flat.includes(word.replace(/\s+/g, '')) ? word : null }).toEqual({ what, prints: null })
}

/** The invoicing documents, by their print names: each kind, both directions, a draft. */
const KINDS: Record<string, Record<string, unknown>> = {
  INV: { type: 'invoice', direction: 'outgoing' },
  'INV draft': { type: 'invoice', direction: 'outgoing', status: 'draft', invoiceNumber: 'DRF-INV-00001' },
  BILL: { type: 'invoice', direction: 'incoming', status: 'received' },
  PRF: { type: 'proforma', direction: 'outgoing' },
  OFR: { type: 'offer', direction: 'outgoing' },
  'credit note': { type: 'credit_note', direction: 'outgoing' },
  'debit note': { type: 'debit_note', direction: 'outgoing' },
  'supplier credit note': { type: 'credit_note', direction: 'incoming', status: 'received' },
  'supplier debit note': { type: 'debit_note', direction: 'incoming', status: 'received' },
  CRS: { type: 'cash_sale', direction: 'outgoing', status: 'paid', paymentMethod: 'cash' },
}

describe('no printed document names a party\'s МОЛ (owner, 2026-12-12)', () => {
  it('every invoicing document, as PDF and as sheet, in every print language', async () => {
    const w = await world()
    for (const [name, kind] of Object.entries(KINDS)) {
      const id = await w.invoice(kind)
      for (const format of ['pdf', 'xlsx']) {
        namesNoRepresentative(`${name} ${format}`, await said(await w.get(`/invoicing/export/${id}?format=${format}&locale=bg`)))
      }
    }
    const id = await w.invoice(KINDS.INV!)
    for (const locale of ['en', 'de', 'mk']) namesNoRepresentative(`INV ${locale}`, await said(await w.get(`/invoicing/export/${id}?format=pdf&locale=${locale}`)))
  }, 180_000)

  it('the two companions, as PDF and as sheet', async () => {
    const w = await world()
    // A proforma keeps the per-document companions (FR-35 R2).
    const id = await w.invoice(KINDS.PRF!)
    for (const doc of ['certificate', 'ppprotocol']) {
      for (const format of ['pdf', 'xlsx']) {
        namesNoRepresentative(`PRF ${doc} ${format}`, await said(await w.get(`/invoicing/export/${id}?format=${format}&doc=${doc}&locale=bg`)))
      }
    }
    // An invoice's come from its delivery (FR-35): the PPP and the CERT over it.
    const inv = await w.invoice(KINDS.INV!)
    const info: any = await (await w.get(`/invoices/${inv}/deliveries`)).json()
    const made = await w.post('/invoicing/deliveries', {
      invoiceId: inv, withCertificate: true, lines: info.lines.map((l: any) => ({ lineId: l.lineId, quantity: l.remaining })),
    })
    expect(made.status).toBe(200)
    const { delivery, certificate }: any = await made.json()
    for (const format of ['pdf', 'xlsx']) {
      namesNoRepresentative(`PPP ${format}`, await said(await w.get(`/invoicing/deliveries/${delivery._id}/print?format=${format}&locale=bg`)))
      namesNoRepresentative(`CERT ${format}`, await said(await w.get(`/invoicing/delivery-certificates/${certificate._id}/print?format=${format}&locale=bg`)))
    }
  }, 60_000)

  it('the list export, and both order sheets', async () => {
    const w = await world()
    await w.invoice(KINDS.INV!)
    for (const format of ['pdf', 'xlsx']) {
      namesNoRepresentative(`list ${format}`, await said(await w.post('/invoicing/export/list', { docType: 'invoice', direction: 'outgoing', mode: 'detailed', format, locale: 'bg' })))
    }
    const order = await w.supplierOrder()
    for (const format of ['pdf', 'xlsx']) {
      namesNoRepresentative(`ORDO ${format}`, await said(await w.get(`/invoicing/orders/${order.id}/export?groupId=${order.groupId}&format=${format}&locale=bg`)))
    }
    namesNoRepresentative('ORDI', await said(await w.get(`/invoicing/internal-orders/${await w.customerOrder()}/export?locale=bg`)))
  }, 60_000)
})
