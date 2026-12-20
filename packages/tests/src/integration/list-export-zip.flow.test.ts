import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { Invoice } from 'db/models'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'

/**
 * #1431, the list Export's „Original / ZIP": `POST invoicing/export/documents` answers the documents the list export of
 * the same body holds, in its order, with what the page needs to print each one (`GET invoicing/export/:id`) and to name
 * its file. More than one ZIP holds is refused, never cut.
 *
 * NOTE: no `.rejects` / `.resolves` (they deadlock the Windows runner).
 */

let app: Elysia
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sign = (claims: Record<string, unknown>): Promise<string> => (signer as unknown as { decorator: { jwt: { sign: (c: Record<string, unknown>) => Promise<string> } } }).decorator.jwt.sign(claims)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as never).use(invoiceExportController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetAllHomes()
  await clearCollections()
}, 30_000)

async function world() {
  const org = await createTestOrg({ name: 'Example Ltd' })
  await homeNewOrg(org._id)
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' })
  const token = await sign({
    id: String(admin._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'User', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const customer = await createTestContact(org._id, { companyName: 'Buyer One' })
  const supplier = await createTestContact(org._id, { type: 'supplier', companyName: 'Supplier One' })
  async function doc(extra: Record<string, unknown>) {
    const d = await createTestInvoice(org._id, customer._id, { status: 'sent', ...extra })
    return String(d._id)
  }
  async function documents(body: Record<string, unknown>) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoicing/export/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  return { org, orgId, customer, supplier, doc, documents }
}

describe('POST invoicing/export/documents: the documents of a list\'s „Original / ZIP" (#1431)', () => {
  it('answers the sales list\'s documents in the list\'s order, the number highest first, with what a print needs', async () => {
    const w = await world()
    const a = await w.doc({ invoiceNumber: '0000000001', issueDate: new Date('2026-12-01') })
    const b = await w.doc({ invoiceNumber: '0000000003', issueDate: new Date('2026-12-03') })
    const credit = await w.doc({ invoiceNumber: '0000000002', type: 'credit_note', issueDate: new Date('2026-12-02') })
    await w.doc({ invoiceNumber: 'BILL-1', direction: 'incoming', contactId: w.supplier._id, status: 'received' })
    await w.doc({ invoiceNumber: 'PRO-1', type: 'proforma' })

    const res = await w.documents({ docType: 'invoice', direction: 'outgoing', types: 'invoice,credit_note' })
    expect(res.status).toBe(200)
    expect(res.json.documents.map((d: { _id: string }) => d._id)).toEqual([b, credit, a])
    expect(res.json.documents[1]).toEqual({
      _id: credit, invoiceNumber: '0000000002', type: 'credit_note', direction: 'outgoing', currency: 'EUR', status: 'sent', stockSource: null,
    })
  }, 60_000)

  it('takes the list export\'s filters: the bills alone, a period, a status, the grid\'s sort', async () => {
    const w = await world()
    const old = await w.doc({ invoiceNumber: 'B-1', direction: 'incoming', contactId: w.supplier._id, status: 'received', issueDate: new Date('2026-11-05') })
    const dec = await w.doc({ invoiceNumber: 'B-2', direction: 'incoming', contactId: w.supplier._id, status: 'received', issueDate: new Date('2026-12-05'), stockSource: { marker: 'movement:abc' } })
    const dec2 = await w.doc({ invoiceNumber: 'B-3', direction: 'incoming', contactId: w.supplier._id, status: 'paid', issueDate: new Date('2026-12-06') })
    await w.doc({ invoiceNumber: 'S-1', issueDate: new Date('2026-12-05') })

    const bills = await w.documents({ docType: 'bill', sortBy: 'number', sortOrder: 'asc' })
    expect(bills.json.documents.map((d: { _id: string }) => d._id)).toEqual([old, dec, dec2])
    const december = await w.documents({ docType: 'bill', startDate: '2026-12-01', endDate: '2026-12-31', status: 'received' })
    expect(december.json.documents.map((d: { _id: string }) => d._id)).toEqual([dec])
    // A bill booked from a receipt says so: its print leaves out the product columns, as its form does.
    expect(december.json.documents[0].stockSource).toEqual({ marker: 'movement:abc' })
  }, 60_000)

  it('the cash sales: the sales and their stornos, as the cash list exports them', async () => {
    const w = await world()
    const sale = await w.doc({ invoiceNumber: 'CS-00001', type: 'cash_sale', status: 'paid', issueDate: new Date('2026-12-01') })
    const later = await w.doc({ invoiceNumber: 'CS-00002', type: 'cash_sale', status: 'paid', issueDate: new Date('2026-12-02') })
    await w.doc({ invoiceNumber: 'INV-1' })
    const res = await w.documents({ docType: 'cash_sale', sortBy: 'issueDate', sortOrder: 'desc' })
    expect(res.status).toBe(200)
    expect(res.json.documents.map((d: { _id: string }) => d._id)).toEqual([later, sale])
  }, 60_000)

  it('nothing to print is 404, and a type the merged list does not hold is 400', async () => {
    const w = await world()
    expect((await w.documents({ docType: 'offer' })).status).toBe(404)
    expect((await w.documents({ docType: 'invoice', types: 'invoice,proforma' })).status).toBe(400)
  }, 60_000)

  it('more documents than one ZIP holds is refused with the count, never cut', async () => {
    const w = await world()
    // One offer made as the app makes it, then copied a thousand times under numbers of their own.
    await w.doc({ invoiceNumber: 'OF-00000', type: 'offer' })
    const { _id, ...one } = (await Invoice.findOne({ orgId: w.org._id }).lean())!
    await Invoice.insertMany(Array.from({ length: 1000 }, (_, i) => ({ ...one, invoiceNumber: `OF-${String(i + 1).padStart(5, '0')}` })))
    const res = await w.documents({ docType: 'offer' })
    expect(res.status).toBe(422)
    expect(res.json).toMatchObject({ code: 'too_many_documents', max: 1000 })
    expect(res.json.message).toContain('More than 1000 documents')
  }, 120_000)
})
