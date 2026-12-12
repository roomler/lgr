import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import ExcelJS from 'exceljs'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestInvoice } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * FR-22.10 (B-12's twin on the document lists): sorting by № works on the sales, purchase,
 * proforma and cash-sale lists, and so does exporting a list sorted that way.
 *
 * The grids sort by the key of the column they render, and the № column's key is `number` — a
 * field `GET /invoices` adds to each row AFTER the query. Mongo sorted on a field no document has,
 * so „№" left the rows as found in both directions; and the list export refused the same key
 * outright (400 „Invalid sortBy: number"). The documents are created out of numbering order here,
 * so neither creation order nor natural order can pass for a sort.
 *
 * Owner, 2026-12-08: a list, and its export, that names no sort opens on the number, the highest first; a sort the
 * grid names wins.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(invoiceController).use(invoiceExportController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

const OUT_OF_ORDER = [2, 3, 1]
const numbered = (prefix: string, n: number) => `${prefix}-2026-${String(n).padStart(5, '0')}`

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const contact = await createTestContact(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })

  async function make(prefix: string, extra: Record<string, any>, each: (n: number) => Record<string, any> = () => ({})) {
    for (const n of OUT_OF_ORDER) {
      await createTestInvoice(org._id, contact._id, { invoiceNumber: numbered(prefix, n), status: 'sent', ...extra, ...each(n) } as any)
    }
  }

  /** The numbers `GET /invoices` lists for a query, the sort it names or none; the first ten, unless it names a page. */
  async function numbers(query: string): Promise<string[]> {
    const paged = /(^|&)page=/.test(query) ? query : `${query}&page=0&size=10`
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoices?${paged}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    expect(res.status).toBe(200)
    return ((await res.json()) as any).invoices.map((row: any) => row.number)
  }

  /** The numbers `GET /invoices` lists, sorted by the grid's № column. */
  const list = (filter: string, sortOrder: 'asc' | 'desc') => numbers(`${filter}&sortBy=number&sortOrder=${sortOrder}`)

  async function exportList(path: string, body: Record<string, any>) {
    return app.handle(new Request(`http://localhost/org/${orgId}/invoicing/export${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ format: 'xlsx', mode: 'compact', sortBy: 'number', sortOrder: 'asc', ...body }),
    }))
  }

  return { org, make, numbers, list, exportList }
}

const ascending = (prefix: string) => [1, 2, 3].map((n) => numbered(prefix, n))
const descending = (prefix: string) => [3, 2, 1].map((n) => numbered(prefix, n))

describe('№ sorting on the document lists (FR-22.10)', () => {
  it('sales documents', async () => {
    const w = await world()
    await w.make('INV', { type: 'invoice', direction: 'outgoing' })
    const filter = 'direction=outgoing&types=invoice,credit_note,debit_note'
    expect(await w.list(filter, 'asc')).toEqual(ascending('INV'))
    expect(await w.list(filter, 'desc')).toEqual(descending('INV'))
  })

  it('purchase documents', async () => {
    const w = await world()
    await w.make('BILL', { type: 'invoice', direction: 'incoming', status: 'received' })
    const filter = 'direction=incoming&types=invoice,credit_note,debit_note'
    expect(await w.list(filter, 'asc')).toEqual(ascending('BILL'))
    expect(await w.list(filter, 'desc')).toEqual(descending('BILL'))
  })

  it('proformas', async () => {
    const w = await world()
    await w.make('PRF', { type: 'proforma', direction: 'outgoing', status: 'draft' })
    expect(await w.list('type=proforma', 'asc')).toEqual(ascending('PRF'))
    expect(await w.list('type=proforma', 'desc')).toEqual(descending('PRF'))
  })

  it('cash sales', async () => {
    const w = await world()
    await w.make('CS', { type: 'cash_sale', direction: 'outgoing', status: 'paid' })
    expect(await w.list('type=cash_sale', 'asc')).toEqual(ascending('CS'))
    expect(await w.list('type=cash_sale', 'desc')).toEqual(descending('CS'))
  })

  it('a list sorted by № can still be exported (it answered 400 „Invalid sortBy: number")', async () => {
    const w = await world()
    await w.make('INV', { type: 'invoice', direction: 'outgoing' })
    const list = await w.exportList('/list', { docType: 'invoice', direction: 'outgoing', types: 'invoice,credit_note,debit_note' })
    expect(list.status).toBe(200)
    const kind = await w.exportList('/kind/outgoing', {})
    expect(kind.status).toBe(200)
  })
})

/** The document numbers of an exported workbook, in the order of its rows. */
async function exportedNumbers(res: Response, prefix: string): Promise<string[]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await res.arrayBuffer())
  const found: string[] = []
  wb.eachSheet((ws) => ws.eachRow((r) => r.eachCell((c) => {
    const v = String(c.value ?? '')
    if (v.startsWith(`${prefix}-`)) found.push(v)
  })))
  return found
}

describe('a list that names no sort opens on the number, the highest first (owner, 2026-12-08)', () => {
  it('sales documents, bills, proformas and cash sales: not in the order they were made', async () => {
    const w = await world()
    await w.make('INV', { type: 'invoice', direction: 'outgoing' })
    await w.make('BILL', { type: 'invoice', direction: 'incoming', status: 'received' })
    await w.make('PRF', { type: 'proforma', direction: 'outgoing', status: 'draft' })
    await w.make('CS', { type: 'cash_sale', direction: 'outgoing', status: 'paid' })
    expect(await w.numbers('direction=outgoing&types=invoice,credit_note,debit_note')).toEqual(descending('INV'))
    expect(await w.numbers('direction=incoming&types=invoice,credit_note,debit_note')).toEqual(descending('BILL'))
    expect(await w.numbers('type=proforma')).toEqual(descending('PRF'))
    expect(await w.numbers('type=cash_sale')).toEqual(descending('CS'))
    // A sort the list does not declare (a field the row adds after the page) is answered the same way.
    expect(await w.numbers('direction=outgoing&types=invoice,credit_note,debit_note&sortBy=contactEmail&sortOrder=asc')).toEqual(descending('INV'))
  })

  it('a sort the grid names wins', async () => {
    const w = await world()
    // Issued in yet another order: № 1 first, then № 3, then № 2.
    const issued: Record<number, string> = { 1: '2026-01-10', 3: '2026-02-10', 2: '2026-03-10' }
    await w.make('INV', { type: 'invoice', direction: 'outgoing' }, (n) => ({ issueDate: new Date(issued[n]!) }))
    const filter = 'direction=outgoing&types=invoice,credit_note,debit_note'
    expect(await w.numbers(`${filter}&sortBy=issueDate&sortOrder=asc`)).toEqual([1, 3, 2].map((n) => numbered('INV', n)))
    expect(await w.list(filter, 'asc')).toEqual(ascending('INV'))
  })

  it('so do the list exports that name no sort', async () => {
    const w = await world()
    await w.make('INV', { type: 'invoice', direction: 'outgoing' })
    const kind = await w.exportList('/kind/outgoing', { sortBy: undefined, sortOrder: undefined })
    expect(kind.status).toBe(200)
    expect(await exportedNumbers(kind, 'INV')).toEqual(descending('INV'))
    const list = await w.exportList('/list', { docType: 'invoice', direction: 'outgoing', types: 'invoice,credit_note,debit_note', sortBy: undefined, sortOrder: undefined })
    expect(list.status).toBe(200)
    expect(await exportedNumbers(list, 'INV')).toEqual(descending('INV'))
    // And the grid's own sort, as before.
    const asked = await w.exportList('/kind/outgoing', {})
    expect(await exportedNumbers(asked, 'INV')).toEqual(ascending('INV'))
  })
})

/**
 * Owner, 2026-12-12: "make sure sorting with pagination works properly on all columns", and the export follows the grid.
 * The Export page sorts its contact and currency columns on the server: the contact by its name as the row prints it
 * (an aggregation: a document stores only the contact's id), the currency on the field. Rows with equal keys (two
 * documents of one contact, every document in EUR) are ordered by their id, so a page never repeats a row of another
 * page. The documents are made in yet another order (4, 1, 5, 2, 3), so neither the number nor the moment made
 * can pass for the tie-break.
 */
describe('every column sorts across the pages, its ties by the id (owner, 2026-12-12)', () => {
  const MADE = [4, 1, 5, 2, 3]
  const CURRENCY: Record<number, string> = { 1: 'EUR', 2: 'BGN', 3: 'EUR', 4: 'USD', 5: 'EUR' }
  const OUTGOING = 'direction=outgoing&types=invoice,credit_note,debit_note'

  async function shop() {
    const w = await world()
    const alpha = await createTestContact(w.org._id, { companyName: 'Alpha AD' })
    const beta = await createTestContact(w.org._id, { companyName: 'Beta Ltd' })
    // A person: no company, the first and last name.
    const person = await createTestContact(w.org._id, { companyName: '', firstName: 'Ivan', lastName: 'Petrov' })
    const contactOf: Record<number, any> = { 1: alpha, 4: alpha, 2: beta, 5: beta, 3: person }
    for (const n of MADE) {
      await createTestInvoice(w.org._id, contactOf[n]._id, {
        invoiceNumber: numbered('INV', n), status: 'sent', type: 'invoice', direction: 'outgoing', currency: CURRENCY[n],
      } as any)
    }
    return w
  }

  /** Every page of a sort, two rows a page, as the grid reads them going forward. */
  async function pages(w: Awaited<ReturnType<typeof world>>, sortBy: string, sortOrder: 'asc' | 'desc'): Promise<string[]> {
    const seen: string[] = []
    for (let page = 0; page < 3; page++) {
      const rows = await w.numbers(`${OUTGOING}&sortBy=${sortBy}&sortOrder=${sortOrder}&page=${page}&size=2`)
      seen.push(...rows)
    }
    return seen
  }
  const inv = (...ns: number[]) => ns.map((n) => numbered('INV', n))

  it('the contact, by its name: the company, else the person; one contact\'s documents by their id', async () => {
    const w = await shop()
    expect(await pages(w, 'contactName', 'asc')).toEqual(inv(4, 1, 5, 2, 3))
    expect(await pages(w, 'contactName', 'desc')).toEqual(inv(3, 5, 2, 4, 1))
  })

  it('the currency, the documents of one currency by their id', async () => {
    const w = await shop()
    expect(await pages(w, 'currency', 'asc')).toEqual(inv(2, 1, 5, 3, 4))
    expect(await pages(w, 'currency', 'desc')).toEqual(inv(4, 1, 5, 3, 2))
  })

  it('the exports take the grid\'s sort by the contact or the currency (they answered 400 „Invalid sortBy")', async () => {
    const w = await shop()
    for (const path of ['/kind/outgoing', '/list']) {
      const scope = path === '/list' ? { docType: 'invoice', direction: 'outgoing', types: 'invoice,credit_note,debit_note' } : {}
      const byContact = await w.exportList(path, { ...scope, sortBy: 'contactName', sortOrder: 'asc' })
      expect({ path, status: byContact.status }).toEqual({ path, status: 200 })
      expect(await exportedNumbers(byContact, 'INV')).toEqual(inv(4, 1, 5, 2, 3))
      const byCurrency = await w.exportList(path, { ...scope, sortBy: 'currency', sortOrder: 'desc' })
      expect({ path, status: byCurrency.status }).toEqual({ path, status: 200 })
      expect(await exportedNumbers(byCurrency, 'INV')).toEqual(inv(4, 1, 5, 3, 2))
    }
  })
})
