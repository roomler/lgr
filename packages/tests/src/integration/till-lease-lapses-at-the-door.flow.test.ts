import { afterAll, beforeAll, expect, it } from 'bun:test'
import { Invoice } from 'db/models'
import { settleKeyedDocument } from 'services/biz/cash-register/register.service'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg } from '../helpers/factories'
beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
it('the lease lapses between the door\'s look and the lease: the door is asked again, never run with its word', async () => {
  const org = await createTestOrg()
  const doc: any = (await Invoice.create({ orgId: org._id, invoiceNumber: '~pending:x', type: 'cash_sale', direction: 'outgoing', status: 'paid', issueDate: new Date(), dueDate: new Date(), currency: 'EUR', lines: [], subtotal: 0, taxTotal: 0, total: 0, createdBy: org._id, billingAddress: { street: 'x', city: 'x', postalCode: '1', country: 'BG' }, clientKey: 'k-12345678', requestHash: 'h', leaseUntil: new Date(Date.now() - 5), register: { fiscal: { state: 'pending', mode: 'fiscal' } } } as any)).toObject()
  const ctx: any = { orgId: 'the door\'s own' }; let asked = 0; let got: any
  await settleKeyedDocument(doc, 'h', async () => ({ orgId: 'late' }) as any, async c => { got = c; return doc }, async () => (asked++ ? ctx : 'wait'))
  expect(got).toBe(ctx)
})
