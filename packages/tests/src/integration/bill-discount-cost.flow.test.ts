import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { Elysia } from 'elysia'
import { lineNet } from 'config/pos-totals'
import { Contact, Invoice, Order, Org, Product, StockLevel, StockMovement } from 'db/models'
import { getRepos } from 'services/context'
import { stockFollowSteps } from 'services/biz/document/document-stock'
import { createMovementValuationEntry } from 'services/biz/auto-journal.service'
import { getSupplierFacts, getRecentSupplierDocuments } from 'services/biz/product-suppliers.service'
import { createBillFromReceipts } from 'services/biz/receipt-bill.service'
import { confirmMovement } from 'services/biz/warehouse.service'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestProduct, createTestWarehouse } from '../helpers/factories'
import { TODAY, line, raw } from '../helpers/receipt-world'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'

/**
 * #1782: goods of a bill come in at what the bill charges for them. A discount, a line's or the whole bill's, never reached
 * their cost: 10 % off a price of 6.00 came in at 6.00. The bill and the movement's price column keep the price.
 *
 * NOTE: no `.rejects` / `.resolves` (the Bun-on-Windows deadlock in the Known Issues table).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() })

const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const inv = 'a'.repeat(24), cogs = 'b'.repeat(24)

/** A shop with an inventory account, its article at 10 pieces of 4.00. */
async function shop(settings: Record<string, unknown> = {}): Promise<TillWorld> {
  const w = await tillWorld(app, { device: false, stock: 10 })
  await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.defaultInventoryAccountId': inv, 'settings.inventory.defaultCOGSAccountId': cogs, ...settings } })
  await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: 4 } })
  return w
}

const off = (w: TillWorld, quantity: number, price: number, discount = 0, extra: Record<string, unknown> = {}) => {
  const net = quantity * price * (1 - discount / 100)
  return line(w, quantity, price, 20, { discount, taxAmount: net * 0.2, lineTotal: net * 1.2, ...extra })
}

/** The header an honest client sends: `whole` is the discount of the whole bill, in money. */
function header(lines: any[], whole = 0, rounds = false) {
  const each = lines.map(l => lineNet(l.quantity, l.unitPrice, l.discount ?? 0, rounds))
  const base = each.reduce((s, l) => s + l.base, 0)
  const less = each.reduce((s, l) => s + l.discount, 0) + whole
  const subtotal = cents(base), discountTotal = cents(less), taxTotal = cents((subtotal - discountTotal) * 0.2)
  return { lines, subtotal, discountTotal, taxTotal, total: cents(subtotal - discountTotal + taxTotal) }
}

async function bill(w: TillWorld, body: Record<string, unknown>, receive = true): Promise<string> {
  const contact = await createTestContact(w.oid, { companyName: 'Доставчик ООД', type: 'supplier' } as any)
  const made = await w.call('POST', '/invoices', {
    type: 'invoice', direction: 'incoming', contactId: String(contact._id), issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', paymentMethod: 'bank_transfer', ...body,
  })
  expect(made.status).toBe(200)
  const id = String(made.json.invoice.id)
  if (receive) expect((await w.call('POST', `/invoices/${id}/receive`, {})).status).toBe(200)
  return id
}

const booked = async (id: string) => (await StockMovement.find({ invoiceId: id, type: 'receipt' }).sort({ _id: 1 }).lean().exec()) as any[]
const costs = async (id: string) => (await booked(id)).flatMap(m => m.lines.map((l: any) => [l.quantity, l.unitCost, l.resolvedUnitCost]))
const level = async (w: TillWorld, productId: unknown = w.product._id) => {
  const l: any = await StockLevel.findOne({ orgId: w.org._id, productId, warehouseId: w.warehouse._id }).lean().exec()
  return [l.quantity, +Number(l.avgCost).toFixed(8)]
}
const worthInBooks = async (w: TillWorld, id: string) => {
  let sum = 0
  for (const m of await booked(id)) sum += (await createMovementValuationEntry(w.orgId, { ...m, id: String(m._id) }, m.lines, new Date()))?.totalDebit ?? 0
  return cents(sum)
}
const put = async (w: TillWorld, id: string, body: Record<string, unknown>) => { expect((await w.call('PUT', `/invoices/${id}`, body)).status).toBe(200) }

describe('a bill with a discount is received', () => {
  it("a line's discount: 10 % off 6.00 comes in at 5.40, and the books say the same", async () => {
    const w = await shop()
    const id = await bill(w, header([off(w, 10, 6, 10)]))
    expect(await costs(id)).toEqual([[10, 6, 5.4]])
    expect(await level(w)).toEqual([20, 4.7])
    expect(await worthInBooks(w, id)).toBe(54)
    // The bill and the movement's own columns keep the price.
    expect((await raw(id)).lines[0]).toMatchObject({ unitPrice: 6, discount: 10 })
    expect((await booked(id))[0].totalAmount).toBe(60)
  })

  it("a discount of the whole bill, on goods and a service alike, and beside a line's own", async () => {
    const w = await shop()
    const service: any = await createTestProduct(w.org._id, { name: 'Транспорт', trackInventory: false } as any)
    const id = await bill(w, header([off(w, 10, 6), off(w, 1, 40, 0, { productId: String(service._id) })], 10))
    expect(await costs(id)).toEqual([[10, 6, 5.4]])
    const both = await bill(w, header([off(w, 10, 10, 20)], 8))
    expect(await costs(both)).toEqual([[10, 10, 7.2]])
  })

  it("a bill made from a supplier's order: a line's discount and one of the whole, at the net (#1784)", async () => {
    const w = await shop()
    const supplier = await createTestContact(w.oid, { companyName: 'Поръчан ООД', type: 'supplier' } as any)
    const order: any = await Order.create({
      orgId: w.org._id, orderNumber: 'ORDO-2026-00001', status: 'sent', issueDate: new Date(), createdBy: w.org._id,
      supplierGroups: [{ supplierId: supplier._id, lines: [{ productId: w.product._id, description: w.product.name, quantity: 20, unit: 'pcs', expectedUnitPrice: 6, allocations: [{ warehouseId: w.warehouse._id, quantity: 20 }] }] }],
    } as any)
    const g = order.supplierGroups[0], l = g.lines[0]
    const orderRef = { orderId: String(order._id), groupId: String(g._id), lineId: String(l._id), allocationId: String(l.allocations[0]._id) }
    const ordered = (whole: number, discount: number) => bill(w, { ...header([off(w, 10, 6, discount, { orderRef })], whole), contactId: String(supplier._id), orderId: orderRef.orderId, orderGroupId: orderRef.groupId })
    const ids = [await ordered(0, 10), await ordered(6, 0)]
    for (const id of ids) {
      expect(await costs(id)).toEqual([[10, 6, 5.4]])
      expect(String((await raw(id)).lines[0].orderRef.lineId)).toBe(orderRef.lineId)
      expect(await worthInBooks(w, id)).toBe(54)
    }
  })

  it('a discount the total does not take is none', async () => {
    const w = await shop()
    const id = await bill(w, { ...header([off(w, 10, 6)]), discountTotal: 10 })
    expect(await costs(id)).toEqual([[10, 6, 6]])
  })

  it('in another currency: the discount, then the rate', async () => {
    const w = await shop()
    const id = await bill(w, { ...header([off(w, 10, 6, 10)]), currency: 'BGN', exchangeRate: 0.511292 })
    expect(await costs(id)).toEqual([[10, 6, +(5.4 / 1.95583).toFixed(8)]])
  })

  it('free goods, 100 % off: at 0, in the stock and in the books', async () => {
    const w = await shop()
    const id = await bill(w, header([off(w, 10, 6, 100)]))
    expect(await costs(id)).toEqual([[10, 6, 0]])
    expect(await level(w)).toEqual([20, 2])
    expect(await worthInBooks(w, id)).toBe(0)
  })

  it("the goods' worth is the bill's net to the cent, where each line is rounded and where none is", async () => {
    for (const roundLines of [false, true]) {
      const w = await shop({ 'settings.invoicing.roundLines': roundLines })
      const second: any = await createTestProduct(w.org._id, { name: 'Гайка' } as any)
      const id = await bill(w, header([off(w, 3, 1.115, 7), off(w, 7, 0.4555, 3, { productId: String(second._id) })], 0, roundLines))
      const doc = await raw(id)
      expect(!!doc.roundsLines).toBe(roundLines)
      expect(await worthInBooks(w, id)).toBe(cents(doc.total - doc.taxTotal))
      forgetDevices(); await clearCollections()
    }
  })

  it("a supplier's debit note with a discount brings its goods in the same way", async () => {
    const w = await shop()
    const first = await bill(w, header([off(w, 1, 6)]))
    const contactId = String((await raw(first)).contactId)
    const made = await w.call('POST', '/invoices', {
      type: 'debit_note', direction: 'incoming', contactId, relatedInvoiceId: first, issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', ...header([off(w, 10, 6, 10)]),
    })
    expect(made.status).toBe(200)
    const id = String(made.json.invoice.id)
    expect((await w.call('POST', `/invoices/${id}/receive`, {})).status).toBe(200)
    expect(await costs(id)).toEqual([[10, 6, 5.4]])
  })
})

describe('a booked bill with a discount is changed', () => {
  const received = async (discount: number) => {
    const w = await shop()
    return { w, id: await bill(w, header([off(w, 10, 6, discount)])) }
  }

  it('a save that changes nothing books nothing, a discount given or taken back is booked again', async () => {
    const { w, id } = await received(10)
    await put(w, id, header([off(w, 10, 6, 10)]))
    expect((await booked(id))[0].revision ?? 0).toBe(0)
    const as = (await getRepos().invoices.findOne({ id, orgId: w.orgId }))!
    expect(await stockFollowSteps(w.orgId, as, as)).toEqual([])
    expect(await stockFollowSteps(w.orgId, as, { ...as, lines: as.lines.map(l => ({ ...l, discount: 50 })) })).toMatchObject([{ action: 'edit' }])
    await put(w, id, header([off(w, 10, 6, 50)]))
    expect(await costs(id)).toEqual([[10, 6, 3]])
    expect(await level(w)).toEqual([20, 3.5])
    await put(w, id, header([off(w, 10, 6)]))
    expect(await costs(id)).toEqual([[10, 6, 6]])
    expect(await level(w)).toEqual([20, 5])
    expect(await booked(id)).toHaveLength(1)
  })

  it('a discount of the whole bill given in its header alone', async () => {
    const { w, id } = await received(0)
    const { lines: _lines, ...totals } = header([off(w, 10, 6)], 6)
    await put(w, id, totals)
    expect(await costs(id)).toEqual([[10, 6, 5.4]])
    expect(await level(w)).toEqual([20, 4.7])
  })

  it('goods booked before the discount counted keep their cost on a save that changes nothing', async () => {
    const { w, id } = await received(10)
    await StockMovement.updateOne({ invoiceId: id }, { $set: { 'lines.0.resolvedUnitCost': 6 } })
    await StockLevel.updateOne({ orgId: w.org._id, productId: w.product._id }, { $set: { avgCost: 5 } })
    await put(w, id, header([off(w, 10, 6, 10)]))
    expect(await level(w)).toEqual([20, 5])
  })

  it('a line moved to a second warehouse takes its share of the whole bill\'s discount along', async () => {
    const w = await shop()
    const other: any = await createTestWarehouse(w.org._id, { name: 'Втори', code: 'WH2' } as any)
    const two: any = await createTestProduct(w.org._id, { name: 'Гайка' } as any)
    const lines = [off(w, 10, 6), off(w, 10, 4, 0, { productId: String(two._id) })]
    const id = await bill(w, header(lines, 10))
    await put(w, id, header([lines[0], { ...lines[1], warehouseId: String(other._id) }], 10))
    expect(await costs(id)).toEqual([[10, 6, 5.4], [10, 4, 3.6]])
  })

  it("a supplier's credit note for it leaves at the average; voided, it leaves at what it came in at (#1822)", async () => {
    const { w, id } = await received(10)
    const contactId = String((await raw(id)).contactId)
    const note = await w.call('POST', '/invoices', {
      type: 'credit_note', direction: 'incoming', contactId, relatedInvoiceId: id, issueDate: TODAY(), dueDate: TODAY(), currency: 'EUR', ...header([off(w, 2, 6, 10)]),
    })
    const noteId = String(note.json.invoice.id)
    expect((await w.call('POST', `/invoices/${noteId}/receive`, {})).status).toBe(200)
    expect(await level(w)).toEqual([18, 4.7])
    const back: any = await StockMovement.findOne({ invoiceId: noteId }).lean().exec()
    expect((await createMovementValuationEntry(w.orgId, { ...back, id: String(back._id) }, back.lines, new Date()))!.totalDebit).toBe(9.4)
    expect((await w.call('POST', `/invoices/${id}/void`, { reason: 'грешка' })).status).toBe(200)
    // 18 at 4.70 less 10 at 5.40.
    expect(await level(w)).toEqual([8, 3.825])
  })
})

describe('what else reads the price of a bill', () => {
  it("the supplier's last price is what the goods cost", async () => {
    const w = await shop()
    const id = await bill(w, header([off(w, 10, 6, 10)]))
    const pid = String(w.product._id)
    expect((await getSupplierFacts(w.orgId, [pid]))[pid][0].lastUnitPrice).toBe(5.4)
    expect((await getRecentSupplierDocuments(w.orgId, pid)).find(d => d.id === id)!.unitPrice).toBe(5.4)
  })

  it('a bill made from a receipt: the goods in stock keep their cost, the purchase price moves to the net one', async () => {
    const w = await shop()
    const supplier: any = await Contact.create({ orgId: w.org._id, companyName: 'Доставчик', type: 'supplier' } as any)
    const draft: any = await StockMovement.create({
      orgId: w.org._id, movementNumber: 'R-1', status: 'draft', createdBy: 'c'.repeat(24), type: 'receipt', date: new Date(), toWarehouseId: String(w.warehouse._id), contactId: String(supplier._id),
      lines: [{ productId: String(w.product._id), quantity: 10, unitCost: 6, totalCost: 60 }], totalAmount: 60,
    } as any)
    const movementId = String(draft._id)
    await confirmMovement(movementId)
    await Product.updateOne({ _id: w.product._id }, { $set: { purchasePrice: 6 } })
    const id = String((await createBillFromReceipts(w.orgId, { id: 'c'.repeat(24) }, { movementIds: [movementId] })).id)
    await put(w, id, { ...header([off(w, 10, 6, 10)]), reference: 'Ф-1' })
    expect((await w.call('POST', `/invoices/${id}/receive`, {})).status).toBe(200)
    expect(await level(w)).toEqual([20, 5])
    expect((await Product.findById(w.product._id).lean().exec() as any).purchasePrice).toBe(5.4)
    expect((await Invoice.findById(id).lean().exec() as any).lines[0].unitPrice).toBe(6)
  })
})
