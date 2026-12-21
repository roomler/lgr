import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { ZERO_LINE_CODE } from 'config/zero-lines'
import { Delivery, Identity, Invoice } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { sessionFor } from 'services/biz/auth.service'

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
  return { org, orgId, contact, call, count }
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
