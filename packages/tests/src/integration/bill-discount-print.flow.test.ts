import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'
import { pdfHasText } from '../../../e2e/tests/helpers/pdf-text'

/**
 * #1784: the print of a purchase bill shows its discounts: a line's in its value, both in the totals. An issued document
 * with a line's discount prints as it did. NOTE: no `.rejects` / `.resolves` (they deadlock the Windows runner).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceExportController) }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetAllHomes(); await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const row = (discount: number) => ({ description: 'Test screw', quantity: 10, unit: 'pcs', unitPrice: 6, discount, taxRate: 20, taxAmount: 12 * (1 - discount / 100), lineTotal: 72 * (1 - discount / 100) })
/** 60.00, 10 % off its line, 5.00 off the whole: 49.00, VAT 9.80, 58.80. */
const BOTH = { lines: [row(10)], subtotal: 60, discountTotal: 11, taxTotal: 9.8, total: 58.8 }
const LINE = { lines: [row(10)], subtotal: 60, discountTotal: 6, taxTotal: 10.8, total: 64.8 }
const NONE = { lines: [row(0)], subtotal: 60, discountTotal: 0, taxTotal: 12, total: 72 }

async function printer() {
  const org = await createTestOrg({ name: 'Example Ltd' } as any)
  await homeNewOrg(org._id)
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const token = await (signer as any).decorator.jwt.sign({ id: String(admin._id), orgId, role: 'admin', email: 'a@test.com', username: 'admin', firstName: 'T', lastName: 'U', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [] })
  const party = await createTestContact(org._id, { companyName: 'Party One' } as any)
  let n = 0
  return async (doc: Record<string, unknown>, query: string) => {
    const id = String((await createTestInvoice(org._id, party._id as any, { invoiceNumber: `T-0000${++n}`, status: 'received', direction: 'incoming', ...doc } as any))._id)
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoicing/export/${id}?${query}`, { headers: { authorization: `Bearer ${token}` } }))
    expect(res.status).toBe(200)
    return Buffer.from(await res.arrayBuffer())
  }
}
async function cells(file: Buffer): Promise<unknown[]> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(file as any)
  const out: unknown[] = []
  wb.worksheets[0]!.eachRow((r) => { out.push(...(r.values as unknown[]).slice(1).filter(v => v !== null && v !== undefined)) })
  return out
}
const WORDS = { bg: ['Отстъпка', 'Данъчна основа'], en: ['Discount', 'Tax base'], de: ['Rabatt', 'Bemessungsgrundlage'], mk: ['Попуст', 'Даночна основа'] }

describe('#1784: the print of a purchase bill with a discount', () => {
  it('the PDF: the line at its net, the discounts and the tax base in the totals, in each language', async () => {
    const print = await printer()
    for (const [locale, [off, base]] of Object.entries(WORDS)) {
      const pdf = await print(BOTH, `format=pdf&locale=${locale}`)
      for (const text of ['54.00', off, '-11.00', base, '49.00', '58.80']) expect(pdfHasText(pdf, text), `${locale}: ${text}`).toBe(true)
    }
    const line = await print(LINE, 'format=pdf&locale=en&lineColumns=qty,unitPrice,discount,lineSubtotal')
    for (const text of ['6.000010.0054.00', 'Discount', '-6.00', 'Tax base']) expect(pdfHasText(line, text), text).toBe(true)
  }, 120_000)

  it('the sheet: the same two figures', async () => {
    const print = await printer()
    // A merged label is read once for each of its cells.
    const got = (await cells(await print(BOTH, 'format=xlsx&locale=en&lineColumns=qty,unitPrice,lineSubtotal'))).filter((v, i, all) => v !== all[i - 1])
    expect(got.slice(got.indexOf('Discount:'), got.indexOf('Discount:') + 4)).toEqual(['Discount:', -11, 'Tax base:', 49])
    expect(got).toContain(54)
  }, 60_000)

  it('a bill without one, and an issued invoice with a discount of its line: neither row', async () => {
    const print = await printer()
    for (const doc of [NONE, { ...LINE, direction: 'outgoing', status: 'sent' }]) {
      expect(pdfHasText(await print(doc, 'format=pdf&locale=en'), 'Tax base')).toBe(false)
      expect(await cells(await print(doc, 'format=xlsx&locale=en&mode=detailed'))).not.toContain('Tax base:')
    }
    expect(pdfHasText(await print({ ...BOTH, direction: 'outgoing', status: 'sent' }, 'format=pdf&locale=en'), '-11.00')).toBe(true)
  }, 120_000)
})
