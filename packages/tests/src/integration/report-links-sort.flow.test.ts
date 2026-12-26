import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestInvoice, TEST_ORG_TIME_ZONE } from '../helpers/factories'
import { localInstant } from 'services/biz/local-day'
import { reportsController, exportTable } from '../../../api/src/reports/controllers/report.controller'
import { reportById, validateParams, rowLinks } from 'services/biz/report-registry'
import { buildReportHtml } from 'reporting/pdf/report.pdf'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import type { Types } from 'mongoose'

/**
 * The document reports as the owner asked for them on 2026-12-12:
 *  - every column with a page of its own opens it: the document's number, the cash sale an invoice was issued for,
 *    the contact, and each invoice a cash sale was invoiced on (`row._links`);
 *  - a date orders by the whole moment and a number naturally, over the whole run;
 *  - the file has the columns on screen in their order, and its rows in the order on screen, Excel and PDF alike.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(reportsController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const DAY1 = '2026-11-02'
const DAY2 = '2026-11-03'
const PERIOD = { period: { preset: 'custom', from: DAY1, to: DAY2 } }

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const tokenFor = (userId: string, orgId: string) => (signer as any).decorator.jwt.sign({
  id: userId, orgId, role: 'admin', email: 'a@test.com', username: 'admin', firstName: 'A', lastName: 'B',
  permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
})

async function call(path: string, token: string, body: unknown) {
  const res = await app.handle(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  const type = res.headers.get('content-type') || ''
  return { status: res.status, json: type.includes('json') ? await res.json() as any : null, buffer: type.includes('json') ? null : await res.arrayBuffer() }
}

/** `hhmm` on `day` on the org's clock (#1452: the sales history shows a row's time on it, not on the server's). */
const at = (day: string, hhmm = '10:00') => localInstant(day, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), 0, 0, TEST_ORG_TIME_ZONE)

/**
 * Two days of sales: the server lists them newest day first, a day's highest number first. INV-999 and INV-1000 tell
 * a natural order from a text one; a cash sale was invoiced twice; a bill on the purchase side.
 */
async function seed() {
  const org = await createTestOrg()
  const orgId = org._id as Types.ObjectId
  const user = await createTestUser(orgId)
  const token = await tokenFor(String(user._id), String(orgId))
  const alpha = await createTestContact(orgId, { companyName: 'Alpha Trading' })
  const beta = await createTestContact(orgId, { companyName: 'Beta Foods' })
  const supplier = await createTestContact(orgId, { type: 'supplier', companyName: 'Gamma Supply' } as any)
  const money = (total: number) => ({ subtotal: +(total / 1.2).toFixed(2), taxTotal: +(total - total / 1.2).toFixed(2), total, amountPaid: total, amountDue: 0 })
  const sale = (contact: any, number: string, day: string, extra: Record<string, any> = {}) => createTestInvoice(orgId, contact._id, {
    type: 'invoice', direction: 'outgoing', status: 'paid', paymentMethod: 'cash', invoiceNumber: number,
    issueDate: at(day), createdAt: at(day), ...money(100), ...extra,
  } as any)

  const inv9 = await sale(alpha, 'INV-9', DAY1, { status: 'sent', ...money(30) })
  const inv10 = await sale(beta, 'INV-10', DAY1, { ...money(40) })
  const inv999 = await sale(beta, 'INV-999', DAY2, { ...money(50) })
  const inv1000 = await sale(alpha, 'INV-1000', DAY2, { status: 'sent', ...money(60) })
  const cs = await createTestInvoice(orgId, alpha._id as Types.ObjectId, {
    type: 'cash_sale', direction: 'outgoing', status: 'paid', paymentMethod: 'cash', invoiceNumber: 'CS-1',
    issueDate: at(DAY1, '09:00'), createdAt: at(DAY1, '11:00'), ...money(70),
  } as any)
  const cashSaleRef = { cashSaleId: cs._id, number: 'CS-1', issueDate: at(DAY1, '09:00') }
  const forCs1 = await sale(alpha, 'INV-1001', DAY2, { ...money(35), cashSaleRef })
  const forCs2 = await sale(alpha, 'INV-1002', DAY2, { ...money(35), cashSaleRef })
  const bill = await createTestInvoice(orgId, supplier._id as Types.ObjectId, {
    type: 'invoice', direction: 'incoming', status: 'received', invoiceNumber: 'B-77', issueDate: at(DAY1), ...money(20),
  } as any)
  return { orgId: String(orgId), token, alpha, beta, supplier, inv9, inv10, inv999, inv1000, cs, forCs1, forCs2, bill }
}

const id = (doc: any) => String(doc._id)
const byNumber = (rows: any[], n: string) => rows.find(r => r.number === n)

describe('a link in every column with a page', () => {
  it('sales-documents: the number opens the document, the cash sale its own page, the contact its form', async () => {
    const s = await seed()
    const res = await call(`/org/${s.orgId}/reports/sales-documents/run`, s.token, { params: PERIOD })
    expect(res.status).toBe(200)
    const rows = res.json.rows as any[]
    expect(byNumber(rows, 'INV-9')._links).toEqual({
      number: `/invoicing/invoices/${id(s.inv9)}/edit`,
      contactName: `/invoicing/contacts/${id(s.alpha)}/edit`,
    })
    expect(byNumber(rows, 'INV-1001')._links).toEqual({
      number: `/invoicing/invoices/${id(s.forCs1)}/edit`,
      cashSale: `/invoicing/cash-sales/${id(s.cs)}/edit`,
      contactName: `/invoicing/contacts/${id(s.alpha)}/edit`,
    })
    // The first-column drill-down stays, for a client that reads it.
    expect(byNumber(rows, 'INV-10')._href).toBe(`/invoicing/invoices/${id(s.inv10)}/edit`)
    const col = (k: string) => (res.json.columns as any[]).find(c => c.key === k)
    expect(col('number').nowrap).toBe(true)
    expect(col('cashSale').nowrap).toBe(true)
    expect(col('date')).toMatchObject({ type: 'date', sortWith: ['number'] })
  })

  it('sales-documents: „Cash sale" names the till receipts that paid an invoice, each to its page, as its form does', async () => {
    const s = await seed()
    const orgId = s.orgId as unknown as Types.ObjectId
    // A payment receipt (FR-23): an `Invoice` of its own, CSR-numbered, naming the invoice it paid.
    const receipt = (number: string, paid: any, extra: Record<string, any> = {}, inOrg: Types.ObjectId = orgId) => createTestInvoice(inOrg, s.alpha._id as Types.ObjectId, {
      type: 'payment_receipt', direction: 'outgoing', status: 'paid', paymentMethod: 'cash', invoiceNumber: number,
      issueDate: at(DAY1, '10:05'), subtotal: 25, taxTotal: 5, total: 30, amountPaid: 30, amountDue: 0,
      register: { origin: 'pos', paidInvoiceId: paid._id, paidInvoiceNumber: paid.invoiceNumber, fiscal: { state: 'printed', mode: 'fiscal' } },
      ...extra,
    } as any)
    const csr1 = await receipt('CSR-1', s.inv9)
    const csr2 = await receipt('CSR-2', s.inv9)
    // What the form leaves out, the register leaves out: a voided receipt, one that never printed, and another org's.
    await receipt('CSR-3', s.inv10, { status: 'voided' })
    await receipt('CSR-4', s.inv10, { register: { origin: 'pos', paidInvoiceId: s.inv10._id, fiscal: { state: 'failed', mode: 'fiscal' } } })
    const other = await createTestOrg()
    await receipt('CSR-5', s.inv999, {}, other._id as Types.ObjectId)

    const res = await call(`/org/${s.orgId}/reports/sales-documents/run`, s.token, { params: PERIOD })
    expect(res.status).toBe(200)
    const rows = res.json.rows as any[]
    const view = (doc: any) => `/invoicing/cash-sales/${id(doc)}/view`
    expect(byNumber(rows, 'INV-9').cashSale).toBe('CSR-1, CSR-2')
    expect(byNumber(rows, 'INV-9')._links.cashSale).toEqual([{ label: 'CSR-1', href: view(csr1) }, { label: 'CSR-2', href: view(csr2) }])
    for (const n of ['INV-10', 'INV-999']) {
      expect(byNumber(rows, n).cashSale).toBe('')
      expect(byNumber(rows, n)._links.cashSale).toBeUndefined()
    }
    // An invoice issued for a cash sale keeps its cash sale and its link; only those count as the cash register's money.
    expect(byNumber(rows, 'INV-1001').cashSale).toBe('CS-1')
    expect(byNumber(rows, 'INV-1001')._links.cashSale).toBe(`/invoicing/cash-sales/${id(s.cs)}/edit`)
    expect(res.json.meta.forCashSales).toEqual({ count: 2, total: 70 })

    // The file prints the cell's numbers, never an id or a link.
    const file = await call(`/org/${s.orgId}/reports/sales-documents/export`, s.token, {
      format: 'xlsx', params: PERIOD, columns: ['number', 'cashSale'], labels: { ...LABELS, cashSale: 'Cash sale' },
      sortBy: [{ key: 'number', order: 'asc' }],
    })
    const { body } = await sheetTable(file.buffer!, 'Document')
    expect(body).toContainEqual(['INV-9', 'CSR-1, CSR-2'])
    expect(body).toContainEqual(['INV-1001', 'CS-1'])
    expect(body.flat().some(v => /[a-f0-9]{24}|\/invoicing\//.test(v))).toBe(false)
  })

  it('purchase-documents: a bill opens on the bill form; cash-register: a cash sale on its own page', async () => {
    const s = await seed()
    const bills = await call(`/org/${s.orgId}/reports/purchase-documents/run`, s.token, { params: PERIOD })
    expect(byNumber(bills.json.rows, 'B-77')._links).toEqual({
      number: `/invoicing/bills/${id(s.bill)}/edit`,
      contactName: `/invoicing/contacts/${id(s.supplier)}/edit`,
    })
    const register = await call(`/org/${s.orgId}/reports/cash-register/run`, s.token, { params: PERIOD })
    expect(byNumber(register.json.rows, 'CS-1')._links).toEqual({
      number: `/invoicing/cash-sales/${id(s.cs)}/edit`,
      contactName: `/invoicing/contacts/${id(s.alpha)}/edit`,
    })
  })

  it('sales-history: a cash sale\'s „Invoice #" opens each of its invoices; an invoice\'s its own page', async () => {
    const s = await seed()
    const res = await call(`/org/${s.orgId}/reports/sales-history/run`, s.token, { params: PERIOD })
    expect(res.status).toBe(200)
    const rows = res.json.rows as any[]
    const cs = byNumber(rows, 'CS-1')
    expect(cs.invoiceNumber).toBe('INV-1001, INV-1002')
    expect(cs._links).toEqual({
      number: `/invoicing/cash-sales/${id(s.cs)}/edit`,
      contactName: `/invoicing/contacts/${id(s.alpha)}/edit`,
      invoiceNumber: [
        { label: 'INV-1001', href: `/invoicing/invoices/${id(s.forCs1)}/edit` },
        { label: 'INV-1002', href: `/invoicing/invoices/${id(s.forCs2)}/edit` },
      ],
    })
    expect(byNumber(rows, 'INV-999')._links).toEqual({
      number: `/invoicing/invoices/${id(s.inv999)}/edit`,
      contactName: `/invoicing/contacts/${id(s.beta)}/edit`,
      invoiceNumber: `/invoicing/invoices/${id(s.inv999)}/edit`,
    })
    const col = (k: string) => (res.json.columns as any[]).find(c => c.key === k)
    expect(col('date').sortWith).toEqual(['time', 'number'])
    expect(col('number').nowrap).toBe(true)
    expect(col('invoiceNumber').nowrap).toBe(true)
    expect(col('contactName').maxWidth).toBeGreaterThan(0)
  })
})

/** The sheet's table: its heading row and the rows under it, as text, down to the totals row. */
async function sheetTable(buffer: ArrayBuffer, firstHeading: string) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as any)
  const ws = wb.worksheets[0]
  const lines: string[][] = []
  ws.eachRow(row => { lines.push((row.values as any[]).slice(1).map(v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? '')))) })
  const head = lines.findIndex(l => l[0] === firstHeading)
  return { heading: lines[head], body: lines.slice(head + 1).filter(l => l[0] && l[0] !== 'Total') }
}

const LABELS = { number: 'Document', total: 'Total amount', date: 'Date', status: 'Status', contactName: 'Contact' }
const WORDS = { status: { paid: 'Платена', sent: 'Изпратена' } }

describe('the file is the table on screen', () => {
  it('xlsx: the visible columns in their order, the rows in the grid\'s sort (a date by its day, then its number)', async () => {
    const s = await seed()
    const res = await call(`/org/${s.orgId}/reports/sales-documents/export`, s.token, {
      format: 'xlsx', params: PERIOD, columns: ['number', 'total', 'date'], labels: LABELS,
      sortBy: [{ key: 'date', order: 'asc' }], totalsLabel: 'Total', locale: 'en',
    })
    expect(res.status).toBe(200)
    const { heading, body } = await sheetTable(res.buffer!, 'Document')
    expect(heading).toEqual(['Document', 'Total amount', 'Date'])
    // The server's own order is the newest day first; ascending runs each day's numbers up, naturally.
    expect(body.map(l => l[0])).toEqual(['INV-9', 'INV-10', 'INV-999', 'INV-1000', 'INV-1001', 'INV-1002'])
    // No id and no link of a row reaches the file.
    expect(body.flat().some(v => /[a-f0-9]{24}|\/invoicing\//.test(v))).toBe(false)
  })

  it('xlsx: a number descending runs naturally; a status orders by the word the UI sent', async () => {
    const s = await seed()
    const byNumberDesc = await call(`/org/${s.orgId}/reports/sales-documents/export`, s.token, {
      format: 'xlsx', params: PERIOD, columns: ['number'], labels: LABELS, sortBy: [{ key: 'number', order: 'desc' }],
    })
    expect((await sheetTable(byNumberDesc.buffer!, 'Document')).body.map(l => l[0]))
      .toEqual(['INV-1002', 'INV-1001', 'INV-1000', 'INV-999', 'INV-10', 'INV-9'])

    const byStatus = await call(`/org/${s.orgId}/reports/sales-documents/export`, s.token, {
      format: 'xlsx', params: PERIOD, columns: ['status', 'number'], labels: LABELS, valueLabels: WORDS,
      sortBy: [{ key: 'status', order: 'asc' }],
    })
    // „Изпратена" (sent) before „Платена" (paid), though by key `paid` comes first; ties keep the server's order,
    // which reads a day's numbers as text, highest first.
    expect((await sheetTable(byStatus.buffer!, 'Status')).body).toEqual([
      ['Изпратена', 'INV-1000'], ['Изпратена', 'INV-9'],
      ['Платена', 'INV-999'], ['Платена', 'INV-1002'], ['Платена', 'INV-1001'], ['Платена', 'INV-10'],
    ])
  })

  it('#1341: the results search narrows the file as it narrows the screen: a name, a status by its word, a date', async () => {
    const s = await seed()
    const file = async (search: string, columns = ['number', 'contactName', 'status', 'total']) => {
      const res = await call(`/org/${s.orgId}/reports/sales-documents/export`, s.token, {
        format: 'xlsx', params: PERIOD, columns, labels: LABELS, valueLabels: WORDS, totalsLabel: 'Total',
        sortBy: [{ key: 'number', order: 'asc' }], search,
      })
      expect(res.status).toBe(200)
      return sheetTable(res.buffer!, 'Document')
    }
    expect((await file('beta')).body.map(l => l[0])).toEqual(['INV-10', 'INV-999'])
    // A status reads as the word the screen prints for it.
    expect((await file('изпратена')).body.map(l => l[0])).toEqual(['INV-9', 'INV-1000'])
    // A date in the reader's form, of a column on screen; a column not on screen is not searched.
    expect((await file('03.11.2026', ['number', 'date'])).body.map(l => l[0])).toEqual(['INV-999', 'INV-1000', 'INV-1001', 'INV-1002'])
    expect((await file('03.11.2026')).body).toEqual([])
    // No search: every row.
    expect((await file('')).body).toHaveLength(6)
  })

  it('pdf: the same columns in the same order, the same rows in the same order', async () => {
    const s = await seed()
    const entry = reportById('sales-history')!
    const result = await entry.handler!({ orgId: s.orgId, params: validateParams(entry, PERIOD), output: 'pdf' })
    const table = exportTable(result, {
      columns: ['number', 'contactName', 'date'], labels: LABELS, sortBy: [{ key: 'date', order: 'asc' }], locale: 'en',
    })
    expect(table.columns.map(c => c.key)).toEqual(['number', 'contactName', 'date'])
    const { html } = buildReportHtml({ title: 'Sales history', orgName: 'Org', columns: table.columns, rows: table.rows })
    const heads = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map(m => m[1])
    expect(heads).toEqual(['Document', 'Contact', 'Date'])
    // A day's rows by time, then number: INV-9 and INV-10 at 10:00 before CS-1, typed in at 11:00; the invoices
    // for the cash sale are not rows of their own.
    expect(table.rows.find(r => r.number === 'CS-1')?.time).toBe('11:00:00')
    const tbody = html.slice(html.indexOf('<tbody>'))
    const firstCells = [...tbody.matchAll(/<tr><td[^>]*>([^<]*)<\/td>/g)].map(m => m[1])
    expect(firstCells).toEqual(['INV-9', 'INV-10', 'CS-1', 'INV-999', 'INV-1000'])
    // A document number prints on one line, as on screen.
    expect(html).toMatch(/<td class="a-left nowrap">CS-1<\/td>/)
  })
})

describe('the other runner reports link each column with a page', () => {
  const A = '0123456789abcdef01234567'
  const B = '89abcdef0123456789abcdef'
  const C = 'fedcba9876543210fedcba98'
  const links = (reportId: string, row: Record<string, any>) => rowLinks(reportById(reportId)!, row)

  it('warehouse-operations: a document opens its invoice (a bill on the bill form) or its movement', () => {
    expect(links('warehouse-operations', { invoiceId: A, invoiceDirection: 'incoming', docType: 'invoice', movementId: B, contactId: C, productId: B }))
      .toEqual({ documentNumber: `/invoicing/bills/${A}/edit`, contactName: `/invoicing/contacts/${C}/edit`, sku: `/inventory/products/${B}/edit`, name: `/inventory/products/${B}/edit` })
    expect(links('warehouse-operations', { invoiceId: A, invoiceDirection: 'outgoing', docType: 'cash_sale' }).documentNumber).toBe(`/invoicing/cash-sales/${A}/edit`)
    expect(links('warehouse-operations', { invoiceId: null, movementId: B, docType: 'receipt_note' }).documentNumber).toBe(`/inventory/movements/${B}`)
  })

  it('stock-movements, order-sheet, stock-levels, inventory-valuation, the ledgers and the trial balance', () => {
    expect(links('stock-movements', { movementId: A, productId: B, contactId: C })).toEqual({
      movementNumber: `/inventory/movements/${A}`, sku: `/inventory/products/${B}/edit`, productName: `/inventory/products/${B}/edit`, contactName: `/invoicing/contacts/${C}/edit`,
    })
    // `/orders/supplier-orders/<id>` is no route of the Orders & Deliveries app (FR-35): the order opens on its form.
    expect(links('order-sheet', { orderId: A, supplierId: C, productId: B })).toEqual({
      orderNumber: `/orders/supplier-orders/${A}/edit`, supplierName: `/invoicing/contacts/${C}/edit`, sku: `/inventory/products/${B}/edit`, description: `/inventory/products/${B}/edit`,
    })
    expect(reportById('order-sheet')!.drilldown!({ orderId: A })).toBe(`/orders/supplier-orders/${A}/edit`)
    expect(links('stock-levels', { productId: B })).toEqual({ sku: `/inventory/products/${B}/edit`, name: `/inventory/products/${B}/edit` })
    expect(links('inventory-valuation', { productId: B })).toEqual({ sku: `/inventory/products/${B}/edit`, name: `/inventory/products/${B}/edit` })
    expect(links('contact-ledger', { documentId: A, documentType: 'stock_movement', movementRefs: [{ id: B, number: 'SM-1' }, { id: C, number: 'SM-2' }], productId: B })).toEqual({
      documentNumber: `/inventory/movements/${A}`,
      movementNumbers: [{ label: 'SM-1', href: `/inventory/movements/${B}` }, { label: 'SM-2', href: `/inventory/movements/${C}` }],
      productName: `/inventory/products/${B}/edit`,
    })
    expect(links('contact-ledger', { documentId: A, documentType: 'proforma' }).documentNumber).toBe(`/invoicing/proforma/${A}/edit`)
    expect(links('contact-ledger', { documentId: A, documentType: 'cash_sale' }).documentNumber).toBe(`/invoicing/cash-sales/${A}/edit`)
    expect(links('product-ledger', { invoiceId: A, documentId: B, contactId: C })).toEqual({ documentRef: `/invoicing/invoices/${A}/edit`, contactName: `/invoicing/contacts/${C}/edit` })
    expect(links('product-ledger', { documentId: B }).documentRef).toBe(`/inventory/movements/${B}`)
    expect(links('accounting-trial-balance', { accountId: A })).toEqual({ code: `/accounting/accounts/${A}/edit`, name: `/accounting/accounts/${A}/edit` })
    // No id, no link: the ledgers' `unknown` contact bucket and a row with nothing to open.
    expect(links('product-ledger', { contactId: 'unknown' })).toEqual({})
  })
})
