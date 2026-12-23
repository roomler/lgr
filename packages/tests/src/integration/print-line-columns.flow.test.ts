import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { Contact, EmailLog, InternalOrder, Order, Org, Role, User } from 'db/models'
import { withImplied, type CapabilityId } from 'config/access'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { tierLabel } from 'config/price-tiers'
import { orderSheetI18n } from 'reporting/order-sheet.i18n'
import { invoiceExportController } from 'api/src/invoicing/controllers/invoice-export.controller'
import { docEmailController } from 'api/src/invoicing/controllers/doc-email.controller'
import { orderController } from 'api/src/invoicing/controllers/order.controller'
import { internalOrderController } from 'api/src/invoicing/controllers/internal-order.controller'
import { docEmailRenderers } from 'api/src/invoicing/lib/doc-email'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import {
  createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser, createTestWarehouse,
} from '../helpers/factories'

/**
 * A document's print takes its line grid's columns, in their order (`lineColumns`, 2026-12-10), over HTTP through the
 * real controllers:
 *
 *   GET  invoicing/export/:id?lineColumns=a,b          the download (PDF and sheet)
 *   POST invoicing/export/:id/email   { lineColumns }  the single mail
 *   POST invoicing/export/email       { lineColumns, items: [{ id, lineColumns? }] }   the mail of ticked documents
 *   GET  invoicing/orders/:id/export, invoicing/internal-orders/:id/export   the order sheets (code, tariffCode)
 *   POST invoicing/export/list       { lineColumns }  a list's export, detailed mode (#1348)
 *
 * The sheet is read cell by cell; a PDF is compared whole with another print of the same document (a mail's
 * attachment is the download's file), and the mail of ticked documents prints through `docEmailRenderers`, so a test
 * sees which columns each document was printed with.
 *
 * NOTE: no `.rejects` / `.resolves` (they deadlock the Windows runner).
 */

const TO = 'customer@buyer.test'
const realFetch = globalThis.fetch
const saved = {
  key: config.email.sendgridApiKey,
  invoice: docEmailRenderers.invoice, orderSheet: docEmailRenderers.orderSheet, internalOrder: docEmailRenderers.internalOrder,
}

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any)
    .use(invoiceExportController).use(docEmailController).use(orderController).use(internalOrderController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  globalThis.fetch = realFetch
  ;(config.email as any).sendgridApiKey = saved.key
  docEmailRenderers.invoice = saved.invoice
  docEmailRenderers.orderSheet = saved.orderSheet
  docEmailRenderers.internalOrder = saved.internalOrder
  forgetAllHomes()
  await clearCollections()
}, 30_000)

/** SendGrid, faked: every request is kept. */
function fakeSendGrid() {
  ;(config.email as any).sendgridApiKey = 'SG.test-key'
  const sent: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.sendgrid.com/')) {
      sent.push(JSON.parse(init.body))
      return new Response('', { status: 202 })
    }
    return realFetch(url, init)
  }) as any
  return sent
}

/** What the mail of ticked documents printed: each document, with the columns it was printed with. */
function fakePrinting() {
  const printed: Array<{ id?: string; order?: string; lineColumns: unknown }> = []
  docEmailRenderers.invoice = (async (_orgId: string, id: string, opts: any) => {
    printed.push({ id, lineColumns: opts?.lineColumns })
    return { ok: true, buffer: Buffer.from(`%PDF ${id}`), filename: `${id}.pdf` }
  }) as any
  docEmailRenderers.orderSheet = (async (ctx: any) => {
    printed.push({ order: ctx.order.orderNumber, lineColumns: ctx.lineColumns, codes: ctx.productInfo } as any)
    return Buffer.from(`%PDF ${ctx.order.orderNumber}`)
  }) as any
  docEmailRenderers.internalOrder = (async (_orgId: string, id: string, opts: any) => {
    printed.push({ id, lineColumns: opts?.lineColumns })
    return { ok: true, buffer: Buffer.from(`%PDF ${id}`), filename: `${id}.pdf` }
  }) as any
  return printed
}

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sign = (claims: Record<string, unknown>): Promise<string> => (signer as any).decorator.jwt.sign(claims)
const tier = (name: string, finalPrice: number) => ({ name, percent: 0, finalPrice, manualOverride: true })

/** The rows of a workbook's first sheet, each as its cells' values; an empty cell is ''. */
async function sheetRows(res: Response): Promise<any[][]> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as any)
  const rows: any[][] = []
  wb.worksheets[0]!.eachRow({ includeEmpty: true }, (row) => {
    const values = (row.values as any[]).slice(1)
    rows.push(Array.from(values, (v) => (v === undefined || v === null ? '' : v)))
  })
  return rows
}

/**
 * A sheet's line table: the heading row that starts `first`, and the `n` rows under it, each as wide as the headings
 * (a sheet keeps no trailing empty cell).
 */
async function lineTable(res: Response, n: number, first: string[]) {
  const rows = await sheetRows(res)
  const at = rows.findIndex((r) => first.every((cell, i) => r[i] === cell))
  expect(at).toBeGreaterThanOrEqual(0)
  const headings = rows[at]!
  const lines = rows.slice(at + 1, at + 1 + n).map((r) => [...r, ...Array(Math.max(0, headings.length - r.length)).fill('')])
  return { headings, lines }
}

const pdfBytes = async (res: Response) => Buffer.from(await res.arrayBuffer()).toString('latin1')

/**
 * What a PDF draws: its streams (pages, fonts, images), in order. Two prints of one document differ in Chrome's
 * creation time and its structure-tree node ids, never in a stream.
 */
const drawn = (pdf: string): string[] => [...pdf.matchAll(/stream\r?\n([\s\S]*?)endstream/g)].map((m) => m[1]!)

async function world() {
  const org = await createTestOrg({ name: 'Example Ltd' } as any)
  // On an organization's own server its home is recorded before anything else is written for it.
  await homeNewOrg(org._id)
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const token = await sign({
    id: String(admin._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'User', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const customer = await createTestContact(org._id, { companyName: 'Buyer One', email: 'accounts@buyer.test' } as any)
  const supplier = await createTestContact(org._id, { type: 'supplier', companyName: 'Supplier One', email: 'sales@supplier.test' } as any)
  const store = await createTestWarehouse(org._id, { name: 'Main store' } as any)
  const bolt = await createTestProduct(org._id, {
    sku: 'PRD-0001', name: 'Bolt M8', code: 'BLT-08', tariffCode: '73181568', unit: 'pcs',
    purchasePrice: 5, sellingPrice: 9, taxRate: 20, priceTiers: [tier('Доставна цена', 4.5), tier('Цена 1', 8)],
  } as any)

  /** A line of the bolt from the store, and a line of no article: 2 × 50 at 20 % (net 100, gross 120), 1 × 10. */
  const lines = () => [
    { productId: bolt._id, warehouseId: store._id, description: 'Bolt M8, zinc', quantity: 2, unit: 'pcs', unitPrice: 50, discount: 0, taxRate: 20, taxAmount: 20, lineTotal: 120 },
    { description: 'Delivery', quantity: 1, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 12 },
  ]
  let seq = 0
  async function invoice(extra: Record<string, any> = {}) {
    const d: any = await createTestInvoice(org._id, customer._id as any, {
      invoiceNumber: `INV-${String(++seq).padStart(5, '0')}`, status: 'sent', lines: lines(), subtotal: 110, taxTotal: 22, total: 132, ...extra,
    } as any)
    return String(d._id)
  }
  const bill = () => invoice({ direction: 'incoming', contactId: supplier._id, invoiceNumber: `BILL-${String(++seq).padStart(5, '0')}`, status: 'received' })

  async function raw(method: string, path: string, body?: unknown, as: string = token) {
    return app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
  }
  async function call(method: string, path: string, body?: unknown, as?: string) {
    const res = await raw(method, path, body, as)
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  /**
   * A person of a role of their own (FR-27) that reads and prints bills, with `caps` as stored: the role editor saves
   * a role with what its pages imply (`withImplied`), and reading bills implies the cost figures.
   */
  let people = 0
  async function personOfRole(caps: CapabilityId[]): Promise<string> {
    await Org.updateOne({ _id: org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
    const n = ++people
    const role: any = await Role.create({
      orgId: org._id, name: `Clerk ${n}`, isBuiltin: false, edited: true, version: 1,
      legacy: { role: 'member', permissions: ['invoicing.read', 'inventory.read'] }, caps,
    } as any)
    const member = await createTestUser(org._id, { role: 'member', username: `clerk${n}`, email: `clerk${n}@print.test` } as any)
    await User.updateOne({ _id: member._id }, { $set: { roleId: role._id } }).exec()
    forgetMember(member._id)
    forgetRole(role._id)
    return sign(await tokenize((await User.findById(member._id).exec())!) as any)
  }

  /** A supplier order of one group: the bolt, ten of it. */
  async function supplierOrder() {
    const order: any = await Order.create({
      orgId: org._id, orderNumber: 'ORDO-00007', status: 'sent', statusHistory: [{ status: 'sent', changedAt: new Date() }],
      issueDate: new Date('2026-12-01T00:00:00Z'), currency: 'EUR', exchangeRate: 1,
      supplierGroups: [{
        supplierId: supplier._id,
        lines: [{ productId: bolt._id, description: bolt.name, sku: bolt.sku, quantity: 10, unit: 'pcs', expectedUnitPrice: 4.5, allocations: [] }],
      }],
      createdBy: admin._id,
    } as any)
    return { id: String(order._id), groupId: String(order.supplierGroups[0]._id) }
  }

  /** A confirmed customer order: the bolt, twelve of it. */
  async function customerOrder() {
    const order: any = await InternalOrder.create({
      orgId: org._id, orderNumber: 'ORDI-2026-00003', status: 'confirmed', statusHistory: [{ status: 'confirmed', changedAt: new Date() }],
      contactId: customer._id, issueDate: new Date('2026-12-01T00:00:00Z'), requestedDeliveryDate: new Date('2026-12-05T00:00:00Z'),
      priority: 'normal', currency: 'EUR', exchangeRate: 1,
      lines: [{ productId: bolt._id, description: bolt.name, quantity: 12, unit: 'pcs', expectedUnitPrice: 9 }],
      createdBy: admin._id,
    } as any)
    return String(order._id)
  }

  return { org, orgId, token, store, bolt, invoice, bill, raw, call, personOfRole, supplierOrder, customerOrder }
}

describe('the download: GET invoicing/export/:id?lineColumns=', () => {
  it('the sheet prints the grid\'s columns in the order given, after the line number and the description', async () => {
    const w = await world()
    const id = await w.invoice()
    const res = await w.raw('GET', `/invoicing/export/${id}?format=xlsx&locale=en&lineColumns=tariffCode,qty,code,warehouse,lineSubtotal,lineTotal`)
    expect(res.status).toBe(200)

    const { headings, lines } = await lineTable(res, 2, ['No', 'Description'])
    expect(headings).toEqual(['No', 'Description', 'Tariff code', 'Qty', 'Code', 'Warehouse', 'Subtotal', 'Total'])
    // The codes are the article's own, as the grid shows them; a line of no article has none. `lineSubtotal` is the
    // NET value, `lineTotal` the GROSS one, each as the page shows it.
    expect(lines).toEqual([
      [1, 'Bolt M8, zinc', '73181568', 2, 'BLT-08', 'Main store', 100, 120],
      [2, 'Delivery', '', 1, '', '', 10, 12],
    ])
  }, 60_000)

  it('the description stays right after the line number wherever the list puts it, and an outgoing document prints no `gr:` column', async () => {
    const w = await world()
    const id = await w.invoice()
    const res = await w.raw('GET', `/invoicing/export/${id}?format=xlsx&locale=en&lineColumns=lineTotal,gr:purchasePrice,description,code`)
    expect(res.status).toBe(200)
    const { headings } = await lineTable(res, 2, ['No', 'Description'])
    expect(headings).toEqual(['No', 'Description', 'Total', 'Code'])
  }, 60_000)

  it('an unknown key is 422, naming every one, before anything is printed', async () => {
    const w = await world()
    const id = await w.invoice()
    const res = await w.call('GET', `/invoicing/export/${id}?format=xlsx&locale=en&lineColumns=qty,nope,gr:bogus,quantity`)
    expect(res.status).toBe(422)
    expect(res.json).toMatchObject({ code: 'unknown_line_column', unknown: ['nope', 'gr:bogus', 'quantity'] })
    // The legacy `columns` keeps its own words and its own 400.
    expect((await w.call('GET', `/invoicing/export/${id}?format=xlsx&columns=qty`)).status).toBe(400)
  }, 60_000)

  it('a bill prints the article\'s fields; a price level the role was not given is dropped, whatever it asks', async () => {
    const w = await world()
    const id = await w.bill()
    const asked = `/invoicing/export/${id}?format=xlsx&locale=en&lineColumns=qty,gr:purchasePrice,gr:sellingPrice,gr:tier_delivery,gr:tier_wholesale,gr:tier_1,gr:tier_3`
    const [delivery, wholesale, one, three] = ['Доставна цена', 'Цена на едро', 'Цена 1', 'Цена 3'].map((name) => tierLabel(name, 'en'))

    const all = await lineTable(await w.raw('GET', asked), 2, ['No', 'Description'])
    expect(all.headings).toEqual(['No', 'Description', 'Qty', 'Buying price', 'Selling price', delivery, wholesale, one, three])
    // A slot the article does not hold prints nothing; neither does a line of no article.
    expect(all.lines).toEqual([
      [1, 'Bolt M8, zinc', 2, 5, 9, 4.5, '', 8, ''],
      [2, 'Delivery', 1, '', '', '', '', '', ''],
    ])

    // Saved by the role editor: reading bills implies the cost figures, and this role was given „Цена 1" only.
    const clerk = await w.personOfRole(withImplied(['bills.view', 'sales-docs.view', 'sales-docs.export', 'products.view', 'products.price:selling', 'products.price:1']))
    const res = await w.raw('GET', asked, undefined, clerk)
    expect(res.status).toBe(200)
    const trimmed = await lineTable(res, 2, ['No', 'Description'])
    expect(trimmed.headings).toEqual(['No', 'Description', 'Qty', 'Buying price', 'Selling price', delivery, one])
    expect(trimmed.lines[0]).toEqual([1, 'Bolt M8, zinc', 2, 5, 9, 4.5, 8])
  }, 60_000)

  it('a role stored without the cost figures prints no buying price and no delivery price: the gate is the grant, not the editor', async () => {
    const w = await world()
    const id = await w.bill()
    const caps = withImplied(['bills.view', 'sales-docs.view', 'sales-docs.export', 'products.view', 'products.price:selling', 'products.price:1'])
      .filter((c) => c !== 'products.costs')
    const reader = await w.personOfRole(caps)
    const res = await w.raw('GET', `/invoicing/export/${id}?format=xlsx&locale=en&lineColumns=gr:purchasePrice,qty,gr:tier_delivery,gr:sellingPrice`, undefined, reader)
    expect(res.status).toBe(200)
    const { headings, lines } = await lineTable(res, 1, ['No', 'Description'])
    expect(headings).toEqual(['No', 'Description', 'Qty', 'Selling price'])
    expect(lines[0]).toEqual([1, 'Bolt M8, zinc', 2, 9])
  }, 60_000)
})

describe('the single mail: POST invoicing/export/:id/email { lineColumns }', () => {
  it('an unknown key is 422 and nothing is sent; a `gr:` key is a known one, and never printed', async () => {
    const sent = fakeSendGrid()
    const w = await world()
    const id = await w.invoice()
    for (const lineColumns of [['qty', 'nope'], ['gr:bogus']]) {
      const res = await w.call('POST', `/invoicing/export/${id}/email`, { to: TO, locale: 'en', lineColumns })
      expect(res.status).toBe(422)
      expect(res.json).toMatchObject({ code: 'unknown_line_column', unknown: lineColumns.slice(-1) })
    }
    expect(sent).toHaveLength(0)
    expect(await EmailLog.countDocuments({})).toBe(0)
  }, 60_000)

  it('the attachment is the download printed with the same columns, less the article\'s own fields', async () => {
    const sent = fakeSendGrid()
    const w = await world()
    const id = await w.invoice()

    const mailed = await w.call('POST', `/invoicing/export/${id}/email`, { to: TO, locale: 'en', lineColumns: ['code', 'gr:purchasePrice', 'qty'] })
    expect(mailed.status).toBe(200)
    expect(mailed.json).toEqual({ sent: true, to: TO })
    expect(sent).toHaveLength(1)
    const attachment = Buffer.from(sent[0].attachments[0].content, 'base64').toString('latin1')
    expect(attachment.startsWith('%PDF')).toBe(true)

    const printed = await w.raw('GET', `/invoicing/export/${id}?format=pdf&locale=en&lineColumns=code,qty`)
    expect(printed.status).toBe(200)
    const mailedDrawing = drawn(attachment)
    expect(mailedDrawing.length).toBeGreaterThan(0)
    expect(mailedDrawing).toEqual(drawn(await pdfBytes(printed)))
    // And the columns made a difference: the same document without them draws another page.
    const legacy = await w.raw('GET', `/invoicing/export/${id}?format=pdf&locale=en`)
    expect(drawn(await pdfBytes(legacy))).not.toEqual(mailedDrawing)
  }, 180_000)
})

describe('the mail of ticked documents: POST invoicing/export/email', () => {
  it('an item\'s own columns win over the request\'s, and no document is mailed with a `gr:` column', async () => {
    fakeSendGrid()
    const printed = fakePrinting()
    const w = await world()
    const invoice = await w.invoice()
    const creditNote = await w.invoice({ type: 'credit_note' })
    const bill = await w.bill()

    const res = await w.call('POST', '/invoicing/export/email', {
      kind: 'invoice', to: TO, locale: 'en',
      lineColumns: ['qty', 'gr:purchasePrice', 'lineTotal'],
      items: [
        { id: invoice, lineColumns: ['code', 'qty'] },
        { id: creditNote },
        { id: bill, lineColumns: ['gr:sellingPrice', 'unitPrice', 'gr:tier_1'] },
      ],
    })
    expect(res.status).toBe(200)
    expect(res.json.results.map((r: any) => r.status)).toEqual(['sent', 'sent', 'sent'])
    expect(printed).toEqual([
      { id: invoice, lineColumns: ['code', 'qty'] },
      { id: creditNote, lineColumns: ['qty', 'lineTotal'] },
      { id: bill, lineColumns: ['unitPrice'] },
    ])
  }, 60_000)

  it('without `lineColumns` anywhere every document prints as it always did', async () => {
    fakeSendGrid()
    const printed = fakePrinting()
    const w = await world()
    const invoice = await w.invoice()
    const res = await w.call('POST', '/invoicing/export/email', { kind: 'invoice', to: TO, items: [{ id: invoice }] })
    expect(res.status).toBe(200)
    expect(printed).toEqual([{ id: invoice, lineColumns: undefined }])
  }, 60_000)

  it('an unknown key is 422: an item\'s refusal names the item, and nothing is printed or sent', async () => {
    const sent = fakeSendGrid()
    const printed = fakePrinting()
    const w = await world()
    const [a, b] = [await w.invoice(), await w.invoice()]

    const byItem = await w.call('POST', '/invoicing/export/email', {
      kind: 'invoice', to: TO, lineColumns: ['qty'], items: [{ id: a, lineColumns: ['code'] }, { id: b, lineColumns: ['code', 'nope'] }],
    })
    expect(byItem.status).toBe(422)
    expect(byItem.json).toMatchObject({ code: 'unknown_line_column', unknown: ['nope'], id: b })

    const byRequest = await w.call('POST', '/invoicing/export/email', { kind: 'invoice', to: TO, lineColumns: ['gr:bogus'], items: [{ id: a }] })
    expect(byRequest.status).toBe(422)
    expect(byRequest.json).toMatchObject({ code: 'unknown_line_column', unknown: ['gr:bogus'] })
    expect(byRequest.json.id).toBeUndefined()

    expect(printed).toEqual([])
    expect(sent).toHaveLength(0)
  }, 60_000)

  it('an order\'s sheet takes the request\'s two code columns and nothing else; an item\'s own list is not an order\'s', async () => {
    fakeSendGrid()
    const printed = fakePrinting()
    const w = await world()
    const order = await w.supplierOrder()
    const customerOrder = await w.customerOrder()

    const refused = await w.call('POST', '/invoicing/export/email', { kind: 'order', to: TO, lineColumns: ['code', 'qty'], items: [{ id: order.id, groupId: order.groupId }] })
    expect(refused.status).toBe(422)
    expect(refused.json).toMatchObject({ code: 'unknown_line_column', unknown: ['qty'] })

    const ok = await w.call('POST', '/invoicing/export/email', {
      kind: 'order', to: TO, lineColumns: ['tariffCode', 'code'], items: [{ id: order.id, groupId: order.groupId, lineColumns: ['nope'] }],
    })
    expect(ok.status).toBe(200)
    const sheet: any = printed.at(-1)
    expect(sheet.lineColumns).toEqual(['tariffCode', 'code'])
    // The sheet's builder read the article's codes for it.
    expect(sheet.codes[String(w.bolt._id)]).toMatchObject({ code: 'BLT-08', tariffCode: '73181568' })

    const ordi = await w.call('POST', '/invoicing/export/email', { kind: 'internal-order', to: TO, lineColumns: ['code'], items: [{ id: customerOrder }] })
    expect(ordi.status).toBe(200)
    expect(printed.at(-1)).toEqual({ id: customerOrder, lineColumns: ['code'] })
  }, 60_000)
})

describe('the order sheets: lineColumns ⊆ code, tariffCode', () => {
  it('the supplier order\'s two sheets print the codes right after the article, in the order asked', async () => {
    const w = await world()
    const order = await w.supplierOrder()
    const t = orderSheetI18n('en')
    const base = `/invoicing/orders/${order.id}/export?groupId=${order.groupId}&format=xlsx&locale=en&lineColumns=tariffCode,code`

    const supplier = await lineTable(await w.raw('GET', `${base}&variant=supplier`), 1, ['№', t.product])
    expect(supplier.headings.slice(0, 5)).toEqual(['№', t.product, 'Tariff code', 'Code', t.sku])
    expect(supplier.lines[0]!.slice(0, 5)).toEqual([1, 'Bolt M8', '73181568', 'BLT-08', 'PRD-0001'])

    const internal = await lineTable(await w.raw('GET', `${base}&variant=internal`), 1, ['№', t.product])
    expect(internal.headings.slice(0, 5)).toEqual(['№', t.product, 'Tariff code', 'Code', t.sku])
    expect(internal.lines[0]!.slice(0, 5)).toEqual([1, 'Bolt M8', '73181568', 'BLT-08', 'PRD-0001'])

    // Without the columns, the sheet is what it always was.
    const legacy = await lineTable(await w.raw('GET', base.replace('&lineColumns=tariffCode,code', '')), 1, ['№', t.product])
    expect(legacy.headings.slice(0, 3)).toEqual(['№', t.product, t.sku])
  }, 60_000)

  it('a key outside the two codes is 422 on either order\'s sheet', async () => {
    const w = await world()
    const order = await w.supplierOrder()
    const customerOrder = await w.customerOrder()
    const ordo = await w.call('GET', `/invoicing/orders/${order.id}/export?groupId=${order.groupId}&format=xlsx&lineColumns=code,qty`)
    expect(ordo.status).toBe(422)
    expect(ordo.json).toMatchObject({ code: 'unknown_line_column', unknown: ['qty'] })
    const ordi = await w.call('GET', `/invoicing/internal-orders/${customerOrder}/export?lineColumns=tariffCode,unitPrice`)
    expect(ordi.status).toBe(422)
    expect(ordi.json).toMatchObject({ code: 'unknown_line_column', unknown: ['unitPrice'] })
  }, 60_000)

  it('the customer order\'s sheet prints with the codes', async () => {
    const w = await world()
    const customerOrder = await w.customerOrder()
    const res = await w.raw('GET', `/invoicing/internal-orders/${customerOrder}/export?locale=en&lineColumns=code,tariffCode`)
    expect(res.status).toBe(200)
    expect((await pdfBytes(res)).startsWith('%PDF')).toBe(true)
  }, 180_000)
})

describe('a list\'s export: POST invoicing/export/list { lineColumns } (#1348)', () => {
  /** The list's detailed sheet: every row under the heading row, each as wide as the headings. */
  async function listSheet(res: Response) {
    const rows = await sheetRows(res)
    const headings = rows[0]!
    return { headings, rows: rows.slice(1).map((r) => [...r, ...Array(Math.max(0, headings.length - r.length)).fill('')]) }
  }
  const body = (extra: Record<string, unknown>) => ({ docType: 'invoice', direction: 'outgoing', format: 'xlsx', mode: 'detailed', locale: 'en', ...extra })

  it('the sheet prints the document\'s and the contact\'s fields, then the grid\'s columns in the order given', async () => {
    const w = await world()
    await w.invoice()
    await Contact.updateOne({ orgId: w.orgId, companyName: 'Buyer One' }, { $set: { taxNumber: '201234567', vatNumber: 'BG201234567' } }).exec()
    const res = await w.raw('POST', '/invoicing/export/list', body({
      columns: ['number', 'contactName', 'contactTaxId', 'contactVatNumber'],
      lineColumns: ['tariffCode', 'qty', 'code', 'warehouse', 'lineSubtotal', 'lineTotal'],
    }))
    expect(res.status).toBe(200)
    const { headings, rows } = await listSheet(res)
    expect(headings).toEqual(['Number', 'Contact', 'EIK', 'VAT number', 'No', 'Description', 'Tariff code', 'Qty', 'Code', 'Warehouse', 'Subtotal', 'Total'])
    expect(rows.slice(0, 2)).toEqual([
      ['INV-00001', 'Buyer One', '201234567', 'BG201234567', 1, 'Bolt M8, zinc', '73181568', 2, 'BLT-08', 'Main store', 100, 120],
      ['INV-00001', 'Buyer One', '201234567', 'BG201234567', 2, 'Delivery', '', 1, '', '', 10, 12],
    ])
  }, 60_000)

  it('the document\'s money columns close each line, after the grid\'s', async () => {
    const w = await world()
    await w.invoice()
    const res = await w.raw('POST', '/invoicing/export/list', body({ columns: ['total', 'number'], lineColumns: ['qty'] }))
    expect(res.status).toBe(200)
    const { headings, rows } = await listSheet(res)
    expect(headings).toEqual(['Number', 'No', 'Description', 'Qty', 'Total'])
    expect(rows[0]).toEqual(['INV-00001', 1, 'Bolt M8, zinc', 2, 132])
  }, 60_000)

  it('a list of bills prints a `gr:` column, a list of sales documents does not', async () => {
    const w = await world()
    await w.invoice()
    await w.bill()
    const lineColumns = ['gr:purchasePrice', 'code']
    const sales = await listSheet(await w.raw('POST', '/invoicing/export/list', body({ columns: ['number'], lineColumns })))
    expect(sales.headings).toEqual(['Number', 'No', 'Description', 'Code'])
    const bills = await listSheet(await w.raw('POST', '/invoicing/export/list', body({ docType: 'bill', direction: 'incoming', columns: ['number'], lineColumns })))
    expect(bills.headings).toEqual(['Number', 'No', 'Description', 'Buying price', 'Code'])
    expect(bills.rows[0]).toEqual(['BILL-00002', 1, 'Bolt M8, zinc', 5, 'BLT-08'])
  }, 60_000)

  it('an unknown key is 422, naming every one; a compact export prints no lines and ignores it', async () => {
    const w = await world()
    await w.invoice()
    const refused = await w.call('POST', '/invoicing/export/list', body({ lineColumns: ['qty', 'nope', 'quantity'] }))
    expect(refused.status).toBe(422)
    expect(refused.json).toMatchObject({ code: 'unknown_line_column', unknown: ['nope', 'quantity'] })

    await Contact.updateOne({ orgId: w.orgId, companyName: 'Buyer One' }, { $set: { vatNumber: 'BG201234567' } }).exec()
    const compact = await listSheet(await w.raw('POST', '/invoicing/export/list', body({ mode: 'compact', columns: ['number', 'contactVatNumber'], lineColumns: ['qty'] })))
    expect(compact.headings).toEqual(['Number', 'VAT number'])
    expect(compact.rows[0]).toEqual(['INV-00001', 'BG201234567'])
  }, 60_000)

  it('without `lineColumns` the detailed sheet keeps the legacy line columns', async () => {
    const w = await world()
    await w.invoice()
    const { headings } = await listSheet(await w.raw('POST', '/invoicing/export/list', body({ columns: ['number', 'description', 'quantity', 'lineTotal'] })))
    expect(headings).toEqual(['Number', 'Description', 'Qty', 'Line Total'])
  }, 60_000)

  it('the PDF prints with the grid\'s columns', async () => {
    const w = await world()
    await w.invoice()
    const res = await w.raw('POST', '/invoicing/export/list', body({
      format: 'pdf', columns: ['number', 'contactName', 'contactTaxId', 'contactVatNumber'],
      lineColumns: ['code', 'tariffCode', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal'],
    }))
    expect(res.status).toBe(200)
    expect((await pdfBytes(res)).startsWith('%PDF')).toBe(true)
  }, 180_000)
})
