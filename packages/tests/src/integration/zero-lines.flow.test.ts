import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { TYPED_LINE_CODE, ZERO_LINE_CODE } from 'config/zero-lines'
import { mongoose } from 'db/connection'
import { Delivery, Identity, Invoice, Org, StockMovement } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { sessionFor } from 'services/biz/auth.service'
import { prepareClashCorrection } from 'services/biz/number-clash.service'
import { createTransferMovements } from 'services/biz/stock-transfer.service'

/**
 * #1485 (owner, 2026-12-21): a line of a document we issue with quantity 0 or unit price 0 is refused, on its create,
 * its save, its issue and its conversion from a quote: `422 line_zero_value`, each such line named by its number. A
 * line below zero stays (an advance or a discount taken off), and a supplier's bill is not asked.
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const sign = (claims: object): Promise<string> => (signer as any).decorator.jwt.sign(claims)

let app: Elysia
let passwordHash: string

beforeAll(async () => {
  await setupTestDB()
  passwordHash = await Bun.password.hash('test123')
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetAllHomes()
  await clearCollections()
}, 30_000)

const line = (description: string, quantity: number, unitPrice: number) => ({
  description, quantity, unit: 'pcs', unitPrice, discount: 0, taxRate: 20,
  taxAmount: quantity * unitPrice * 0.2, lineTotal: quantity * unitPrice * 1.2,
})

/** A body of `POST /invoices` with these lines, its totals summed from them. */
function body(type: string, direction: 'outgoing' | 'incoming', lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) {
  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
  return {
    type, direction, issueDate: '2026-06-15', currency: 'EUR', lines,
    subtotal, taxTotal: subtotal * 0.2, total: subtotal * 1.2, ...extra,
  }
}

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const contact = await createTestContact(org._id)
  const email = `admin-${Math.random().toString(36).slice(2, 8)}@zero-lines.test`
  const identity = await Identity.create({ email, firstName: 'F', lastName: 'Admin', isActive: true, passwordSetBy: 'self', password: passwordHash } as any)
  const user = await createTestUser(org._id, { role: 'admin', email, identityId: identity._id } as any)
  const token = await sign(await sessionFor(user, identity))

  async function call(method: string, path: string, payload?: any) {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const count = () => Invoice.countDocuments({ orgId }).exec()
  return { org, orgId, contact, user, call, count }
}

const good = line('Bolt M8', 2, 10)

describe('#1485: a document we issue refuses a line at 0', () => {
  it('a sales invoice: quantity 0 is refused, naming the line; nothing is written', async () => {
    const w = await world()
    const res = await w.call('POST', '/invoices', body('invoice', 'outgoing', [good, line('Nut M8', 0, 5)], { contactId: String(w.contact._id) }))
    expect(res.status).toBe(422)
    expect(res.json.code).toBe(ZERO_LINE_CODE)
    expect(res.json.lines).toEqual([{ line: 2, problem: 'zero_quantity' }])
    expect(res.json.message).toContain('Line 2: quantity cannot be 0')
    expect(await w.count()).toBe(0)
  })

  it('unit price 0 is refused on an invoice, an offer, a proforma, a debit note and a cash sale', async () => {
    const w = await world()
    for (const type of ['invoice', 'offer', 'proforma', 'debit_note', 'cash_sale']) {
      const extra: Record<string, unknown> = { contactId: String(w.contact._id) }
      if (type === 'debit_note') {
        const issued = await createTestInvoice(w.org._id, w.contact._id, { status: 'sent' } as any)
        extra.relatedInvoiceId = String(issued._id)
      }
      if (type === 'cash_sale') extra.paymentMethod = 'cash'
      const res = await w.call('POST', '/invoices', body(type, 'outgoing', [line('Gift', 1, 0), good], extra))
      expect({ type, status: res.status, code: res.json?.code }).toEqual({ type, status: 422, code: ZERO_LINE_CODE })
      expect(res.json.message).toContain('Line 1: unit price cannot be 0')
    }
    expect(await Invoice.countDocuments({ orgId: w.orgId, type: { $in: ['offer', 'proforma', 'debit_note', 'cash_sale'] } }).exec()).toBe(0)
  })

  it('a credit note too, every bad line named', async () => {
    const w = await world()
    const issued = await createTestInvoice(w.org._id, w.contact._id, { status: 'sent' } as any)
    const res = await w.call('POST', '/invoices', body('credit_note', 'outgoing', [line('A', 0, 5), good, line('B', 1, 0)], {
      contactId: String(w.contact._id), relatedInvoiceId: String(issued._id),
    }))
    expect(res.status).toBe(422)
    expect(res.json.lines).toEqual([{ line: 1, problem: 'zero_quantity' }, { line: 3, problem: 'zero_price' }])
  })

  it('a line below zero (an advance taken off) stays', async () => {
    const w = await world()
    const res = await w.call('POST', '/invoices', body('invoice', 'outgoing', [line('Goods', 1, 100), line('Advance', 1, -40)], { contactId: String(w.contact._id) }))
    expect(res.status).toBe(200)
    expect(res.json.invoice.lines.map((l: any) => l.unitPrice)).toEqual([100, -40])
  })

  it('a supplier bill with a line at 0 is accepted as before', async () => {
    const w = await world()
    const res = await w.call('POST', '/invoices', body('invoice', 'incoming', [good, line('Free sample', 1, 0), line('Not delivered', 0, 3)], {
      contactId: String(w.contact._id), supplierInvoiceNumber: 'SUP-1',
    }))
    expect(res.status).toBe(200)
    expect(res.json.invoice.lines).toHaveLength(3)
  })

  it('a save of lines with one at 0 is refused, and the document keeps what it held', async () => {
    const w = await world()
    const made = await w.call('POST', '/invoices', body('invoice', 'outgoing', [good], { contactId: String(w.contact._id) }))
    expect(made.status).toBe(200)
    const id = made.json.invoice._id
    const res = await w.call('PUT', `/invoices/${id}`, { lines: [good, line('Nut M8', 3, 0)], subtotal: 20, total: 24 })
    expect(res.status).toBe(422)
    expect(res.json.code).toBe(ZERO_LINE_CODE)
    expect(res.json.message).toContain('Line 2: unit price cannot be 0')
    const stored: any = await Invoice.findById(id).lean().exec()
    expect(stored.lines).toHaveLength(1)
    // A save that sends no lines is not asked.
    const notes = await w.call('PUT', `/invoices/${id}`, { notes: 'Thanks' })
    expect(notes.status).toBe(200)
  })

  it('a draft stored before the rule with a line at 0 is not issued until it is priced', async () => {
    const w = await world()
    const draft = await createTestInvoice(w.org._id, w.contact._id, {
      invoiceNumber: 'DRAFT-INV-ZERO-1', lines: [{ description: 'Unpriced', quantity: 1, unit: 'pcs', unitPrice: 0, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 }],
    } as any)
    const res = await w.call('POST', `/invoices/${draft._id}/send`, {})
    expect(res.status).toBe(422)
    expect(res.json.message).toContain('Line 1: unit price cannot be 0')
    expect(((await Invoice.findById(draft._id).lean().exec()) as any).status).toBe('draft')
  })

  it('an offer stored with a line at 0 says so on its conversion, and becomes nothing', async () => {
    const w = await world()
    const offer = await createTestInvoice(w.org._id, w.contact._id, {
      type: 'offer', invoiceNumber: 'OFR-2026-00001', status: 'sent',
      lines: [{ description: 'Bolt', quantity: 2, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 24 },
        { description: 'Nut', quantity: 0, unit: 'pcs', unitPrice: 5, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 }],
    } as any)
    const res = await w.call('POST', `/invoices/${offer._id}/convert`, { target: 'invoice' })
    expect(res.status).toBe(422)
    expect(res.json.message).toContain('OFR-2026-00001: Line 2: quantity cannot be 0')
    expect(await w.count()).toBe(1)
    expect(((await Invoice.findById(offer._id).lean().exec()) as any).status).toBe('sent')
  })

  it('a delivery (DEL + PPP) refuses a line at quantity 0', async () => {
    const w = await world()
    const inv = await createTestInvoice(w.org._id, w.contact._id, { status: 'sent', paymentMethod: 'bank_transfer' } as any)
    const lineId = String(((await Invoice.findById(inv._id).lean().exec()) as any).lines[0]._id)
    const res = await w.call('POST', '/invoicing/deliveries', { invoiceId: String(inv._id), lines: [{ lineId, quantity: 0 }] })
    expect(res.status).toBe(422)
    expect(res.json.code).toBe('invalid_quantity')
    expect(res.json.message).toContain('Line 1')
    expect(await Delivery.countDocuments({ orgId: w.orgId }).exec()).toBe(0)
  })
})

/** A line stored on a document, as the form saves one (`productId` given: an article line). */
const stored = (description: string, quantity: number, unitPrice: number, productId?: unknown) => ({
  ...(productId ? { productId } : {}), description, quantity, unit: 'pcs', unitPrice, discount: 0, taxRate: 20,
  taxAmount: +(quantity * unitPrice * 0.2).toFixed(2), lineTotal: +(quantity * unitPrice * 1.2).toFixed(2),
})

/** The first status entry the document import writes (`doc-import/persist#persistInvoiceDraft`). */
const IMPORTED = [{ status: 'draft', changedAt: new Date(), reason: 'ocr_import' }]

describe('#1485: what the rule leaves alone, and the doors it was missing', () => {
  it('an invoice for a cash sale keeps the sale\'s lines, one at 0 too: drafted, saved and issued', async () => {
    const w = await world()
    const product = await createTestProduct(w.org._id, { name: 'Bolt', sellingPrice: 10, taxRate: 20 } as any)
    const sale = await createTestInvoice(w.org._id, w.contact._id, {
      type: 'cash_sale', invoiceNumber: 'CS-2026-00001', status: 'paid', paymentMethod: 'cash', issueDate: new Date('2026-06-15'),
      lines: [stored('Bolt', 2, 10, product._id), stored('Gift', 1, 0, product._id)],
      subtotal: 20, taxTotal: 4, total: 24, amountPaid: 24, amountDue: 0,
    } as any)
    const draft = await w.call('POST', `/invoices/${sale._id}/to-invoice`, { contactId: String(w.contact._id), issueDate: '2026-06-16', issue: false })
    expect(draft.status).toBe(200)
    const id = draft.json.invoice.id ?? draft.json.invoice._id
    const held: any = await Invoice.findById(id).lean().exec()
    expect(held.cashSaleRef?.cashSaleId).toBeTruthy()
    expect(held.lines.map((l: any) => l.unitPrice)).toEqual([10, 0])
    const saved = await w.call('PUT', `/invoices/${id}`, { notes: 'For the receipt', lines: held.lines })
    expect({ status: saved.status, code: saved.json?.code }).toEqual({ status: 200, code: undefined })
    const sent = await w.call('POST', `/invoices/${id}/send`, {})
    expect({ status: sent.status, code: sent.json?.code }).toEqual({ status: 200, code: undefined })
    expect(((await Invoice.findById(id).lean().exec()) as any).status).not.toBe('draft')
  }, 60_000)

  it('a cash sale refused for a line at 0 lets the transfers drawn up for it go', async () => {
    const w = await world()
    const product = await createTestProduct(w.org._id, { name: 'Bolt', sellingPrice: 10, taxRate: 20 } as any)
    const till = await createTestWarehouse(w.org._id, { name: 'Till' } as any)
    const depot = await createTestWarehouse(w.org._id, { name: 'Depot' } as any)
    await createTestStockLevel(w.org._id, product._id, depot._id, { quantity: 20, availableQuantity: 20, avgCost: 4 } as any)
    const [transfer] = await createTransferMovements(w.orgId, [{
      productId: String(product._id), productName: 'Bolt', toWarehouseId: String(till._id), toWarehouseName: 'Till',
      sources: [{ fromWarehouseId: String(depot._id), fromWarehouseName: 'Depot', available: 20, transferQuantity: 5 }],
      totalTransfer: 5, deficit: 0,
    } as any], String(w.user._id))
    expect(((await StockMovement.findById(transfer).lean().exec()) as any).status).toBe('draft')
    const lines = [{ ...stored('Bolt', 5, 10, String(product._id)), warehouseId: String(till._id) }, { ...stored('Gift', 1, 0, String(product._id)), warehouseId: String(till._id) }]
    const res = await w.call('POST', '/invoices', body('cash_sale', 'outgoing', lines as any, { paymentMethod: 'cash', pendingTransferIds: [transfer] }))
    expect({ status: res.status, code: res.json?.code }).toEqual({ status: 422, code: ZERO_LINE_CODE })
    expect(((await StockMovement.findById(transfer).lean().exec()) as any).status).toBe('cancelled')
    expect(await w.count()).toBe(0)
  }, 60_000)

  it('a proforma with a line at 0 is not converted into an invoice until it is corrected', async () => {
    const w = await world()
    const proforma = await createTestInvoice(w.org._id, w.contact._id, {
      type: 'proforma', invoiceNumber: 'PRO-2026-00001', status: 'sent',
      lines: [stored('Bolt', 2, 10), stored('Nut', 1, 0)],
    } as any)
    const res = await w.call('POST', `/invoices/${proforma._id}/convert`, { target: 'invoice' })
    expect({ status: res.status, code: res.json?.code }).toEqual({ status: 422, code: ZERO_LINE_CODE })
    expect(res.json.message).toContain('PRO-2026-00001: Line 2: unit price cannot be 0')
    expect(await w.count()).toBe(1)
  })

  it('the import\'s issue of drafts asks a draft a person made, and leaves one the import wrote as it was printed', async () => {
    const w = await world()
    const made = await createTestInvoice(w.org._id, w.contact._id, {
      invoiceNumber: 'DRAFT-INV-HAND-1', lines: [stored('Bolt', 2, 10), stored('Unpriced', 1, 0)],
    } as any)
    const imported = await createTestInvoice(w.org._id, w.contact._id, {
      invoiceNumber: 'DRAFT-INV-OCR-1', statusHistory: IMPORTED, lines: [stored('Bolt', 2, 10), stored('Sample', 1, 0)],
    } as any)
    const res = await w.call('POST', '/doc-import/convert', { target: 'sales_invoice', ids: [String(made._id), String(imported._id)], adjustStock: false })
    expect(res.status).toBe(200)
    const [hand, ocr] = res.json.results
    expect({ ok: hand.ok, code: hand.code, lines: hand.lines }).toEqual({ ok: false, code: ZERO_LINE_CODE, lines: [{ line: 2, problem: 'zero_price' }] })
    expect(hand.error).toContain('Line 2: unit price cannot be 0')
    expect(((await Invoice.findById(made._id).lean().exec()) as any).status).toBe('draft')
    expect({ ok: ocr.ok, error: ocr.error }).toEqual({ ok: true, error: undefined })
    expect(((await Invoice.findById(imported._id).lean().exec()) as any).status).not.toBe('draft')
  }, 60_000)
})

/** The world above, in an org that turned typed lines off; its user is the Administrator. */
async function offWorld() {
  const w = await world()
  await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.invoicing.allowTypedLines': false } }).exec()
  const product = await createTestProduct(w.org._id, { name: 'Bolt', sellingPrice: 10, taxRate: 20 } as any)
  const article = { ...line('Bolt', 2, 10), productId: String(product._id) }
  return { ...w, product, article }
}

describe('#1485: an org that allows no line without an article (settings.invoicing.allowTypedLines: false)', () => {
  it('a create with a typed line is refused, naming it, for the Administrator too; article lines go through', async () => {
    const w = await offWorld()
    const res = await w.call('POST', '/invoices', body('invoice', 'outgoing', [w.article as any, line('Delivery', 1, 15)], { contactId: String(w.contact._id) }))
    expect(res.status).toBe(422)
    expect(res.json.code).toBe(TYPED_LINE_CODE)
    expect(res.json.lines).toEqual([{ line: 2, problem: 'no_article' }])
    expect(res.json.message).toContain('Line 2: no article chosen')
    expect(await w.count()).toBe(0)
    for (const type of ['offer', 'proforma', 'cash_sale']) {
      const extra: Record<string, unknown> = { contactId: String(w.contact._id), ...(type === 'cash_sale' ? { paymentMethod: 'cash' } : {}) }
      const r = await w.call('POST', '/invoices', body(type, 'outgoing', [line('Service', 1, 15)], extra))
      expect({ type, status: r.status, code: r.json?.code }).toEqual({ type, status: 422, code: TYPED_LINE_CODE })
    }
    const ok = await w.call('POST', '/invoices', body('invoice', 'outgoing', [w.article as any], { contactId: String(w.contact._id) }))
    expect(ok.status).toBe(200)
  }, 60_000)

  it('a save that sends a typed line is refused; the issue of a draft holding one is refused', async () => {
    const w = await offWorld()
    const made = await w.call('POST', '/invoices', body('invoice', 'outgoing', [w.article as any], { contactId: String(w.contact._id) }))
    const id = made.json.invoice._id
    const saved = await w.call('PUT', `/invoices/${id}`, { lines: [w.article, line('Delivery', 1, 15)], subtotal: 35, total: 42 })
    expect({ status: saved.status, code: saved.json?.code }).toEqual({ status: 422, code: TYPED_LINE_CODE })
    expect(((await Invoice.findById(id).lean().exec()) as any).lines).toHaveLength(1)
    // A draft saved before the switch went off.
    const old = await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'DRAFT-INV-TYPED-1', lines: [stored('Service', 1, 50)] } as any)
    const sent = await w.call('POST', `/invoices/${old._id}/send`, {})
    expect({ status: sent.status, code: sent.json?.code }).toEqual({ status: 422, code: TYPED_LINE_CODE })
    expect(((await Invoice.findById(old._id).lean().exec()) as any).status).toBe('draft')
  }, 60_000)

  it('an offer with a typed line is not converted; the import\'s issue refuses a hand-made draft and not an imported one', async () => {
    const w = await offWorld()
    const offer = await createTestInvoice(w.org._id, w.contact._id, { type: 'offer', invoiceNumber: 'OFR-2026-00009', status: 'sent', lines: [stored('Service', 1, 50)] } as any)
    const conv = await w.call('POST', `/invoices/${offer._id}/convert`, { target: 'invoice' })
    expect({ status: conv.status, code: conv.json?.code }).toEqual({ status: 422, code: TYPED_LINE_CODE })
    expect(conv.json.message).toContain('OFR-2026-00009: Line 1: no article chosen')

    const made = await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'DRAFT-INV-HAND-2', lines: [stored('Service', 1, 50)] } as any)
    const imported = await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'DRAFT-INV-OCR-2', statusHistory: IMPORTED, lines: [stored('Service', 1, 50)] } as any)
    const res = await w.call('POST', '/doc-import/convert', { target: 'sales_invoice', ids: [String(made._id), String(imported._id)], adjustStock: false })
    expect(res.json.results.map((r: any) => [r.ok, r.code])).toEqual([[false, TYPED_LINE_CODE], [true, undefined]])
  }, 60_000)

  it('a supplier bill keeps its typed lines; the switch on again lets a typed line through', async () => {
    const w = await offWorld()
    const bill = await w.call('POST', '/invoices', body('invoice', 'incoming', [line('Freight', 1, 30)], { contactId: String(w.contact._id), supplierInvoiceNumber: 'SUP-9' }))
    expect(bill.status).toBe(200)
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.invoicing.allowTypedLines': true } }).exec()
    const on = await w.call('POST', '/invoices', body('invoice', 'outgoing', [line('Delivery', 1, 15)], { contactId: String(w.contact._id) }))
    expect(on.status).toBe(200)
  }, 60_000)

  it('a made-up article, another org\'s and a malformed id are no article; a deactivated one is', async () => {
    const w = await offWorld()
    const otherOrg = await createTestOrg()
    const foreign = await createTestProduct(otherOrg._id, { name: 'Theirs', sellingPrice: 5, taxRate: 20 } as any)
    const old = await createTestProduct(w.org._id, { name: 'Old', sellingPrice: 5, taxRate: 20, isActive: false } as any)
    const as = (productId: string) => ({ ...line('Bolt', 1, 5), productId })
    const lines = [w.article, as(String(new mongoose.Types.ObjectId())), as(String(foreign._id)), as('twelve chars'), as(String(old._id))]
    const res = await w.call('POST', '/invoices', body('invoice', 'outgoing', lines as any, { contactId: String(w.contact._id) }))
    expect({ status: res.status, code: res.json?.code }).toEqual({ status: 422, code: TYPED_LINE_CODE })
    expect(res.json.lines).toEqual([2, 3, 4].map(n => ({ line: n, problem: 'no_article' })))
    const ok = await w.call('POST', '/invoices', body('invoice', 'outgoing', [w.article, as(String(old._id))] as any, { contactId: String(w.contact._id) }))
    expect(ok.status).toBe(200)
  }, 60_000)

  it('an article named by the older `product` alone is stored as the line\'s article, on a create and a save', async () => {
    const w = await offWorld()
    // A cash sale without a till: the org prints nothing.
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
    const wh = await createTestWarehouse(w.org._id, { name: 'Shop' } as any)
    await createTestStockLevel(w.org._id, w.product._id, wh._id, { quantity: 20, availableQuantity: 20, avgCost: 4 } as any)
    const { productId, ...bare } = w.article
    const older = { ...bare, description: 'typed', product: productId, warehouseId: String(wh._id) }
    const articles = async (id: string) => ((await Invoice.findById(id).lean().exec()) as any).lines.map((l: any) => String(l.productId))
    for (const [type, extra] of [['invoice', {}], ['cash_sale', { paymentMethod: 'cash' }]] as const) {
      const made = await w.call('POST', '/invoices', body(type, 'outgoing', [older, { ...older, productId: '' }] as any, { contactId: String(w.contact._id), ...extra }))
      expect({ type, status: made.status, code: made.json?.code, message: made.json?.message }).toEqual({ type, status: 200, code: undefined, message: undefined })
      expect({ type, articles: await articles(made.json.invoice._id) }).toEqual({ type, articles: [productId, productId] })
      if (type === 'cash_sale') continue
      const saved = await w.call('PUT', `/invoices/${made.json.invoice._id}`, { lines: [older], subtotal: 20, total: 24 })
      expect({ status: saved.status, code: saved.json?.code }).toEqual({ status: 200, code: undefined })
      expect(await articles(made.json.invoice._id)).toEqual([productId])
    }
  }, 60_000)

  it('a `product` that is no article of the org is none: made up, another org\'s, or no id at all', async () => {
    const w = await offWorld()
    const foreign = await createTestProduct((await createTestOrg())._id, { name: 'Theirs', sellingPrice: 5, taxRate: 20 } as any)
    const as = (product: string) => ({ ...line('typed', 1, 5), product })
    const lines = [w.article, as(String(new mongoose.Types.ObjectId())), as(String(foreign._id)), as('twelve chars')] as any
    for (const type of ['invoice', 'cash_sale']) {
      const res = await w.call('POST', '/invoices', body(type, 'outgoing', lines, { contactId: String(w.contact._id), paymentMethod: 'cash' }))
      expect({ type, status: res.status, code: res.json?.code, lines: res.json?.lines })
        .toEqual({ type, status: 422, code: TYPED_LINE_CODE, lines: [2, 3, 4].map(n => ({ line: n, problem: 'no_article' })) })
    }
    expect(await w.count()).toBe(0)
  }, 60_000)

  it('one answer lists a line without an article and a line at 0', async () => {
    const w = await offWorld()
    const res = await w.call('POST', '/invoices', body('invoice', 'outgoing', [
      { ...w.article, quantity: 0 }, w.article, line('Delivery', 1, 15), line('Gift', 1, 0),
    ] as any, { contactId: String(w.contact._id) }))
    expect({ status: res.status, code: res.json?.code }).toEqual({ status: 422, code: TYPED_LINE_CODE })
    expect(res.json.lines).toEqual([
      { line: 1, problem: 'zero_quantity' }, { line: 3, problem: 'no_article' }, { line: 4, problem: 'no_article' }, { line: 4, problem: 'zero_price' },
    ])
    expect(await w.count()).toBe(0)
  }, 60_000)
})

describe('#1485: a correction carries the lines of the invoice it corrects as they were', () => {
  /** An issued invoice from before the rules: an article line, a typed line and a line at price 0. Typed lines are off. */
  async function issuedWorld(over: Record<string, unknown> = {}) {
    const w = await offWorld()
    const wh = await createTestWarehouse(w.org._id, { name: 'Shop' } as any)
    await createTestStockLevel(w.org._id, w.product._id, wh._id, { quantity: 20, availableQuantity: 20, avgCost: 4 } as any)
    const warehouseId = String(wh._id)
    const lines = [{ ...stored('Bolt', 2, 10, w.product._id), warehouseId }, stored('Delivery', 4, 15), { ...stored('Sample', 1, 0, w.product._id), warehouseId }]
    const issued = await createTestInvoice(w.org._id, w.contact._id, {
      invoiceNumber: `INV-${new Date().getFullYear()}-00042`, status: 'sent', paymentMethod: 'bank_transfer', lines,
      subtotal: 80, taxTotal: 16, total: 96, amountPaid: 0, amountDue: 96, ...over,
    } as any)
    const own = [{ ...w.article, warehouseId }, line('Delivery', 1, 15), { ...line('Sample', 1, 0), productId: String(w.product._id), warehouseId }] as any[]
    const extra = { contactId: String(w.contact._id), relatedInvoiceId: String(issued._id), paymentMethod: 'bank_transfer' }
    return { ...w, issued, own, extra }
  }
  const statusOf = async (id: unknown) => ((await Invoice.findById(id).lean().exec()) as any).status

  it('a credit note with its typed line, reduced, and its line at price 0 saves and issues', async () => {
    const w = await issuedWorld()
    const made = await w.call('POST', '/invoices', body('credit_note', 'outgoing', w.own, w.extra))
    expect({ status: made.status, code: made.json?.code }).toEqual({ status: 200, code: undefined })
    const id = made.json.invoice._id
    const saved = await w.call('PUT', `/invoices/${id}`, { lines: w.own, reason: 'Returned' })
    expect({ status: saved.status, code: saved.json?.code }).toEqual({ status: 200, code: undefined })
    const sent = await w.call('POST', `/invoices/${id}/send`, {})
    expect({ status: sent.status, code: sent.json?.code, message: sent.json?.message }).toEqual({ status: 200, code: undefined, message: undefined })
    expect(await statusOf(id)).not.toBe('draft')
  }, 60_000)

  it('a line the invoice did not have still follows both rules, and only it is named', async () => {
    const w = await issuedWorld()
    const refused = [{ line: 4, problem: 'no_article' }]
    const res = await w.call('POST', '/invoices', body('credit_note', 'outgoing', [...w.own, line('Packing', 1, 3)], w.extra))
    expect({ status: res.status, code: res.json?.code, lines: res.json?.lines }).toEqual({ status: 422, code: TYPED_LINE_CODE, lines: refused })
    const made = await w.call('POST', '/invoices', body('credit_note', 'outgoing', w.own, w.extra))
    const id = made.json.invoice._id
    const saved = await w.call('PUT', `/invoices/${id}`, { lines: [...w.own, line('Packing', 1, 3)] })
    expect({ status: saved.status, lines: saved.json?.lines }).toEqual({ status: 422, lines: refused })
    // A price of 0 the invoice did not have is no line of it as it was.
    const zeroed = await w.call('POST', '/invoices', body('credit_note', 'outgoing', [{ ...w.article, unitPrice: 0 }, w.own[1]], w.extra))
    expect({ status: zeroed.status, code: zeroed.json?.code, lines: zeroed.json?.lines }).toEqual({ status: 422, code: ZERO_LINE_CODE, lines: [{ line: 1, problem: 'zero_price' }] })
  }, 60_000)

  it('a debit note likewise', async () => {
    const w = await issuedWorld()
    const res = await w.call('POST', '/invoices', body('debit_note', 'outgoing', [w.own[1], w.own[2], line('Packing', 1, 3)], w.extra))
    expect({ status: res.status, lines: res.json?.lines }).toEqual({ status: 422, lines: [{ line: 3, problem: 'no_article' }] })
    const made = await w.call('POST', '/invoices', body('debit_note', 'outgoing', [w.own[1], w.own[2]], w.extra))
    expect(made.status).toBe(200)
    const sent = await w.call('POST', `/invoices/${made.json.invoice._id}/send`, {})
    expect({ status: sent.status, code: sent.json?.code, message: sent.json?.message }).toEqual({ status: 200, code: undefined, message: undefined })
  }, 60_000)

  it('a number clash\'s credit note and re-issue are saved and issued; a line added to the re-issue is refused', async () => {
    const w = await issuedWorld()
    const { _id: _drop, ...rest } = (await Invoice.findById(w.issued._id).lean().exec()) as any
    const flagged = {
      ...rest, _id: new mongoose.Types.ObjectId(), issueDate: new Date(), createdAt: new Date(Date.now() + 1000),
      numberClash: { withId: w.issued._id, withNumber: rest.invoiceNumber, source: 'fenced_export', at: new Date() },
    }
    await Invoice.collection.insertOne(flagged)
    const made = await prepareClashCorrection(w.orgId, String(flagged._id), { id: String(w.user._id) })
    const draft: any = await Invoice.findById(made.reissue.id).lean().exec()
    expect(draft.lines.map((l: any) => [l.description, l.unitPrice])).toEqual([['Bolt', 10], ['Delivery', 15], ['Sample', 0]])
    const added = await w.call('PUT', `/invoices/${made.reissue.id}`, { lines: [...w.own, line('Packing', 1, 3)] })
    expect({ status: added.status, lines: added.json?.lines }).toEqual({ status: 422, lines: [{ line: 4, problem: 'no_article' }] })
    const saved = await w.call('PUT', `/invoices/${made.reissue.id}`, { lines: draft.lines.map(({ _id, ...l }: any) => ({ ...l, ...(l.productId ? { productId: String(l.productId) } : {}) })) })
    expect({ status: saved.status, code: saved.json?.code }).toEqual({ status: 200, code: undefined })
    for (const id of [made.creditNote.id, made.reissue.id]) {
      const sent = await w.call('POST', `/invoices/${id}/send`, {})
      expect({ status: sent.status, code: sent.json?.code, message: sent.json?.message }).toEqual({ status: 200, code: undefined, message: undefined })
      expect(await statusOf(id)).not.toBe('draft')
    }
  }, 60_000)

  it('a line at quantity 0 of the invoice is carried onto the note, saved and issued', async () => {
    const w = await issuedWorld({ lines: [stored('Delivery', 4, 15), stored('Not delivered', 0, 3)] })
    const lines = [line('Delivery', 1, 15), line('Not delivered', 0, 3)]
    const made = await w.call('POST', '/invoices', body('credit_note', 'outgoing', lines, w.extra))
    expect({ status: made.status, lines: made.json?.lines }).toEqual({ status: 200, lines: undefined })
    const sent = await w.call('POST', `/invoices/${made.json.invoice._id}/send`, {})
    expect({ status: sent.status, code: sent.json?.code, message: sent.json?.message }).toEqual({ status: 200, code: undefined, message: undefined })
    // The invoice's other line had a quantity: 0 is not as it was.
    const zeroed = await w.call('POST', '/invoices', body('credit_note', 'outgoing', [line('Delivery', 0, 15), lines[1]], w.extra))
    expect({ status: zeroed.status, lines: zeroed.json?.lines }).toEqual({ status: 422, lines: [{ line: 1, problem: 'zero_quantity' }] })
  }, 60_000)

  it('a note of another customer\'s invoice is refused, on a create and a save', async () => {
    const w = await issuedWorld()
    const other = await createTestContact(w.org._id, { companyName: 'Another customer' } as any)
    const theirs = await createTestInvoice(w.org._id, other._id, { invoiceNumber: 'INV-THEIRS', status: 'sent', lines: [stored('Delivery', 1, 15)] } as any)
    for (const type of ['credit_note', 'debit_note']) {
      const res = await w.call('POST', '/invoices', body(type, 'outgoing', [line('Delivery', 1, 15)], { ...w.extra, relatedInvoiceId: String(theirs._id) }))
      expect({ type, status: res.status, message: res.json?.message }).toEqual({ type, status: 422, message: 'Related invoice INV-THEIRS belongs to a different contact' })
    }
    const made = await w.call('POST', '/invoices', body('credit_note', 'outgoing', w.own, w.extra))
    const moved = await w.call('PUT', `/invoices/${made.json.invoice._id}`, { relatedInvoiceId: String(theirs._id), lines: [line('Delivery', 1, 15)] })
    expect({ status: moved.status, message: moved.json?.message }).toEqual({ status: 422, message: 'Related invoice INV-THEIRS belongs to a different contact' })
  }, 60_000)

  it('a related invoice that is no id is answered as one not found, never a 500', async () => {
    const w = await issuedWorld()
    const made = await w.call('POST', '/invoices', body('credit_note', 'outgoing', w.own, w.extra))
    for (const relatedInvoiceId of ['x', 'twelve chars', String(new mongoose.Types.ObjectId())]) {
      const created = await w.call('POST', '/invoices', body('credit_note', 'outgoing', w.own, { ...w.extra, relatedInvoiceId }))
      expect({ relatedInvoiceId, status: created.status, message: created.json?.message }).toEqual({ relatedInvoiceId, status: 422, message: 'Related invoice not found' })
      const saved = await w.call('PUT', `/invoices/${made.json.invoice._id}`, { relatedInvoiceId })
      expect({ relatedInvoiceId, status: saved.status, message: saved.json?.message }).toEqual({ relatedInvoiceId, status: 422, message: 'Related invoice not found' })
    }
  }, 60_000)

  it('a voided or cancelled invoice lends no line, and a save of its note says why', async () => {
    const w = await issuedWorld()
    const made = await w.call('POST', '/invoices', body('credit_note', 'outgoing', w.own, w.extra))
    const id = made.json.invoice._id
    for (const status of ['voided', 'cancelled']) {
      await Invoice.collection.updateOne({ _id: w.issued._id } as any, { $set: { status } })
      const sent = await w.call('POST', `/invoices/${id}/send`, {})
      expect({ status, sent: sent.status, lines: sent.json?.lines }).toEqual({ status, sent: 422, lines: [{ line: 2, problem: 'no_article' }, { line: 3, problem: 'zero_price' }] })
      const saved = await w.call('PUT', `/invoices/${id}`, { lines: w.own })
      expect({ saved: saved.status, message: saved.json?.message }).toEqual({ saved: 422, message: `Related invoice ${w.issued.invoiceNumber} is ${status} — only issued invoices can be corrected` })
      expect(await statusOf(id)).toBe('draft')
    }
  }, 60_000)

  it('a `stockSource` a client sends makes no invoice a number clash\'s re-issue', async () => {
    const w = await issuedWorld()
    const stockSource = { marker: `number_clash:${String(w.issued._id)}`, docNumber: w.issued.invoiceNumber, movementIds: [], detectedBy: 'number_clash' }
    const extra = { contactId: String(w.contact._id), stockSource }
    const refused = [{ line: 2, problem: 'no_article' }, { line: 3, problem: 'zero_price' }]
    const res = await w.call('POST', '/invoices', body('invoice', 'outgoing', w.own, extra))
    expect({ status: res.status, lines: res.json?.lines }).toEqual({ status: 422, lines: refused })
    const made = await w.call('POST', '/invoices', body('invoice', 'outgoing', [w.own[0]], extra))
    expect(made.status).toBe(200)
    const id = made.json.invoice._id
    const saved = await w.call('PUT', `/invoices/${id}`, { lines: w.own, stockSource })
    expect({ status: saved.status, lines: saved.json?.lines }).toEqual({ status: 422, lines: refused })
    // Nor is it kept for a later save or the issue to read.
    expect((await w.call('PUT', `/invoices/${id}`, { notes: 'Thanks', stockSource })).status).toBe(200)
    expect(((await Invoice.findById(id).lean().exec()) as any).stockSource?.marker).toBeUndefined()
  }, 60_000)

  it('another org\'s invoice lends no line', async () => {
    const w = await issuedWorld()
    const other = await createTestOrg()
    const theirs = await createTestInvoice(other._id, w.contact._id, { status: 'sent', lines: [stored('Delivery', 1, 15)] } as any)
    const draft = await createTestInvoice(w.org._id, w.contact._id, { type: 'credit_note', invoiceNumber: 'DRAFT-CN-1', lines: [stored('Delivery', 1, 15)] } as any)
    await Invoice.collection.updateOne({ _id: draft._id } as any, { $set: { relatedInvoiceId: theirs._id } })
    const sent = await w.call('POST', `/invoices/${draft._id}/send`, {})
    expect({ status: sent.status, code: sent.json?.code }).toEqual({ status: 422, code: TYPED_LINE_CODE })
  }, 60_000)
})
