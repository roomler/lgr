import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'
import { pdfHasText } from '../../../e2e/tests/helpers/pdf-text'

/**
 * Owner, 2026-12-12: a printed line shows the figures the document's page shows for it. The page shows a line's NET as
 * quantity × price less the discount, and its GROSS with the VAT on that, each to the cent. The print showed the
 * stored gross less the stored VAT, each rounded on its own, a cent off on these three lines (20 % VAT):
 *
 *   1 × 1.2143   net 1.21, gross 1.46   (printed 1.46 − 0.24 = 1.22)
 *   5 × 0.7158   net 3.58, gross 4.29   (printed 4.29 − 0.72 = 3.57)
 *   20 × 0.0614  net 1.23, gross 1.47   (printed 1.47 − 0.25 = 1.22)
 *
 * Through the real routes: the PDF and the sheet, each with the legacy columns and with the grid's (`lineColumns`),
 * and the list export. Fake data only. NOTE: no `.rejects` / `.resolves` (they deadlock the Windows runner).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceExportController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetAllHomes()
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sign = (claims: Record<string, unknown>): Promise<string> => (signer as any).decorator.jwt.sign(claims)

/** The three lines as the form stores them: VAT and gross each rounded on its own. */
const LINES = [
  { description: 'Test screw', quantity: 1, unit: 'pcs', unitPrice: 1.2143, discount: 0, taxRate: 20, taxAmount: 0.24, lineTotal: 1.46 },
  { description: 'Test washer', quantity: 5, unit: 'pcs', unitPrice: 0.7158, discount: 0, taxRate: 20, taxAmount: 0.72, lineTotal: 4.29 },
  { description: 'Test nut', quantity: 20, unit: 'pcs', unitPrice: 0.0614, discount: 0, taxRate: 20, taxAmount: 0.25, lineTotal: 1.47 },
]
const PRICES = ['1.2143', '0.7158', '0.0614']
const NET = [1.21, 3.58, 1.23]
const GROSS = [1.46, 4.29, 1.47]
/** What the print said before. */
const OLD_NET = ['1.22', '3.57', '1.22']

async function world() {
  const org = await createTestOrg({ name: 'Example Ltd' } as any)
  await homeNewOrg(org._id)
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const token = await sign({
    id: String(admin._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'User', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const customer = await createTestContact(org._id, { companyName: 'Buyer One' } as any)
  const invoice = async (extra: Record<string, unknown> = {}) => String((await createTestInvoice(org._id, customer._id as any, {
    invoiceNumber: 'INV-00001', status: 'sent', lines: LINES, subtotal: 6.02, taxTotal: 1.2, total: 7.22, ...extra,
  } as any))._id)
  const get = (path: string) => app.handle(new Request(`http://localhost/org/${orgId}${path}`, { headers: { authorization: `Bearer ${token}` } }))
  const post = (path: string, body: unknown) => app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }))
  return { invoice, get, post }
}

/** The rows of a workbook's first sheet, each as its cells' values. */
async function sheetRows(res: Response): Promise<any[][]> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as any)
  const rows: any[][] = []
  wb.worksheets[0]!.eachRow((row) => { rows.push((row.values as any[]).slice(1)) })
  return rows
}

/** The cells under `heading`, for the `n` rows under the heading row. */
function column(rows: any[][], heading: string, n: number): unknown[] {
  const at = rows.findIndex((r) => r.includes(heading))
  expect(at).toBeGreaterThanOrEqual(0)
  const col = rows[at]!.indexOf(heading)
  return rows.slice(at + 1, at + 1 + n).map((r) => r[col])
}

describe('the PDF prints each line\'s figures as its page shows them', () => {
  it('the legacy form: „Стойност" is the line\'s net, after its price', async () => {
    const w = await world()
    const res = await w.get(`/invoicing/export/${await w.invoice()}?format=pdf&locale=bg`)
    expect(res.status).toBe(200)
    const pdf = Buffer.from(await res.arrayBuffer())
    PRICES.forEach((price, i) => {
      expect(pdfHasText(pdf, `${price}${NET[i]!.toFixed(2)}`), `line ${i + 1} prints ${NET[i]}`).toBe(true)
      expect(pdfHasText(pdf, `${price}${OLD_NET[i]}`), `line ${i + 1} no longer prints ${OLD_NET[i]}`).toBe(false)
    })
  }, 60_000)

  it('the grid\'s columns: the net, then the gross', async () => {
    const w = await world()
    const res = await w.get(`/invoicing/export/${await w.invoice()}?format=pdf&locale=bg&lineColumns=qty,unitPrice,lineSubtotal,lineTotal`)
    expect(res.status).toBe(200)
    const pdf = Buffer.from(await res.arrayBuffer())
    PRICES.forEach((price, i) => {
      expect(pdfHasText(pdf, `${price}${NET[i]!.toFixed(2)}${GROSS[i]!.toFixed(2)}`), `line ${i + 1}`).toBe(true)
    })
  }, 60_000)
})

describe('the sheet holds the same figures, as numbers', () => {
  it('with the grid\'s columns: the net and the gross', async () => {
    const w = await world()
    const res = await w.get(`/invoicing/export/${await w.invoice()}?format=xlsx&locale=en&lineColumns=lineSubtotal,lineTotal`)
    expect(res.status).toBe(200)
    const rows = await sheetRows(res)
    expect(column(rows, 'Subtotal', 3)).toEqual(NET)
    expect(column(rows, 'Total', 3)).toEqual(GROSS)
  }, 60_000)

  it('the legacy sheet: its line total is the gross', async () => {
    const w = await world()
    const res = await w.get(`/invoicing/export/${await w.invoice()}?format=xlsx&locale=en&mode=detailed`)
    expect(res.status).toBe(200)
    expect(column(await sheetRows(res), 'Line Total', 3)).toEqual(GROSS)
  }, 60_000)

  it('the list export: each line\'s total is its gross', async () => {
    const w = await world()
    await w.invoice()
    const res = await w.post('/invoicing/export/list', { docType: 'invoice', direction: 'outgoing', mode: 'detailed', format: 'xlsx', locale: 'en' })
    expect(res.status).toBe(200)
    expect(column(await sheetRows(res), 'Line Total', 3)).toEqual(GROSS)
  }, 60_000)
})
