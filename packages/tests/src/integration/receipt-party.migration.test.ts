import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestContact, createTestInvoice } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { receiptPartyFollowsDocument } from 'migrations/migrations/0027-receipt-party-follows-document'
import type { Types } from 'mongoose'

/**
 * 0027 — a register receipt names its document's party (owner, 2026-12-08).
 *
 * An invoice moved to another contact left its payment receipt naming the old one (a regal-pz receipt named a deleted
 * contact), and a credit note its refund's storno. What matters is what it must NOT touch: a receipt of a document that
 * names no party, a receipt whose link points into another org, a link the receipt's type does not use (a storno is
 * found by `refundOf`, a payment receipt by `paidInvoiceId`), a cash sale, an org outside the node's `orgFilter`. And a
 * second run is a no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const run = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) =>
  receiptPartyFollowsDocument.up({ db: db(), log, orgFilter })
const partyOf = async (id: unknown) => {
  const r: any = await db().collection('invoices').findOne({ _id: id as any })
  return r?.contactId ? String(r.contactId) : null
}

async function seed() {
  const org = await createTestOrg()
  const other = await createTestOrg()
  const orgId = org._id as Types.ObjectId
  const old = await createTestContact(orgId, { companyName: 'ПРИМЕР ООД', type: 'customer' } as any)
  const party = await createTestContact(orgId, { companyName: 'ПРИМЕР - ООД', type: 'customer' } as any)
  const invoice = await createTestInvoice(orgId, party._id as Types.ObjectId, { status: 'paid' } as any)
  const note = await createTestInvoice(orgId, party._id as Types.ObjectId, { type: 'credit_note', status: 'paid' } as any)
  // A document that names nobody.
  const anonymous = await createTestInvoice(orgId, party._id as Types.ObjectId, { status: 'paid' } as any)
  await db().collection('invoices').updateOne({ _id: anonymous._id as any }, { $unset: { contactId: 1 } })

  let n = 0
  const receipt = async (type: string, register: Record<string, unknown>, over: Record<string, any> = {}) => (await db().collection('invoices').insertOne({
    orgId, invoiceNumber: `CS-2026-${String(++n).padStart(5, '0')}`, type, direction: 'outgoing', status: 'paid',
    issueDate: new Date('2026-12-01'), lines: [], total: 0, register: { origin: 'pos', isFiscal: true, ...register }, ...over,
  })).insertedId

  const paid = await receipt('payment_receipt', { paidInvoiceId: invoice._id }, { contactId: old._id })
  const voided = await receipt('payment_receipt', { paidInvoiceId: invoice._id }, { contactId: old._id, status: 'voided' })
  const nobodys = await receipt('payment_receipt', { paidInvoiceId: invoice._id })
  const refunded = await receipt('payment_storno', { refundOf: note._id }, { contactId: old._id })
  const already = await receipt('payment_receipt', { paidInvoiceId: invoice._id }, { contactId: party._id })
  const ofAnonymous = await receipt('payment_receipt', { paidInvoiceId: anonymous._id }, { contactId: old._id })
  // A link its type does not use, and a cash sale: no route makes either, and neither is a receipt of the document.
  const wrongLink = await receipt('payment_storno', { paidInvoiceId: invoice._id }, { contactId: old._id })
  const cashSale = await receipt('cash_sale', { paidInvoiceId: invoice._id }, { contactId: old._id })
  const foreign = await receipt('payment_receipt', { paidInvoiceId: invoice._id }, { orgId: other._id, contactId: old._id })
  return { org, other, old, party, invoice, note, paid, voided, nobodys, refunded, already, ofAnonymous, wrongLink, cashSale, foreign }
}

describe('0027-receipt-party-follows-document', () => {
  it('gives each receipt its document\'s party, and nothing else', async () => {
    const s = await seed()
    const logged: string[] = []
    await run({}, m => logged.push(m))

    const party = String(s.party._id)
    for (const id of [s.paid, s.voided, s.nobodys, s.refunded, s.already]) expect(await partyOf(id)).toBe(party)
    // No party on the document, a link its type does not use, a cash sale, a receipt of another org: as they were.
    for (const id of [s.ofAnonymous, s.wrongLink, s.cashSale, s.foreign]) expect(await partyOf(id)).toBe(String(s.old._id))

    expect(logged[0]).toBe(`${s.org.slug}: 4 receipt(s) take their document's party (3 named another, 1 nobody)`)
    expect(logged).toContain(`  CS-2026-00001 of ${s.invoice.invoiceNumber}: „ПРИМЕР ООД" → „ПРИМЕР - ООД"`)
    expect(logged).toContain(`  CS-2026-00003 of ${s.invoice.invoiceNumber}: nobody → „ПРИМЕР - ООД"`)
    expect(logged).toContain(`  CS-2026-00004 of ${s.note.invoiceNumber}: „ПРИМЕР ООД" → „ПРИМЕР - ООД"`)
    expect(logged.at(-1)).toBe('receipts that took their document\'s party: 4 of 4')

    // A second run finds nothing.
    const again: string[] = []
    await run({}, m => again.push(m))
    expect(again).toEqual(['receipts that took their document\'s party: 0 of 0'])
  }, 60_000)

  it('the dry run says what it would change, and changes nothing', async () => {
    const s = await seed()
    const lines = await receiptPartyFollowsDocument.preview!({ db: db(), log: () => {}, orgFilter: {} })
    expect(lines[0]).toBe(`${s.org.slug}: 4 receipt(s) take their document's party (3 named another, 1 nobody)`)
    expect(lines).toHaveLength(5)
    expect(await partyOf(s.paid)).toBe(String(s.old._id))
    expect(await partyOf(s.nobodys)).toBeNull()
  }, 60_000)

  it('touches only the orgs of this node', async () => {
    const s = await seed()
    await run({ orgId: s.other._id })
    expect(await partyOf(s.paid)).toBe(String(s.old._id))
    expect(await partyOf(s.foreign)).toBe(String(s.old._id))
    await run({ orgId: s.org._id })
    expect(await partyOf(s.paid)).toBe(String(s.party._id))
  }, 60_000)

  it('a receipt whose party changed since the plan read it is left alone', async () => {
    const s = await seed()
    const third = await createTestContact(s.org._id as Types.ObjectId, { companyName: 'Трети ООД', type: 'customer' } as any)
    // Between the read and the write, someone else moves the receipt: the conditional write must not overrule it.
    const spy = (db() as any).collection
    let fired = false
    ;(db() as any).collection = (name: string, ...rest: any[]) => {
      const c = spy.call(db(), name, ...rest)
      if (name !== 'invoices' || fired) return c
      const bulk = c.bulkWrite.bind(c)
      c.bulkWrite = async (ops: any[], o: any) => {
        fired = true
        await spy.call(db(), 'invoices').updateOne({ _id: s.paid }, { $set: { contactId: third._id } })
        return bulk(ops, o)
      }
      return c
    }
    try {
      await receiptPartyFollowsDocument.up({ db: db(), log: () => {}, orgFilter: {} })
    } finally {
      ;(db() as any).collection = spy
    }
    expect(fired).toBe(true)
    expect(await partyOf(s.paid)).toBe(String(third._id))
    expect(await partyOf(s.refunded)).toBe(String(s.party._id))
  }, 60_000)
})
