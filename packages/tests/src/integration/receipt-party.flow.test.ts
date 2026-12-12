import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { draftOf, line, raw, receiptsOf, send } from '../helpers/receipt-world'
import { createTestContact } from '../helpers/factories'
import { AuditLog, Invoice } from 'db/models'
import { mongoose } from 'db/connection'

/**
 * A register receipt names its document's party (owner, 2026-12-08, `document/movement-party.ts#carryPartyToReceipts`).
 *
 * The fiscal receipt of an invoice's payment and the storno of a credit note's refund copy their document's contact
 * when they are made, and the slip names nobody: whom it was for lives only in our record. So when the document moves
 * to another contact, its receipts move with it, each audited, and nothing else of them changes: they stay fiscal
 * documents nobody edits (FR-21.11, D-8). A regal-pz invoice moved to a duplicate of its customer kept a receipt naming
 * the deleted one, and that receipt alone kept the contact from being deleted for good.
 *
 * The receipts here are the real ones: printed through the simulated device by the routes a person uses.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: any
beforeAll(async () => { await setupTestDB(); app = tillApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const stornosOf = (id: string) => Invoice.find({ type: 'payment_storno', 'register.refundOf': id }).sort({ _id: 1 }).lean().exec() as Promise<any[]>
const partyOf = async (id: unknown) => String((await raw(String(id)))?.contactId ?? '')
const someoneElse = (w: TillWorld, name = 'Друг ЕООД') => createTestContact(w.oid, { companyName: name, type: 'customer' } as any)
const moveTo = (w: TillWorld, id: string, contact: any) => w.call('PUT', `/invoices/${id}`, { contactId: String(contact._id) })

/** An audit entry is written after the response: wait for it. */
async function auditRow(filter: Record<string, unknown>): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const row = await AuditLog.findOne(filter).lean().exec()
    if (row) return row
    await Bun.sleep(20)
  }
  return null
}

/** A cash invoice, issued: its payment printed a receipt naming its customer. */
async function paidInvoice(w: TillWorld) {
  const d = await draftOf(w)
  const r = await send(w, d.id)
  expect(r.status).toBe(200)
  expect(r.json.receiptError).toBeUndefined()
  const [receipt] = await receiptsOf(d.id)
  expect(String(receipt.contactId)).toBe(d.contactId)
  return { ...d, receipt }
}

/** A credit note of it, issued in cash: its refund printed a storno naming its customer. */
async function refundedNote(w: TillWorld, inv: { id: string; contactId: string }) {
  const note = await draftOf(w, { type: 'credit_note', method: 'cash', lines: [line(w, 2)], extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
  const r = await send(w, note.id)
  expect(r.status).toBe(200)
  expect(r.json.receiptError).toBeUndefined()
  const [storno] = await stornosOf(note.id)
  expect(String(storno.contactId)).toBe(inv.contactId)
  return { ...note, storno }
}

describe('a register receipt names its document\'s party (owner, 2026-12-08)', () => {
  it('an invoice moved to another customer moves its payment receipt, audited, and nothing else of the receipt', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const to = await someoneElse(w)
    const before = await raw(String(inv.receipt._id))

    expect((await moveTo(w, inv.id, to)).status).toBe(200)

    const after = await raw(String(inv.receipt._id))
    expect(String(after.contactId)).toBe(String(to._id))
    // The party is all that moved: the fiscal document is as it printed.
    const { contactId: _was, updatedAt: _wasAt, ...printed } = before
    const { contactId: _is, updatedAt: _isAt, ...now } = after
    expect(now).toEqual(printed)

    // The move's own entry. The receipt's create entry names a `contactId` too, as it was made (2026-12-09).
    const audit = await auditRow({ orgId: w.org._id, entityId: inv.receipt._id, action: 'update', 'changes.field': 'contactId' })
    expect(audit).toMatchObject({ action: 'update', module: 'invoicing', entityType: 'invoice', entityName: inv.receipt.invoiceNumber })
    expect(String(audit.correlationId)).toBe(inv.id)
    expect(String(audit.userId)).toBe(String(w.user._id))
    expect(audit.changes).toHaveLength(1)
    expect(audit.changes[0]).toMatchObject({ oldValue: inv.contactId, newValue: String(to._id) })
  }, 60_000)

  it('a credit note moved with its invoice moves the storno its refund printed', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const note = await refundedNote(w, inv)
    const to = await someoneElse(w)

    expect((await moveTo(w, inv.id, to)).status).toBe(200)
    // The invoice's receipt is the invoice's: the note's storno waits for the note.
    expect(await partyOf(inv.receipt._id)).toBe(String(to._id))
    expect(await partyOf(note.storno._id)).toBe(inv.contactId)

    expect((await moveTo(w, note.id, to)).status).toBe(200)
    expect(await partyOf(note.storno._id)).toBe(String(to._id))
    const audit = await auditRow({ orgId: w.org._id, entityId: note.storno._id, action: 'update', 'changes.field': 'contactId' })
    expect(String(audit?.correlationId)).toBe(note.id)
    expect(audit.changes[0]).toMatchObject({ oldValue: inv.contactId, newValue: String(to._id) })
  }, 60_000)

  it('the receipts of another document stay as they are', async () => {
    const w = await tillWorld(app)
    const moved = await paidInvoice(w)
    const kept = await paidInvoice(w)
    const to = await someoneElse(w)

    expect((await moveTo(w, moved.id, to)).status).toBe(200)
    expect(await partyOf(moved.receipt._id)).toBe(String(to._id))
    expect(await partyOf(kept.receipt._id)).toBe(kept.contactId)
  }, 60_000)

  it('the next save puts right a receipt an older edit left naming another party, a voided one too', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const stray = await someoneElse(w)
    // What an edit before this release left: the receipt naming the contact the invoice was moved away from, and a
    // receipt that never printed (voided) naming it as well.
    await Invoice.updateOne({ _id: inv.receipt._id }, { $set: { contactId: stray._id } }).exec()
    const voided = (await mongoose.connection.db!.collection('invoices').insertOne({
      orgId: w.oid, invoiceNumber: 'CS-2026-99999', type: 'payment_receipt', direction: 'outgoing', status: 'voided', contactId: stray._id,
      issueDate: new Date(), lines: [], total: 0,
      register: { origin: 'pos', isFiscal: true, paidInvoiceId: inv.receipt.register.paidInvoiceId, paidInvoiceNumber: inv.receipt.register.paidInvoiceNumber },
    })).insertedId

    expect((await w.call('PUT', `/invoices/${inv.id}`, { notes: 'бележка' })).status).toBe(200)
    expect(await partyOf(inv.receipt._id)).toBe(inv.contactId)
    expect(await partyOf(voided)).toBe(inv.contactId)
  }, 60_000)

  it('a receipt whose party changed since the read is left alone', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const to = await someoneElse(w)
    const third = await someoneElse(w, 'Трети ООД')
    // Between the carry's read and its write, someone else gives the receipt another party: the conditional write
    // must not overrule it.
    const real = Invoice.updateOne.bind(Invoice)
    let fired = false
    const spy = spyOn(Invoice, 'updateOne').mockImplementation(((filter: any, ...rest: any[]) => {
      const query: any = (real as any)(filter, ...rest)
      if (fired || !filter || !('register.paidInvoiceId' in filter)) return query
      fired = true
      const exec = query.exec.bind(query)
      query.exec = async () => {
        await real({ _id: inv.receipt._id }, { $set: { contactId: third._id } }).exec()
        return exec()
      }
      return query
    }) as any)
    try {
      expect((await moveTo(w, inv.id, to)).status).toBe(200)
    } finally {
      spy.mockRestore()
    }
    expect(fired).toBe(true)
    expect(await partyOf(inv.receipt._id)).toBe(String(third._id))
    // The invoice's own entry lands; none for a receipt write that did not happen. (`entityId` is Mixed, stored as an
    // ObjectId: a string finds nothing.)
    expect(await auditRow({ orgId: w.org._id, entityType: 'invoice', entityId: new mongoose.Types.ObjectId(inv.id), action: 'update' })).not.toBeNull()
    await Bun.sleep(200)
    // Its create entry, which names the party it was made with, is no write of the move.
    expect(await AuditLog.countDocuments({ orgId: w.org._id, entityId: inv.receipt._id, action: { $ne: 'create' }, 'changes.field': 'contactId' })).toBe(0)
  }, 60_000)
})
