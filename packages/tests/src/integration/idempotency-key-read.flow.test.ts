import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestProduct, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Org, User } from 'db/models'
import { register, tokenize } from 'services/biz/auth.service'

/**
 * FR-20.134 (#1281): an answer says in a header that its route read the request's key. Once a press had no answer, the till
 * ends that sale only on such an answer (`ui-shared/composables/idempotency.ts`): one from before the route says nothing of it.
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let orgId: string
let token: string
let warehouseId: string
let sale: Record<string, unknown>

async function post(path: string, body: unknown, { key, bearer = token }: { key?: string; bearer?: string } = {}) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/trade/pos${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`, ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, read: res.headers.get('idempotency-key-read'), json: await res.json().catch(() => null) as any }
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const r = await register({ orgName: 'Key', orgSlug: 'key-read', email: 'a@key.test', username: 'keyadmin', password: 'secure-pass-123', firstName: 'K', lastName: 'Y' })
  await User.updateOne({ _id: r.user._id }, { $set: { isActive: true, operatorCode: '0001' } })
  await Org.updateOne({ _id: r.org._id }, { $set: { 'settings.cashRegister.requireConnectedDevice': false } }).exec()
  orgId = String(r.org._id)
  token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(r.user._id).exec())!))
  warehouseId = String((await createTestWarehouse(r.org._id))._id)
  const product = await createTestProduct(r.org._id, { sellingPrice: 10, taxRate: 20 } as any)
  sale = {
    type: 'sale', lines: [{ productId: String(product._id), name: 'Article', quantity: 1, unitPrice: 10, taxRate: 20, taxAmount: 2, lineTotal: 12 }],
    subtotal: 10, discountTotal: 0, taxTotal: 2, total: 12, payments: [{ method: 'cash', amount: 12 }], changeDue: 0,
  }
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)

describe('an answer says whether its route read the key', () => {
  let session = ''

  it('a till opened, a sale made, the same sale again: each of them; one with no key: no', async () => {
    const opened = await post('/session', { warehouseId, openingBalance: 0, currency: 'EUR' }, { key: 'open-key-1' })
    expect([opened.status, opened.read]).toEqual([200, '1'])
    session = String(opened.json.session.id ?? opened.json.session._id)
    const sold = await post(`/session/${session}/transaction`, sale, { key: 'sale-key-1' })
    expect([sold.status, sold.read]).toEqual([200, '1'])
    const again = await post(`/session/${session}/transaction`, sale, { key: 'sale-key-1' })
    expect([again.status, again.read, again.json.transaction.transactionNumber]).toEqual([200, '1', sold.json.transaction.transactionNumber])
    expect((await post(`/session/${session}/transaction`, sale)).read).toBeNull()
  })

  it('a refusal by the route itself: yes', async () => {
    const other = await post(`/session/${session}/transaction`, { ...sale, total: 99, payments: [{ method: 'cash', amount: 99 }] }, { key: 'sale-key-2' })
    expect([other.status, other.read]).toEqual([400, '1'])
  })

  it('a refusal before the route, or a fault: no', async () => {
    const signedOut = await post(`/session/${session}/transaction`, sale, { key: 'sale-key-3', bearer: 'x' })
    expect([signedOut.status, signedOut.read]).toEqual([401, null])
    const shapeless = await post(`/session/${session}/transaction`, { type: 'sale' }, { key: 'sale-key-3' })
    expect([shapeless.status, shapeless.read]).toEqual([422, null])
    const broken = await post('/session/no-such-id/transaction', sale, { key: 'sale-key-3' })
    expect([broken.status >= 500 || broken.status === 404, broken.status >= 500 ? broken.read : null]).toEqual([true, null])
  })
})
