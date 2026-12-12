import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestWarehouse, createTestProduct } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { buildCompanionData, invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { printableDocument, renderInvoicePdf } from 'api/src/invoicing/lib/invoice-pdf'
import { docEmailRenderers } from 'api/src/invoicing/lib/doc-email'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { buildStockMovementsHtml } from 'reporting/pdf/stock-movement.pdf'
import { billStockMovementsData } from 'services/biz/stock-movement-print.service'
import { Contact, Invoice, Org, User } from 'db/models'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { stockReceiptLevelOf, type StockReceiptPriceLevel } from 'config/stock-receipt-price'

/**
 * Who a printed document names as its signers (owner, 2026-12-07, `config/document-signers`).
 *
 * „Съставил" on what we issue (an invoice, a note, a proforma, a cash sale, and their declaration of conformity and
 * handover protocol) is the person who created the document, by the first and last name they carry NOW: read when
 * it prints, so a person renamed since prints under the new name. A name an import carried in is kept: it is who
 * made the document where it was made. On a supplier's bill, and on the stock receipt it booked, the person who
 * entered it received it: „Получател" / „Приел".
 *
 * The page shows the same name (`createdByName`), and print and e-mail render one function, so the attachment is
 * the printed file. Invented names. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController).use(invoiceExportController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
/** The session's token names someone else on purpose: a print names the account, never the token's copy. */
async function tokenFor(u: { id: string; orgId: string }) {
  return (signer as any).decorator.jwt.sign({
    id: u.id, orgId: u.orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
}

/** Just the text of a page, for what it says rather than its markup. */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const BOOKED = stockReceiptLevelOf('booked') as StockReceiptPriceLevel

/** The stock receipt a bill prints (`GET /invoicing/export/:id?doc=stock_receipt`), as booked: its one receipt's document. */
async function receiptSheet(orgId: string, bill: any) {
  const data = await billStockMovementsData(orgId, bill, 'bg', [BOOKED])
  if (data?.sheets.length !== 1) throw new Error('the bill booked no goods, or more than one receipt')
  return data.sheets[0]!
}

/**
 * A rendered PDF, but for what differs between any two renders of the same page: the time, and the ids the browser
 * numbers its tags with per render (and the order its index of them takes from those numbers). The pages themselves,
 * their text and layout, are compared byte for byte.
 */
const pdfBody = (buffer: Uint8Array) => Buffer.from(buffer).toString('latin1')
  .replace(/\/(CreationDate|ModDate) \(D:[^)]*\)/g, '/$1 ()')
  .replace(/node\d{8}/g, 'node')
  .replace(/\/Names \[[^\]]*\]/g, '/Names []')

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const maker = await createTestUser(org._id, { firstName: 'Елена', lastName: 'Петрова' } as any)
  const customer = await createTestContact(org._id, { companyName: 'Клиент ООД', type: 'customer' } as any)
  const supplier = await createTestContact(org._id, { companyName: 'Доставчик АД', type: 'supplier' } as any)
  const warehouse = await createTestWarehouse(org._id, { name: 'Склад Север', isDefault: true } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', unit: 'pcs', sellingPrice: 0.09, taxRate: 20 } as any)
  const token = await tokenFor({ id: String(maker._id), orgId })

  async function raw(method: string, path: string, body?: any) {
    return app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
  }
  async function call(method: string, path: string, body?: any) {
    const res = await raw(method, path, body)
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  /** A document as its form saves one: one line of bolts. */
  async function document(direction: 'outgoing' | 'incoming', extra: Record<string, any> = {}) {
    const lines = [{
      productId: String(bolt._id), warehouseId: String(warehouse._id), description: 'Болт М8',
      quantity: 10, unit: 'pcs', unitPrice: 2, taxRate: 20,
    }]
    const res = await call('POST', '/invoices', {
      type: 'invoice', direction, contactId: String(direction === 'outgoing' ? customer._id : supplier._id),
      issueDate: '2026-11-20', currency: 'EUR', lines, subtotal: 20, total: 24,
      ...(direction === 'incoming' ? { reference: 'SUP-1' } : {}),
      ...extra,
    })
    expect([res.status, res.json?.message]).toEqual([200, undefined])
    return res.json.invoice
  }

  const stored = async (id: string) => Invoice.findOne({ _id: id, orgId }).lean().exec() as Promise<any>
  /** What the invoice form prints, as the PDF is rendered from it. */
  async function formText(id: string) {
    const doc = await printableDocument(orgId, await stored(id))
    const [o, c] = await Promise.all([Org.findById(orgId).lean().exec(), Contact.findById(doc.contactId).lean().exec()])
    return text(buildInvoiceHtml(doc, o as any, (c as any) || {}, undefined, { locale: 'bg' }).html)
  }
  const rename = (firstName: string, lastName: string) => User.updateOne({ _id: maker._id }, { $set: { firstName, lastName } }).exec()

  return { org, orgId, maker, warehouse, call, raw, document, stored, formText, rename }
}

describe('„Съставил" on a document we issue: its creator, by the name they carry now', () => {
  it('the page, the form, both companions and their workbook name the creator, and a rename reaches all of them', async () => {
    const w = await world()
    const inv = await w.document('outgoing')
    // Nothing is written onto the document: the name is read where it shows.
    expect((await w.stored(inv.id)).preparedBy).toBeUndefined()

    expect((await w.call('GET', `/invoices/${inv.id}`)).json.invoice.createdByName).toBe('Елена Петрова')
    expect((await printableDocument(w.orgId, await w.stored(inv.id))).preparedBy).toBe('Елена Петрова')
    expect(await w.formText(inv.id)).toContain('Съставил: Елена Петрова')
    for (const kind of ['certificate', 'ppprotocol'] as const) {
      // The PDF and the Excel companion are both made from this.
      expect((await buildCompanionData(w.orgId, await w.stored(inv.id), kind, 'bg', 'CERT-TEST')).preparedBy).toBe('Елена Петрова')
    }

    // The person is renamed: every document they made prints the name they carry now.
    await w.rename('Елена', 'Георгиева')
    expect((await w.call('GET', `/invoices/${inv.id}`)).json.invoice.createdByName).toBe('Елена Георгиева')
    expect(await w.formText(inv.id)).toContain('Съставил: Елена Георгиева')
    expect(await w.formText(inv.id)).not.toContain('Петрова')
    expect((await buildCompanionData(w.orgId, await w.stored(inv.id), 'ppprotocol', 'bg', 'PPP-TEST')).preparedBy).toBe('Елена Георгиева')
  }, 60_000)

  it('a text that only repeats the creator\'s own name is not stored, so a rename still reaches the print', async () => {
    const w = await world()
    // The cash-sale import scripts stamped the importing account's name: as the account has it now, and as the
    // session carries it (a session issued before a rename keeps the old name).
    const byAccount = await w.document('outgoing', { preparedBy: '  Елена Петрова ' })
    const bySession = await w.document('outgoing', { preparedBy: 'Мария Иванова' })
    expect((await w.stored(byAccount.id)).preparedBy).toBeUndefined()
    expect((await w.stored(bySession.id)).preparedBy).toBeUndefined()
    // A bill's text names the SUPPLIER's preparer, whoever it is: it stays.
    const bill = await w.document('incoming', { preparedBy: 'Елена Петрова' })
    expect((await w.stored(bill.id)).preparedBy).toBe('Елена Петрова')

    await w.rename('Елена', 'Георгиева')
    expect(await w.formText(byAccount.id)).toContain('Съставил: Елена Георгиева')
    expect(await w.formText(bySession.id)).toContain('Съставил: Елена Георгиева')
  }, 60_000)

  it('a name an import carried in is kept, wherever it prints', async () => {
    const w = await world()
    const inv = await w.document('outgoing', { preparedBy: 'Петър Димитров' })
    expect((await w.stored(inv.id)).preparedBy).toBe('Петър Димитров')

    // The page still says who created it here, and prints what the import said.
    expect((await w.call('GET', `/invoices/${inv.id}`)).json.invoice.createdByName).toBe('Елена Петрова')
    expect(await w.formText(inv.id)).toContain('Съставил: Петър Димитров')
    expect((await buildCompanionData(w.orgId, await w.stored(inv.id), 'certificate', 'bg', 'CERT-TEST')).preparedBy).toBe('Петър Димитров')
  }, 60_000)

  it('a creator who names nobody of the org: the imported text, or nothing', async () => {
    const w = await world()
    const plain = await w.document('outgoing')
    const imported = await w.document('outgoing', { preparedBy: 'Петър Димитров' })
    // An id that names no member of this org: a person removed, or one of another org.
    const other = await createTestOrg()
    const stranger = await createTestUser(other._id, { firstName: 'Чужд', lastName: 'Човек' } as any)
    await Invoice.updateOne({ _id: plain.id }, { $set: { createdBy: stranger._id } }).exec()
    await Invoice.updateOne({ _id: imported.id }, { $set: { createdBy: new Types.ObjectId() } }).exec()

    expect((await w.call('GET', `/invoices/${plain.id}`)).json.invoice.createdByName).toBeUndefined()
    expect((await printableDocument(w.orgId, await w.stored(plain.id))).preparedBy).toBe('')
    expect(await w.formText(plain.id)).not.toContain('Чужд')
    expect((await printableDocument(w.orgId, await w.stored(imported.id))).preparedBy).toBe('Петър Димитров')
  }, 60_000)
})

describe('„Получател" on a supplier bill, and „Приел" on its stock receipt: who entered it', () => {
  it('the bill names its creator as the receiver and no one as its maker; its stock receipt names them too', async () => {
    const w = await world()
    const bill = await w.document('incoming')
    expect((await w.call('POST', `/invoices/${bill.id}/receive`)).status).toBe(200)

    const doc = await printableDocument(w.orgId, await w.stored(bill.id))
    expect([doc.receivedBy, doc.preparedBy]).toEqual(['Елена Петрова', ''])
    const form = await w.formText(bill.id)
    expect(form).toContain('Получател: Елена Петрова')
    expect(form).not.toContain('Съставил: Елена')

    const receipt = await receiptSheet(w.orgId, await w.stored(bill.id))
    expect(receipt.receivedBy).toBe('Елена Петрова')
    expect(text(buildStockMovementsHtml([receipt]).html)).toContain('Приел: Елена Петрова')

    await w.rename('Елена', 'Георгиева')
    expect(await w.formText(bill.id)).toContain('Получател: Елена Георгиева')
    expect((await receiptSheet(w.orgId, await w.stored(bill.id))).receivedBy).toBe('Елена Георгиева')
  }, 60_000)

  it('a bill whose creator names nobody prints the cells as they always were', async () => {
    const w = await world()
    const bill = await w.document('incoming')
    expect((await w.call('POST', `/invoices/${bill.id}/receive`)).status).toBe(200)
    await Invoice.updateOne({ _id: bill.id }, { $set: { createdBy: new Types.ObjectId() } }).exec()

    const doc = await printableDocument(w.orgId, await w.stored(bill.id))
    expect('receivedBy' in doc).toBe(false)
    expect(await w.formText(bill.id)).toMatch(/Получател: Съставил: /)
    const receipt = await receiptSheet(w.orgId, await w.stored(bill.id))
    expect(receipt.receivedBy).toBeUndefined()
    expect(buildStockMovementsHtml([receipt]).html).toContain('<td>Приел:</td>')
  }, 60_000)
})

describe('print and e-mail', () => {
  it('render one function, so the e-mailed file is the printed one, signers included', async () => {
    expect(docEmailRenderers.invoice).toBe(renderInvoicePdf)

    const w = await world()
    const inv = await w.document('outgoing')
    const printed = await w.raw('GET', `/invoicing/export/${inv.id}?format=pdf&locale=bg`)
    expect(printed.status).toBe(200)
    const mailed = await docEmailRenderers.invoice(w.orgId, inv.id, { locale: 'bg' })
    expect(mailed.ok).toBe(true)
    const print = pdfBody(new Uint8Array(await printed.arrayBuffer()))
    expect(print.startsWith('%PDF')).toBe(true)
    expect(pdfBody((mailed as any).buffer)).toBe(print)
  }, 120_000)
})
