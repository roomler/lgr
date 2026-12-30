import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { invoiceController } from 'api/src/invoicing/controllers/invoice.controller'
import { receiptBillController } from 'api/src/invoicing/controllers/receipt-bill.controller'
import { dispatchInvoiceController } from 'api/src/invoicing/controllers/dispatch-invoice.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { getContactLedger } from 'services/biz/contact-ledger.service'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { Delivery, Invoice, StockLevel, StockMovement } from 'db/models'

/**
 * #1618: a goods receipt or a stock note whose bill or invoice was voided is reverted and edited again: the void gave
 * it back. ⚠ A voided document that booked its own stock is the trap: its void has undone it already, so its
 * movements are never reverted on top of that (`movement-holder.service`).
 *
 * Driven over HTTP through the real controllers. NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any)
    .use(invoiceController).use(receiptBillController).use(dispatchInvoiceController).use(movementController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const user = await createTestUser(org._id, { role: 'admin' } as any)
  const supplier = await createTestContact(org._id, { companyName: 'Доставчик АД', type: 'supplier' } as any)
  const customer = await createTestContact(org._id, { companyName: 'Клиент ООД', type: 'customer' } as any)
  const main = await createTestWarehouse(org._id, { isDefault: true } as any)
  const second = await createTestWarehouse(org._id, { name: 'Втори склад', code: `W2-${Date.now() % 100000}` } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)
  const token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })

  async function call(method: string, path: string, body?: any) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  async function booked(type: string, sides: Record<string, unknown>, quantity: number, unitCost: number, contact?: any): Promise<any> {
    const made = await call('POST', '/warehouse/movement', {
      type, date: '2026-12-01', ...sides, ...(contact ? { contactId: String(contact._id) } : {}),
      lines: [{ productId: String(bolt._id), quantity, unitCost, totalCost: quantity * unitCost }], totalAmount: quantity * unitCost,
    })
    expect(made.status).toBe(200)
    const id = String(made.json.stockMovement._id || made.json.stockMovement.id)
    expect((await call('POST', `/warehouse/movement/${id}/confirm`, {})).status).toBe(200)
    return StockMovement.findById(id).lean().exec()
  }
  const into = { toWarehouseId: String(main._id) }
  const outOf = { fromWarehouseId: String(main._id) }
  const level = async (warehouse: any = main): Promise<[number, number]> => {
    const l: any = await StockLevel.findOne({ orgId, productId: bolt._id, warehouseId: warehouse._id }).lean().exec()
    return [l?.quantity ?? 0, l?.avgCost ?? 0]
  }
  const load = (id: unknown) => Invoice.findById(id).lean().exec() as Promise<any>
  const mv = (id: unknown) => StockMovement.findById(id).lean().exec() as Promise<any>
  const revert = async (m: any) => {
    const res = await call('POST', `/warehouse/movement/${m._id}/revert`)
    return { status: res.status, code: res.json?.code, document: res.json?.document, json: res.json }
  }
  const edit = (m: any, quantity: number, unitCost: number) => call('PUT', `/warehouse/movement/${m._id}`, {
    revision: m.revision ?? 0, lines: [{ productId: String(bolt._id), quantity, unitCost, totalCost: quantity * unitCost }], totalAmount: quantity * unitCost,
  })
  const voidDoc = (id: unknown) => call('POST', `/invoices/${id}/void`)

  /** A received bill made from `receipt`. */
  async function bill(receipt: any, reference = 'F-1001') {
    const made = await call('POST', '/invoicing/bills/from-receipt', { movementIds: [String(receipt._id)], reference, contactId: String(supplier._id) })
    expect([made.status, made.json?.message]).toEqual([200, undefined])
    const id = made.json.invoice.id
    expect((await call('POST', `/invoices/${id}/receive`)).status).toBe(200)
    return load(id)
  }
  /** An issued invoice made from the stock note `note`. */
  async function invoice(note: any) {
    const made = await call('POST', '/invoicing/sales/from-dispatch', { movementIds: [String(note._id)], locale: 'bg' })
    expect([made.status, made.json?.message]).toEqual([200, undefined])
    const id = made.json.invoice.id
    const sent = await call('POST', `/invoices/${id}/send`)
    expect([sent.status, sent.json?.message]).toEqual([200, undefined])
    return load(id)
  }
  /** A document that books its own stock: a received bill, or an issued invoice. */
  async function ownStock(direction: 'incoming' | 'outgoing', quantity: number, unitPrice: number) {
    const made = await call('POST', '/invoices', {
      type: 'invoice', direction, contactId: String((direction === 'incoming' ? supplier : customer)._id), issueDate: '2026-12-01', dueDate: '2026-12-31',
      currency: 'EUR', reference: `R-${quantity}`,
      lines: [{ productId: String(bolt._id), warehouseId: String(main._id), description: bolt.name, quantity, unit: 'pcs', unitPrice, taxRate: 20 }],
      subtotal: quantity * unitPrice, total: +(quantity * unitPrice * 1.2).toFixed(2),
    })
    expect([made.status, made.json?.message]).toEqual([200, undefined])
    const id = made.json.invoice.id
    const issued = await call('POST', `/invoices/${id}/${direction === 'incoming' ? 'receive' : 'send'}`)
    expect([issued.status, issued.json?.message]).toEqual([200, undefined])
    return { doc: await load(id), own: await StockMovement.findOne({ orgId, invoiceId: id }).lean().exec() as any }
  }
  // 10 on the shelf at 5 each.
  await booked('receipt', into, 10, 5)

  return { org, orgId, user, supplier, customer, main, second, bolt, call, booked, into, outOf, level, load, mv, revert, edit, voidDoc, bill, invoice, ownStock }
}

describe('a movement whose document was voided (#1618)', () => {
  it('a goods receipt: held by its bill, reverted once the bill is voided, and nothing counted twice', async () => {
    const w = await world()
    const receipt = await w.booked('receipt', w.into, 10, 7, w.supplier)
    expect(await w.level()).toEqual([20, 6])
    const bill = await w.bill(receipt)
    const held = await w.revert(receipt)
    expect([held.status, held.code, held.document]).toEqual([409, 'revert_referenced', bill.invoiceNumber])

    expect((await w.voidDoc(bill._id)).status).toBe(200)
    expect(await w.level()).toEqual([20, 6])
    const page = (await w.call('GET', `/invoices/${bill._id}`)).json
    const inLedger = async () => {
      const ledger: any = await getContactLedger(w.orgId, String(w.supplier._id))
      return JSON.stringify(ledger).includes(receipt.movementNumber)
    }
    expect(await inLedger()).toBe(true)

    const done = await w.revert(receipt)
    expect([done.status, done.code]).toEqual([200, undefined])
    expect(await w.level()).toEqual([10, 5])
    expect(await StockMovement.countDocuments({ orgId: w.orgId, reversalOf: receipt._id })).toBe(1)
    // The voided bill reads as it did, and the goods are out of the supplier's ledger.
    expect((await w.call('GET', `/invoices/${bill._id}`)).json).toEqual(page)
    expect(await inLedger()).toBe(false)
    // Taken back once: neither a second revert, nor a void of the voided bill, moves anything.
    expect((await w.revert(receipt)).code).toBe('revert_already_reverted')
    expect((await w.voidDoc(bill._id)).status).toBe(400)
    expect(await w.level()).toEqual([10, 5])
    // And no bill is made from it any more.
    const again = await w.call('POST', '/invoicing/bills/from-receipt', { movementIds: [String(receipt._id)] })
    expect([again.status, again.json.code]).toEqual([422, 'receipt_rolled_back'])
  })

  it('a stock note: the same, once its invoice is voided', async () => {
    const w = await world()
    const note = await w.booked('dispatch', w.outOf, 4, 10, w.customer)
    const invoice = await w.invoice(note)
    expect((await w.revert(note)).document).toBe(invoice.invoiceNumber)
    expect((await w.voidDoc(invoice._id)).status).toBe(200)
    expect(await w.level()).toEqual([6, 5])

    const done = await w.revert(note)
    expect([done.status, done.code]).toEqual([200, undefined])
    expect(await w.level()).toEqual([10, 5])
  })

  it('is edited too, in place, and takes another partner alone', async () => {
    const w = await world()
    const receipt = await w.booked('receipt', w.into, 10, 7, w.supplier)
    const bill = await w.bill(receipt)
    const other = await createTestContact(w.org._id, { companyName: 'Друг доставчик ЕООД', type: 'supplier' } as any)
    const party = () => w.call('PUT', `/warehouse/movement/${receipt._id}`, { contactId: String(other._id) })
    expect((await party()).json.code).toBe('movement_party_follows_document')
    const held = await w.edit(await w.mv(receipt._id), 5, 7)
    expect([held.status, held.json.code]).toEqual([409, 'edit_referenced'])
    expect((await w.voidDoc(bill._id)).status).toBe(200)

    expect((await party()).status).toBe(200)
    expect(String((await w.mv(receipt._id)).contactId)).toBe(String(other._id))
    expect(String((await w.load(bill._id)).contactId)).toBe(String(w.supplier._id))
    const done = await w.edit(await w.mv(receipt._id), 5, 8)
    expect([done.status, done.json.code]).toEqual([200, undefined])
    expect(await w.level()).toEqual([15, 6])
  })

  it('billed again after the void: the second bill holds it, by its own number, until it is voided too', async () => {
    const w = await world()
    const receipt = await w.booked('receipt', w.into, 10, 7, w.supplier)
    const first = await w.bill(receipt)
    expect((await w.voidDoc(first._id)).status).toBe(200)
    const next = await w.bill(receipt, 'F-1002')
    const held = await w.revert(receipt)
    expect([held.status, held.code, held.document]).toEqual([409, 'revert_referenced', next.invoiceNumber])
    const heldEdit = await w.edit(await w.mv(receipt._id), 5, 7)
    expect([heldEdit.json.code, heldEdit.json.document]).toEqual(['edit_referenced', next.invoiceNumber])

    expect((await w.voidDoc(next._id)).status).toBe(200)
    expect((await w.revert(receipt)).status).toBe(200)
    expect(await w.level()).toEqual([10, 5])
  })

  it('⚠ a voided document that booked its own stock: neither its movement nor its void\'s is reverted or edited', async () => {
    const w = await world()
    for (const [direction, quantity] of [['incoming', 6], ['outgoing', 3]] as const) {
      const { doc, own } = await w.ownStock(direction, quantity, 5)
      expect((await w.revert(own)).code).toBe('revert_referenced')
      expect((await w.voidDoc(doc._id)).status).toBe(200)
      expect(await w.level()).toEqual([10, 5])

      const both: any[] = await StockMovement.find({ orgId: w.orgId, invoiceId: doc._id, status: 'completed' }).lean().exec()
      expect(both).toHaveLength(2)
      for (const m of both) {
        const refused = await w.revert(m), edited = await w.edit(m, 1, 5)
        expect([refused.status, edited.status]).toEqual([409, 409])
        expect(refused.json.message).not.toContain('undo it there')
        // #1822: a bill's void marks its two movements as a revert does, and each names the other.
        const marks = direction === 'outgoing' ? ['movement_document_undone', 'movement_document_undone']
          : m.type === 'receipt' ? ['revert_already_reverted', 'edit_reverted'] : ['revert_is_reversal', 'edit_is_reversal']
        expect([refused.code, edited.json.code]).toEqual(marks)
        if (direction === 'outgoing') expect(refused.document).toBe(doc.invoiceNumber)
      }
      expect(await w.level()).toEqual([10, 5])
    }
  })

  it('a void at work still holds it, and so does one whose deliveries still stand, until the void is finished', async () => {
    const w = await world()
    const note = await w.booked('dispatch', w.outOf, 4, 10, w.customer)
    const invoice = await w.invoice(note)
    await Invoice.updateOne({ _id: invoice._id }, { $set: { voidingUntil: new Date(Date.now() + 60_000) } }).exec()
    expect((await w.revert(note)).code).toBe('revert_referenced')
    await Invoice.updateOne({ _id: invoice._id }, { $set: { voidingUntil: null } }).exec()
    expect((await w.voidDoc(invoice._id)).status).toBe(200)

    // A void whose storno of the deliveries failed: voided, its note given back, its delivery still active (FR-35 R5).
    await Delivery.create({
      orgId: w.org._id, number: 'DEL-2026-00001', pppNumber: 'PPP-2026-00001', invoiceId: invoice._id, invoiceNumber: invoice.invoiceNumber,
      invoiceType: 'invoice', date: new Date(), lines: [{ lineId: String(invoice.lines[0]._id), quantity: 4 }], status: 'active', createdBy: w.user._id,
    } as any)
    const held = await w.revert(note)
    expect([held.status, held.code, held.document]).toEqual([409, 'movement_void_unfinished', invoice.invoiceNumber])
    expect((await w.edit(await w.mv(note._id), 1, 5)).json.code).toBe('movement_void_unfinished')

    expect((await w.voidDoc(invoice._id)).status).toBe(200)
    expect((await w.revert(note)).status).toBe(200)
    expect(await w.level()).toEqual([10, 5])
  })

  it('a void cut short before it gave the receipt back: the revert finishes the release first', async () => {
    const w = await world()
    const receipt = await w.booked('receipt', w.into, 10, 7) // names no supplier: the bill gives it one
    const bill = await w.bill(receipt)
    expect(String((await w.mv(receipt._id)).contactId)).toBe(String(w.supplier._id))
    await Invoice.updateOne({ _id: bill._id }, { $set: { status: 'voided', voidedAt: new Date() } }).exec()

    expect((await w.revert(receipt)).status).toBe(200)
    const now = await w.mv(receipt._id)
    expect([now.invoiceId, now.contactId]).toEqual([undefined, undefined])
    expect(await w.level()).toEqual([10, 5])
  })

  it('an imported invoice converted from a stock note moved nothing: voided, it holds the note no more', async () => {
    const w = await world()
    const note = await w.booked('dispatch', w.outOf, 4, 10, w.customer)
    const doc: any = await createTestInvoice(w.org._id, w.customer._id, {
      status: 'sent', stockSource: { marker: 'sklrazp:0000000001', docNumber: '0000000001', movementIds: [note._id], detectedBy: 'lines' },
    } as any)
    await StockMovement.updateOne({ _id: note._id }, { $set: { invoiceId: doc._id } }).exec()
    expect((await w.revert(note)).code).toBe('revert_referenced')
    expect((await w.voidDoc(doc._id)).status).toBe(200)
    expect(await w.level()).toEqual([6, 5])
    expect((await w.revert(note)).status).toBe(200)
    expect(await w.level()).toEqual([10, 5])
  })

  it('a transfer an invoice asked for stands after its void, so it goes back once by a revert', async () => {
    const w = await world()
    const transfer = await w.booked('transfer', { ...w.outOf, toWarehouseId: String(w.second._id) }, 4, 5)
    const doc: any = await createTestInvoice(w.org._id, w.customer._id, { status: 'sent', pendingTransferIds: [transfer._id] } as any)
    const held = await w.revert(transfer)
    expect([held.code, held.document]).toEqual(['revert_referenced', doc.invoiceNumber])
    expect((await w.voidDoc(doc._id)).status).toBe(200)
    expect([await w.level(), (await w.level(w.second))[0]]).toEqual([[6, 5], 4])
    expect((await w.revert(transfer)).status).toBe(200)
    expect([await w.level(), (await w.level(w.second))[0]]).toEqual([[10, 5], 0])
  })

  it('⚠ a till sale: its storno has put the goods back, and its voided register document is never free', async () => {
    const w = await world()
    const sold = await w.booked('dispatch', w.outOf, 2, 10)
    const sale: any = await createTestInvoice(w.org._id, w.customer._id, { type: 'cash_sale', status: 'paid', register: { origin: 'pos', movementId: sold._id } } as any)
    expect((await w.revert(sold)).code).toBe('revert_referenced')
    await Invoice.updateOne({ _id: sale._id }, { $set: { 'register.stornoState': 'partial' } }).exec()
    expect((await w.revert(sold)).code).toBe('revert_referenced')
    for (const undone of [{ 'register.stornoState': 'full' }, { status: 'voided' }]) {
      await Invoice.updateOne({ _id: sale._id }, { $set: undone }).exec()
      const refused = await w.revert(sold)
      expect([refused.status, refused.code, refused.document]).toEqual([409, 'movement_document_undone', sale.invoiceNumber])
    }
    expect((await w.level())[0]).toBe(8)
  })

  it('a bill and a revert at once: one of them has the receipt, never both', async () => {
    const w = await world()
    // Reverted between the bill's read of the receipt and its own first write.
    const receipt = await w.booked('receipt', w.into, 10, 7, w.supplier)
    const collection = Invoice.collection as any
    const real = collection.insertOne
    let fired = false
    collection.insertOne = async function (this: unknown, ...args: any[]) {
      if (!fired) {
        fired = true
        expect((await w.revert(receipt)).status).toBe(200)
      }
      return real.apply(this, args)
    }
    try {
      const made = await w.call('POST', '/invoicing/bills/from-receipt', { movementIds: [String(receipt._id)] })
      expect(fired).toBe(true)
      expect([made.status, made.json.code]).toEqual([409, 'receipt_already_billed'])
    } finally {
      collection.insertOne = real
    }
    expect((await w.mv(receipt._id)).invoiceId).toBeUndefined()

    // Billed between the revert's read of the receipt and its claim.
    const other = await w.booked('receipt', w.into, 10, 7, w.supplier)
    const realStart = mongoose.connection.startSession
    let billed = false
    ;(mongoose.connection as any).startSession = async function (this: any, ...args: any[]) {
      if (!billed) {
        billed = true
        expect((await w.call('POST', '/invoicing/bills/from-receipt', { movementIds: [String(other._id)] })).status).toBe(200)
      }
      return (realStart as any).apply(this, args)
    }
    try {
      const late = await w.revert(other)
      expect(billed).toBe(true)
      expect([late.status, late.code]).toEqual([409, 'movement_changed'])
    } finally {
      ;(mongoose.connection as any).startSession = realStart
    }
    expect((await w.mv(other._id)).reversedBy).toBeUndefined()
    expect((await w.level())[0]).toBe(20)
  })
})
