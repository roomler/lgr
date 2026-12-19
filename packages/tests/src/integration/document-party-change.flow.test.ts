import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { draftOf, line, raw, receiptsOf, send } from '../helpers/receipt-world'
import { createTestContact, createTestStockMovement } from '../helpers/factories'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { changeDocumentParty } from 'services/biz/document/party-change'
import { prepareClashCorrection } from 'services/biz/number-clash.service'
import { AuditLog, Contact, DocFile, Invoice, StockMovement } from 'db/models'

/**
 * #1391 (owner, 2026-12-19): a document's contact changes in every status, a printed receipt or storno too, and what
 * the document made follows it, every status, never what it was made from. The slip names no contact, so nothing
 * printed, no total and no SUPTO figure moves: only whom our records say it was for.
 *
 * The receipts here are the real ones: printed through the simulated device by the routes a person uses.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: any
beforeAll(async () => { await setupTestDB(); app = tillApp().use(movementController) }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const partyOf = async (id: unknown) => String((await raw(String(id)))?.contactId ?? '')
const someoneElse = (w: TillWorld, name = 'Друг ЕООД') =>
  createTestContact(w.oid, { companyName: name, type: 'customer', addresses: [{ type: 'billing', isDefault: true, street: 'ул. Нова 1', city: 'Пловдив', postalCode: '4000', country: 'BG' }] } as any)
const moveTo = (w: TillWorld, id: string, contact: any, extra: Record<string, unknown> = {}) =>
  w.call('PUT', `/invoices/${id}`, { contactId: String(contact._id), ...extra })
const movementsOf = (id: string) => StockMovement.find({ invoiceId: id }).lean().exec() as Promise<any[]>
const stornosOf = (id: string) => Invoice.find({ type: 'payment_storno', 'register.refundOf': id }).lean().exec() as Promise<any[]>

/** An audit entry is written after the response: wait for it. */
async function auditRow(filter: Record<string, unknown>): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const row = await AuditLog.findOne(filter).lean().exec()
    if (row) return row
    await Bun.sleep(20)
  }
  return null
}

/** A cash invoice, issued: its payment printed a receipt naming its customer, and it dispatched the goods. */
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
  const note = await draftOf(w, { type: 'credit_note', method: 'cash', lines: [line(w, 1)], extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
  const r = await send(w, note.id)
  expect(r.status).toBe(200)
  expect(r.json.receiptError).toBeUndefined()
  const [storno] = await stornosOf(note.id)
  expect(String(storno.contactId)).toBe(inv.contactId)
  return { ...note, storno }
}

describe('a document\'s contact changes after its receipt printed, and what it made follows (#1391)', () => {
  it('an issued cash invoice moves to another customer: total kept, its receipt, dispatch, credit note and that note\'s storno follow', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const note = await refundedNote(w, inv)
    const to = await someoneElse(w)
    const before = await raw(inv.id)
    expect((await movementsOf(inv.id)).length).toBeGreaterThan(0)

    const r = await moveTo(w, inv.id, to)
    expect(r.status).toBe(200)

    const after = await raw(inv.id)
    expect(String(after.contactId)).toBe(String(to._id))
    expect(after.total).toBe(before.total)
    expect(after.amountPaid).toBe(before.amountPaid)
    expect(after.lines.map((l: any) => l.lineTotal)).toEqual(before.lines.map((l: any) => l.lineTotal))
    expect(await partyOf(inv.receipt._id)).toBe(String(to._id))
    for (const m of await movementsOf(inv.id)) expect(String(m.contactId)).toBe(String(to._id))
    // Made from it: the note follows, with its storno and its return.
    const noteNow = await raw(note.id)
    expect(String(noteNow.contactId)).toBe(String(to._id))
    expect(noteNow.billingAddress).toMatchObject({ street: after.billingAddress.street, city: after.billingAddress.city })
    expect(noteNow.total).toBe(note.total)
    expect(await partyOf(note.storno._id)).toBe(String(to._id))
    const returned = await movementsOf(note.id)
    expect(returned.length).toBeGreaterThan(0)
    for (const m of returned) expect(String(m.contactId)).toBe(String(to._id))

    // The note's own entry, correlated by the invoice that started it.
    const audit = await auditRow({ orgId: w.org._id, entityId: new Invoice.base.Types.ObjectId(note.id), action: 'update', 'changes.field': 'contactId' })
    expect(String(audit?.correlationId)).toBe(inv.id)
    expect(audit.changes.find((c: any) => c.field === 'contactId')).toMatchObject({ oldValue: inv.contactId, newValue: String(to._id) })
    const stornoAudit = await auditRow({ orgId: w.org._id, entityId: note.storno._id, action: 'update', 'changes.field': 'contactId' })
    expect(String(stornoAudit?.correlationId)).toBe(note.id)
  }, 60_000)

  it('the form\'s full save of an issued, receipted invoice with its lines unchanged and a new contact passes the freeze', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const to = await someoneElse(w)
    const stored = await raw(inv.id)
    // What the form sends back: every field it holds, the lines as they were, the new party and its address.
    const body = {
      contactId: String(to._id), issueDate: stored.issueDate.toISOString().slice(0, 10), dueDate: stored.dueDate?.toISOString().slice(0, 10),
      currency: stored.currency, paymentMethod: stored.paymentMethod, notes: stored.notes,
      subtotal: stored.subtotal, discountTotal: stored.discountTotal ?? 0, taxTotal: stored.taxTotal, total: stored.total,
      billingAddress: { street: 'ул. Нова 1', city: 'Пловдив', postalCode: '4000', country: 'BG' },
      lines: stored.lines.map((l: any) => ({
        productId: String(l.productId), description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice,
        discount: l.discount ?? 0, taxRate: l.taxRate, taxAmount: l.taxAmount, lineTotal: l.lineTotal, warehouseId: String(l.warehouseId),
      })),
    }
    const r = await w.call('PUT', `/invoices/${inv.id}`, body)
    expect([r.status, r.json?.code]).toEqual([200, undefined])
    const after = await raw(inv.id)
    expect(String(after.contactId)).toBe(String(to._id))
    expect(after.total).toBe(stored.total)
    expect(await partyOf(inv.receipt._id)).toBe(String(to._id))
  }, 60_000)

  it('a credit note alone still may not leave its invoice\'s contact', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const note = await refundedNote(w, inv)
    const to = await someoneElse(w)

    const r = await moveTo(w, note.id, to)
    expect(r.status).toBe(422)
    expect(await partyOf(note.id)).toBe(inv.contactId)
    expect(await partyOf(note.storno._id)).toBe(inv.contactId)
  }, 60_000)

  it('offer → proforma → invoice: the offer carries down the chain; a change below leaves the source as it was', async () => {
    const w = await tillWorld(app)
    const offer = await draftOf(w, { type: 'offer' })
    const proforma = await w.call('POST', `/invoices/${offer.id}/convert`, { target: 'proforma' })
    expect(proforma.status).toBe(200)
    const proformaId = String(proforma.json.invoice?.id ?? proforma.json.invoice?._id)
    const invoice = await w.call('POST', `/invoices/${proformaId}/convert`, {})
    expect(invoice.status).toBe(200)
    const invoiceId = String(invoice.json.invoice?.id ?? invoice.json.invoice?._id)
    const issued = await send(w, invoiceId)
    expect(issued.status).toBe(200)

    const to = await someoneElse(w)
    expect((await moveTo(w, offer.id, to)).status).toBe(200)
    expect(await partyOf(offer.id)).toBe(String(to._id))
    expect(await partyOf(proformaId)).toBe(String(to._id))
    expect(await partyOf(invoiceId)).toBe(String(to._id))

    // Never upward: the proforma moved alone leaves its offer.
    const third = await someoneElse(w, 'Трети ООД')
    expect((await moveTo(w, proformaId, third)).status).toBe(200)
    expect(await partyOf(proformaId)).toBe(String(third._id))
    expect(await partyOf(invoiceId)).toBe(String(third._id))
    expect(await partyOf(offer.id)).toBe(String(to._id))
  }, 60_000)

  it('a document made from a quote and re-pointed to a third party keeps its party when the quote moves (coordinator ruling, #1397)', async () => {
    const w = await tillWorld(app)
    const offer = await draftOf(w, { type: 'offer' })
    const made = await w.call('POST', `/invoices/${offer.id}/convert`, {})
    expect(made.status).toBe(200)
    const invoiceId = String(made.json.invoice?.id ?? made.json.invoice?._id)
    expect(await partyOf(invoiceId)).toBe(await partyOf(offer.id))
    // The invoice was made out to another business since: it no longer names the offer's party.
    const third = await someoneElse(w, 'Трети ООД')
    expect((await moveTo(w, invoiceId, third)).status).toBe(200)

    const to = await someoneElse(w)
    expect((await moveTo(w, offer.id, to)).status).toBe(200)
    expect(await partyOf(offer.id)).toBe(String(to._id))
    expect(await partyOf(invoiceId)).toBe(String(third._id))
  }, 60_000)

  it('a till sale takes a contact alone, which its movement, its storno and its invoice follow; anything more stays refused', async () => {
    const w = await tillWorld(app)
    const sold = await w.sell(2)
    expect(sold.status).toBe(200)
    const saleId = String(sold.json.transaction.id)
    const buyer = await someoneElse(w, 'Купувач ООД')
    const invoiced = await w.call('POST', `/invoices/${saleId}/to-invoice`, { contactId: String(buyer._id), issue: false })
    expect(invoiced.status).toBe(200)
    const invoiceId = String(invoiced.json.invoice.id ?? invoiced.json.invoice._id)
    const before = await raw(saleId)
    expect((await movementsOf(saleId)).length).toBeGreaterThan(0)

    const to = await someoneElse(w)
    const more = await moveTo(w, saleId, to, { lines: before.lines })
    expect([more.status, more.json?.code]).toEqual([409, 'register_document_immutable'])
    expect(await partyOf(saleId)).toBe(String(before.contactId ?? ''))

    const r = await moveTo(w, saleId, to)
    expect(r.status).toBe(200)
    const after = await raw(saleId)
    expect(String(after.contactId)).toBe(String(to._id))
    // Nothing printed moved.
    const { contactId: _a, billingAddress: _b, updatedAt: _c, ...printed } = before
    const { contactId: _d, billingAddress: _e, updatedAt: _f, ...now } = after
    expect(now).toEqual(printed)
    for (const m of await movementsOf(saleId)) expect(String(m.contactId)).toBe(String(to._id))
    // The sale named no customer: its invoice, made out to a buyer, keeps that buyer (owner's ruling); only whom it
    // records as the sale's customer moves.
    const inv = await raw(invoiceId)
    expect(String(inv.contactId)).toBe(String(buyer._id))
    expect(String(inv.cashSaleRef.contactId)).toBe(String(to._id))
  }, 60_000)

  it('a cash sale\'s invoice follows only if it named the sale\'s old customer; one made out to another buyer keeps its buyer', async () => {
    const w = await tillWorld(app)
    const sold = await w.sell(2)
    const saleId = String(sold.json.transaction.id)
    const lineId = String((await raw(saleId)).lines[0]._id)
    // Invoiced in two parts while it named nobody (a sale to a named customer is invoiced whole, once).
    const invoiceFor = async (c: any) => {
      const r = await w.call('POST', `/invoices/${saleId}/to-invoice`, { contactId: String(c._id), issue: false, lines: [{ lineId, quantity: 1 }] })
      expect(r.status).toBe(200)
      return String(r.json.invoice.id ?? r.json.invoice._id)
    }
    const old = await someoneElse(w, 'Стар клиент ООД')
    const ofOld = await invoiceFor(old)
    const other = await someoneElse(w, 'Друг купувач ООД')
    const ofOther = await invoiceFor(other)
    // A sale with no customer takes one: neither invoice named its old customer (none), so both keep their buyers.
    expect((await moveTo(w, saleId, old)).status).toBe(200)
    expect([await partyOf(ofOld), await partyOf(ofOther)]).toEqual([String(old._id), String(other._id)])
    expect(String((await raw(ofOther)).cashSaleRef.contactId)).toBe(String(old._id))

    const to = await someoneElse(w, 'Нов клиент ООД')
    expect((await moveTo(w, saleId, to)).status).toBe(200)
    const a = await raw(ofOld)
    expect([String(a.contactId), String(a.cashSaleRef.contactId)]).toEqual([String(to._id), String(to._id)])
    const b = await raw(ofOther)
    expect([String(b.contactId), String(b.cashSaleRef.contactId)]).toEqual([String(other._id), String(to._id)])
  }, 60_000)

  it('a document another write moved meanwhile keeps its party, and what it holds and made are not carried', async () => {
    const w = await tillWorld(app)
    const inv = await paidInvoice(w)
    const one = await refundedNote(w, inv)
    const two = await refundedNote(w, inv)
    const to = await someoneElse(w)
    const third = await someoneElse(w, 'Трети ООД')
    const notes = [one.id, two.id]
    let moved = ''
    // Once the first note is written, a concurrent write moves the other one to a third party.
    const audit = async (entry: any) => {
      if (moved || !notes.includes(String(entry.entityId)) || entry.entityType !== 'invoice') return
      moved = notes.find(n => n !== String(entry.entityId))!
      await Invoice.updateOne({ _id: moved }, { $set: { contactId: third._id } }).exec()
    }
    const out: any = await changeDocumentParty(w.orgId, inv.id, String(to._id), String(w.user._id), { audit })
    expect(out.statusCode).toBeUndefined()
    expect(moved).not.toBe('')
    const lost = moved === one.id ? one : two
    expect(await partyOf(lost.id)).toBe(String(third._id))
    // Its storno and its return were never carried to the root's new party.
    expect(await partyOf(lost.storno._id)).toBe(inv.contactId)
    for (const m of await movementsOf(lost.id)) expect(String(m.contactId)).toBe(inv.contactId)
    expect(out.documents.map((d: any) => d.id)).not.toContain(lost.id)
  }, 60_000)

  it('after its caller saved the root, a change finds the root moved on by another write and leaves it', async () => {
    const w = await tillWorld(app)
    const offer = await draftOf(w, { type: 'offer' })
    const converted = await w.call('POST', `/invoices/${offer.id}/convert`, { target: 'proforma' })
    const proformaId = String(converted.json.invoice?.id ?? converted.json.invoice?._id)
    const meant = await someoneElse(w, 'Б ООД')
    const later = await someoneElse(w, 'В ООД')
    // The caller saved B; a concurrent PUT moved the offer to C before the walk ran.
    await Invoice.updateOne({ _id: offer.id }, { $set: { contactId: later._id } }).exec()
    const out: any = await changeDocumentParty(w.orgId, offer.id, String(meant._id), String(w.user._id), { rootSaved: true, previousContactId: offer.contactId })
    expect(out.statusCode).toBe(409)
    expect(await partyOf(offer.id)).toBe(String(later._id))
    expect(await partyOf(proformaId)).toBe(offer.contactId)
  }, 60_000)

  it('a till sale\'s billing address: a new one with the same contact is written on the sale alone; an empty one is none', async () => {
    const w = await tillWorld(app)
    const sold = await w.sell(2)
    const saleId = String(sold.json.transaction.id)
    const to = await someoneElse(w)
    // `{}` is no address: the contact's is taken.
    expect((await moveTo(w, saleId, to, { billingAddress: {} })).status).toBe(200)
    expect((await raw(saleId)).billingAddress).toMatchObject({ street: 'ул. Нова 1', city: 'Пловдив' })
    const invoiced = await w.call('POST', `/invoices/${saleId}/to-invoice`, { contactId: String(to._id), issue: false })
    const invoiceId = String(invoiced.json.invoice.id ?? invoiced.json.invoice._id)
    const invoiceAddress = (await raw(invoiceId)).billingAddress

    const address = { street: 'бул. Друг 9', city: 'Варна', postalCode: '9000', country: 'BG' }
    const r = await moveTo(w, saleId, to, { billingAddress: address })
    expect(r.status).toBe(200)
    expect((await raw(saleId)).billingAddress).toMatchObject(address)
    expect((await raw(invoiceId)).billingAddress).toEqual(invoiceAddress)
    const audit = await auditRow({ orgId: w.org._id, entityId: new Invoice.base.Types.ObjectId(saleId), 'changes.field': 'billingAddress' })
    expect(audit).not.toBeNull()
  }, 60_000)

  it('an invoice\'s number-clash re-issue is made from it: it follows with the credit note', async () => {
    const w = await tillWorld(app)
    const customer = await someoneElse(w, 'Клиент ООД')
    const number = `INV-${new Date().getFullYear()}-09901`
    const doc = (over: Record<string, unknown> = {}) => ({
      _id: new Invoice.base.Types.ObjectId(), orgId: w.org._id, type: 'invoice', direction: 'outgoing', invoiceNumber: number, status: 'sent',
      issueDate: new Date(), createdAt: new Date(), contactId: customer._id, currency: 'EUR', exchangeRate: 1, subtotal: 10, taxTotal: 2,
      total: 12, amountPaid: 0, amountDue: 12, billingAddress: { street: 'Main 1', city: 'Sofia', postalCode: '1000', country: 'BG' },
      lines: [{ _id: new Invoice.base.Types.ObjectId(), productId: w.product._id, warehouseId: w.warehouse._id, description: 'Bolt', quantity: 1, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 12 }],
      payments: [], ...over,
    })
    const earlier = doc()
    await Invoice.collection.insertOne(earlier as any)
    const later = doc({ numberClash: { withId: earlier._id, withNumber: number, source: 'fenced_export', at: new Date() } })
    await Invoice.collection.insertOne(later as any)
    const made = await prepareClashCorrection(w.orgId, String(later._id), { id: String(w.user._id) })
    expect(made.target).toBe(String(later._id))

    const to = await someoneElse(w)
    const out: any = await changeDocumentParty(w.orgId, String(later._id), String(to._id), String(w.user._id))
    expect(out.statusCode).toBeUndefined()
    expect(await partyOf(made.creditNote.id)).toBe(String(to._id))
    expect(await partyOf(made.reissue.id)).toBe(String(to._id))
    // Never upward, nor sideways to the pair's other document.
    expect(await partyOf(earlier._id)).toBe(String(customer._id))
  }, 60_000)

  it('a stornoed till sale and a joined back-office sale take a contact alone; the storno follows its sale, never moved by itself', async () => {
    const w = await tillWorld(app)
    const sold = await w.sell(2)
    const saleId = String(sold.json.transaction.id)
    const stornoed = await w.storno(saleId)
    expect(stornoed.status).toBe(200)
    const storno: any = await Invoice.findOne({ type: 'cash_storno', relatedInvoiceId: saleId }).lean().exec()
    expect(storno).not.toBeNull()

    const to = await someoneElse(w)
    expect((await moveTo(w, saleId, to)).status).toBe(200)
    expect(await partyOf(saleId)).toBe(String(to._id))
    expect(await partyOf(storno._id)).toBe(String(to._id))
    const back = await movementsOf(String(storno._id))
    expect(back.length).toBeGreaterThan(0)
    for (const m of back) expect(String(m.contactId)).toBe(String(to._id))

    const third = await someoneElse(w, 'Трети ООД')
    const own = await moveTo(w, String(storno._id), third)
    expect([own.status, own.json?.code]).toEqual([409, 'register_document_immutable'])
    expect(await partyOf(storno._id)).toBe(String(to._id))

    const joined = await w.cashierBackOfficeSale(1)
    expect(joined.status).toBe(200)
    const joinedId = String(joined.json.invoice.id ?? joined.json.invoice._id)
    expect((await raw(joinedId)).register?.origin).toBe('pos')
    expect((await moveTo(w, joinedId, third, { notes: 'x' })).status).toBe(409)
    expect((await moveTo(w, joinedId, third)).status).toBe(200)
    expect(await partyOf(joinedId)).toBe(String(third._id))
  }, 60_000)

  it('changeDocumentParty refuses a contact of another org and one that does not exist', async () => {
    const w = await tillWorld(app)
    const d = await draftOf(w)
    const other = await tillWorld(app)
    const foreign = await createTestContact(other.oid, { companyName: 'Чужд ООД', type: 'customer' } as any)
    const out: any = await changeDocumentParty(w.orgId, d.id, String(foreign._id), String(w.user._id))
    expect(out.statusCode).toBe(404)
    expect(await partyOf(d.id)).toBe(d.contactId)
    const gone = await someoneElse(w)
    await Contact.updateOne({ _id: gone._id }, { $set: { isActive: false } }).exec()
    const inactive: any = await changeDocumentParty(w.orgId, d.id, String(gone._id), String(w.user._id))
    expect(inactive.statusCode).toBe(422)
    expect(await partyOf(d.id)).toBe(d.contactId)
  }, 60_000)

  it('a completed hand-made movement takes a contact alone, audited; a document\'s movement follows its document', async () => {
    const w = await tillWorld(app)
    const was = await someoneElse(w, 'Доставчик ООД')
    const hand = await createTestStockMovement(w.oid, {
      type: 'receipt', status: 'completed', toWarehouseId: w.warehouse._id, contactId: was._id,
      lines: [{ productId: w.product._id, quantity: 1, unitCost: 4, totalCost: 4 }], totalAmount: 4,
    } as any)
    const to = await someoneElse(w)

    // A manager holds no `movements.edit-booked`: a party alone is no booked edit.
    const asManager = await w.tokenAs('manager')
    const more = await w.call('PUT', `/warehouse/movement/${hand._id}`, { contactId: String(to._id), notes: 'x' }, undefined, asManager)
    expect([more.status, more.json?.code]).toEqual([403, 'edit_booked_forbidden'])
    const r = await w.call('PUT', `/warehouse/movement/${hand._id}`, { contactId: String(to._id) }, undefined, asManager)
    expect(r.status).toBe(200)
    expect(String(r.json.stockMovement.contactId)).toBe(String(to._id))
    const audit = await auditRow({ orgId: w.org._id, entityType: 'stock_movement', entityId: hand._id, action: 'update' })
    expect(audit.changes).toHaveLength(1)
    expect(audit.changes[0]).toMatchObject({ field: 'contactId', oldValue: String(was._id), newValue: String(to._id) })
    // Clearing the partner is a party change too: taken off, never written as null.
    const cleared = await w.call('PUT', `/warehouse/movement/${hand._id}`, { contactId: null }, undefined, asManager)
    expect(cleared.status).toBe(200)
    const bare: any = await StockMovement.findById(hand._id).lean().exec()
    expect('contactId' in bare).toBe(false)
    expect(bare.revision).toBe(2)

    const inv = await paidInvoice(w)
    const [dispatch] = await movementsOf(inv.id)
    const held = await w.call('PUT', `/warehouse/movement/${dispatch._id}`, { contactId: String(to._id) }, undefined, asManager)
    expect(held.status).toBe(409)
    expect(held.json.code).toBe('movement_party_follows_document')
    expect(held.json.message).toContain((await raw(inv.id)).invoiceNumber)
    expect(String((await StockMovement.findById(dispatch._id).lean().exec())?.contactId)).toBe(inv.contactId)

    // A Files import and a production order have no contact to change: their movement's partner is fixed by them.
    const produced = await createTestStockMovement(w.oid, {
      type: 'receipt', status: 'completed', toWarehouseId: w.warehouse._id, contactId: was._id, productionOrderId: new Invoice.base.Types.ObjectId(),
      lines: [{ productId: w.product._id, quantity: 1, unitCost: 4, totalCost: 4 }], totalAmount: 4,
    } as any)
    const byOrder = await w.call('PUT', `/warehouse/movement/${produced._id}`, { contactId: String(to._id) }, undefined, asManager)
    expect([byOrder.status, byOrder.json.code]).toEqual([409, 'movement_party_follows_document'])
    expect(byOrder.json.message).toContain('production order')
    expect(byOrder.json.message).not.toContain('change the contact there')
    const imported = await createTestStockMovement(w.oid, {
      type: 'receipt', status: 'completed', toWarehouseId: w.warehouse._id, contactId: was._id,
      lines: [{ productId: w.product._id, quantity: 1, unitCost: 4, totalCost: 4 }], totalAmount: 4,
    } as any)
    await DocFile.collection.insertOne({ orgId: w.org._id, originalName: 'доставка.xlsx', committedIds: [imported._id] } as any)
    const byFile = await w.call('PUT', `/warehouse/movement/${imported._id}`, { contactId: String(to._id) }, undefined, asManager)
    expect([byFile.status, byFile.json.code]).toEqual([409, 'movement_party_follows_document'])
    expect(byFile.json.message).toContain('доставка.xlsx')
    expect(byFile.json.message).toContain('import')
    expect(byFile.json.message).not.toContain('change the contact there')
    expect(String((await StockMovement.findById(imported._id).lean().exec())?.contactId)).toBe(String(was._id))
  }, 60_000)
})
