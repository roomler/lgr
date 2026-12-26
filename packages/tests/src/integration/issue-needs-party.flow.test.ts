import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { mongoose } from 'db/connection'
import { Invoice } from 'db/models'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestInvoice } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'

/**
 * #1263 (owner, 2026-12-15): "it should not be possible to "Save and Issue" or "Issue and Print" document without
 * client/supplier (inv, bill, credit/debit note, prf, ofr)".
 *
 * A draft is saved without its party; it is not issued (`POST /invoices/:id/send`) or received (`POST
 * /invoices/:id/receive`) without one, whatever asks: the form, a list row's issue icon, the API. The refusal is
 * `422 { code: 'contact_required', party }`, before anything is moved, so the draft stays the draft it was: its
 * status, its draft number, no claim on it. (Only the overlap questions come first, and they issue nothing: their
 * own tests, in `receipt-bill.flow` and `dispatch-invoice.flow`.)
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const { Types } = mongoose
type ObjectId = InstanceType<typeof Types.ObjectId>

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(invoiceController)
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  await clearCollections()
}, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const contact = await createTestContact(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoices${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  /** A draft of `type` and `direction` with no stock on its line: without a party, or with the org's contact. */
  async function draft(type: string, direction: string, withParty: boolean) {
    const d: any = await createTestInvoice(org._id, contact._id as ObjectId, {
      type, direction, status: 'draft', invoiceNumber: `DRF-${type}-${direction}-${withParty ? 'p' : 'n'}`,
      paymentMethod: 'bank_transfer', ...(withParty ? {} : { contactId: undefined }),
    } as any)
    return String(d._id)
  }
  return { orgId, call, draft }
}

/** Every document `/send` issues, with the party it is made out to: the six kinds, a note in both directions. */
const SENT: Array<[string, string, 'customer' | 'supplier']> = [
  ['invoice', 'outgoing', 'customer'],
  ['credit_note', 'outgoing', 'customer'],
  ['debit_note', 'outgoing', 'customer'],
  ['proforma', 'outgoing', 'customer'],
  ['offer', 'outgoing', 'customer'],
  ['invoice', 'incoming', 'supplier'],
  ['credit_note', 'incoming', 'supplier'],
  ['debit_note', 'incoming', 'supplier'],
]

/** What `/receive` takes: the incoming documents. */
const RECEIVED: Array<[string, string]> = [
  ['invoice', 'incoming'],
  ['credit_note', 'incoming'],
  ['debit_note', 'incoming'],
]

describe('a document is issued only with its customer or supplier (#1263)', () => {
  it('a draft is saved without one: the save stays possible', async () => {
    const { call } = await world()
    const lines = [{ description: 'Услуга', quantity: 1, unit: 'pcs', unitPrice: 100, discount: 0, taxRate: 20, taxAmount: 20, lineTotal: 120 }]
    const res = await call('POST', '', {
      type: 'invoice', direction: 'outgoing', issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
      lines, subtotal: 100, discountTotal: 0, taxTotal: 20, total: 120, paymentMethod: 'bank_transfer',
    })
    expect(res.status).toBe(200)
    const saved: any = await Invoice.findById(res.json.invoice.id ?? res.json.invoice._id).lean().exec()
    expect({ status: saved?.status, contactId: saved?.contactId ?? null }).toEqual({ status: 'draft', contactId: null })
  })

  for (const [type, direction, party] of SENT) {
    it(`/send refuses a ${direction} ${type} without its ${party}, and leaves the draft as it was`, async () => {
      const { call, draft } = await world()
      const id = await draft(type, direction, false)
      const before: any = await Invoice.findById(id).lean().exec()
      const res = await call('POST', `/${id}/send`, {})
      expect({ status: res.status, code: res.json?.code, party: res.json?.party }).toEqual({ status: 422, code: 'contact_required', party })
      const after: any = await Invoice.findById(id).lean().exec()
      expect({ status: after.status, number: after.invoiceNumber, claim: after.issue ?? null })
        .toEqual({ status: 'draft', number: before.invoiceNumber, claim: null })
    })
  }

  for (const [type, direction] of RECEIVED) {
    it(`/receive refuses an incoming ${type} without its supplier, and leaves the draft as it was`, async () => {
      const { call, draft } = await world()
      const id = await draft(type, direction, false)
      const res = await call('POST', `/${id}/receive`, {})
      expect({ status: res.status, code: res.json?.code, party: res.json?.party }).toEqual({ status: 422, code: 'contact_required', party: 'supplier' })
      const after: any = await Invoice.findById(id).lean().exec()
      expect({ status: after.status, claim: after.issue ?? null }).toEqual({ status: 'draft', claim: null })
    })
  }

  // A positive control: the check refuses the missing party and nothing else.
  it('the same documents with their party are issued and received', async () => {
    const { call, draft } = await world()
    for (const [type, direction] of [['invoice', 'outgoing'], ['proforma', 'outgoing'], ['offer', 'outgoing']]) {
      const res = await call('POST', `/${await draft(type, direction, true)}/send`, {})
      expect({ type, status: res.status }).toEqual({ type, status: 200 })
    }
    const bill = await call('POST', `/${await draft('invoice', 'incoming', true)}/receive`, {})
    expect({ type: 'bill', status: bill.status, invoice: bill.json?.invoice?.status }).toEqual({ type: 'bill', status: 200, invoice: 'received' })
  })
})
