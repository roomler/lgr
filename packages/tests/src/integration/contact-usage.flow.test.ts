import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser, createTestContact, createTestInvoice } from '../helpers/factories'
import { contactController } from 'api/src/invoicing/controllers/contact.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { AuditLog, Contact } from 'db/models'
import { mongoose } from 'db/connection'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import type { CapabilityId, Grant } from 'config/access'
import { contactUsage } from 'services/biz/contact-usage.service'

/**
 * Owner, 2026-12-08: deleting a contact first asks what names it, kind by kind. A contact nothing names may be
 * deleted for good; one that anything names is deactivated, as before.
 *
 * What matters: every kind of record that names a contact is counted (documents by type and direction, movements,
 * orders, payments, prices…), a delete for good is refused by the server whatever the dialog showed, and a caller
 * is not told of a partition it may not see (FR-27.6), though those records still keep the contact.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(contactController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const db = () => mongoose.connection.db!

/** An audit entry is written after the response: wait for it. */
async function auditRow(filter: Record<string, unknown>): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const row = await AuditLog.findOne(filter).lean().exec()
    if (row) return row
    await Bun.sleep(20)
  }
  return null
}

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
  const used = await createTestContact(org._id, { companyName: 'САМСАРА ООД', type: 'both' } as any)
  const unused = await createTestContact(org._id, { companyName: 'Грешка ЕООД', type: 'customer' } as any)

  async function call(method: string, path: string) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}/invoicing/contact${path}`, {
      method, headers: { authorization: `Bearer ${token}` },
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  // Something of every kind names `used`. Written raw where only the reference matters.
  const doc = (over: Record<string, any>) => createTestInvoice(org._id as any, used._id as any, { status: 'sent', ...over } as any)
  await doc({})
  await doc({})
  await doc({ type: 'credit_note' })
  await doc({ direction: 'incoming' })
  await doc({ type: 'proforma' })
  const raw = (collection: string, row: Record<string, any>) => db().collection(collection).insertOne({ orgId: org._id, ...row })
  await raw('stockmovements', { movementNumber: 'SM-2026-00001', type: 'dispatch', status: 'completed', contactId: used._id })
  await raw('reservations', { reservationNumber: 'RES-2026-00001', contactId: used._id })
  await raw('orders', { orderNumber: 'ORDO-2026-00001', supplierGroups: [{ supplierId: used._id, lines: [] }] })
  await raw('paymentorders', { orderNumber: 'PO-2026-00001', contactId: used._id })
  await raw('products', { name: 'Болт', priceTiers: [{ name: 'Цена 1', contactIds: [used._id] }] })
  await raw('journalentries', { entryNumber: 'JE-2026-00001', lines: [{ accountId: new mongoose.Types.ObjectId(), contactId: used._id }] })

  return { org, orgId, user, used, unused, call }
}

describe('what names a contact (owner, 2026-12-08)', () => {
  it('counts every kind of record that names it, documents by type and direction', async () => {
    const w = await world()
    const res = await w.call('GET', `/${w.used._id}/usage`)
    expect(res.status).toBe(200)
    expect(res.json.usage.rows).toEqual([
      { kind: 'sales_invoice', count: 2 },
      { kind: 'sales_credit_note', count: 1 },
      { kind: 'proforma', count: 1 },
      { kind: 'bill', count: 1 },
      { kind: 'stock_movement', count: 1 },
      { kind: 'external_order', count: 1 },
      { kind: 'reservation', count: 1 },
      { kind: 'payment_order', count: 1 },
      { kind: 'journal_entry', count: 1 },
      { kind: 'product_price', count: 1 },
    ])
    expect([res.json.usage.total, res.json.usage.deletable]).toEqual([11, false])

    const none = await w.call('GET', `/${w.unused._id}/usage`)
    expect(none.json.usage).toEqual({ rows: [], total: 0, deletable: true })
  }, 60_000)

  it('another org\'s records are not this contact\'s concern, and no contact answers 404', async () => {
    const w = await world()
    const elsewhere = await createTestOrg()
    await db().collection('stockmovements').insertOne({ orgId: elsewhere._id, movementNumber: 'SM-2026-00001', contactId: w.unused._id })
    expect((await w.call('GET', `/${w.unused._id}/usage`)).json.usage.deletable).toBe(true)
    expect((await w.call('GET', `/${new mongoose.Types.ObjectId()}/usage`)).status).toBe(404)
    expect((await w.call('GET', '/not-an-id/usage')).status).toBe(404)
  }, 60_000)

  it('a partition the caller does not see is counted, not named (FR-27.6)', async () => {
    const w = await world()
    const caller = (...caps: string[]) => ({ id: String(w.user._id), orgId: w.orgId, access: { caps: new Set(caps as CapabilityId[]) } as Grant })
    const blind = await contactUsage(w.orgId, String(w.used._id), caller('contacts.delete'))
    expect(blind.rows.map(r => r.kind)).not.toContain('bill')
    expect(blind.rows.map(r => r.kind)).not.toContain('reservation')
    expect(blind.rows.at(-1)).toEqual({ kind: 'hidden', count: 3 })
    expect([blind.total, blind.deletable]).toEqual([11, false])

    const sighted = await contactUsage(w.orgId, String(w.used._id), caller('contacts.delete', 'bills.view', 'orders.view'))
    expect(sighted.rows.map(r => r.kind)).toEqual(expect.arrayContaining(['bill', 'external_order', 'reservation']))
    expect(sighted.rows.map(r => r.kind)).not.toContain('hidden')
  }, 60_000)
})

describe('deleting a contact (owner, 2026-12-08)', () => {
  it('for good, when nothing names it', async () => {
    const w = await world()
    const res = await w.call('DELETE', `/${w.unused._id}?permanent=true`)
    expect([res.status, res.json.deleted]).toEqual([200, true])
    expect(await Contact.countDocuments({ _id: w.unused._id })).toBe(0)
    const audit = await auditRow({ orgId: w.org._id, action: 'delete', entityType: 'contact' })
    expect(String(audit?.entityId)).toBe(String(w.unused._id))
  }, 60_000)

  it('never for good while anything names it: refused, and the contact kept as it was', async () => {
    const w = await world()
    const res = await w.call('DELETE', `/${w.used._id}?permanent=true`)
    expect([res.status, res.json.code, res.json.usage.total]).toEqual([409, 'contact_in_use', 11])
    const kept: any = await Contact.findById(w.used._id).lean().exec()
    expect(kept?.isActive).not.toBe(false)
  }, 60_000)

  it('without the flag it deactivates, as it always did', async () => {
    const w = await world()
    const res = await w.call('DELETE', `/${w.used._id}`)
    expect([res.status, res.json.message]).toEqual([200, 'Contact deactivated'])
    const kept: any = await Contact.findById(w.used._id).lean().exec()
    expect([kept?.isActive, !!kept?.deactivatedAt]).toEqual([false, true])
  }, 60_000)
})
