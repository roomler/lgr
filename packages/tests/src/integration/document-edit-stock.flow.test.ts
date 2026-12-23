import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import type { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { forgetDevices, tillApp, tillWorld, type TillWorld } from '../helpers/till-world'
import { createTestStockLevel, createTestWarehouse } from '../helpers/factories'
import { draftOf, line, raw, send } from '../helpers/receipt-world'
import { Invoice, Org, StockLevel, StockMovement } from 'db/models'
import { getRepos } from 'services/context'
import { followDocumentStock, stockFollowSteps } from 'services/biz/document/document-stock'

/**
 * #1365: an edit of an issued document's lines re-books the stock the document booked. Until this the document changed
 * and its movement did not: regal-pz's INV-3000102361 was issued with 100 × an article and edited to 1, and its dispatch
 * SM-2026-03535 kept taking 100.
 *
 * NOTE: no `.rejects` / `.resolves` — the Bun-on-Windows deadlock in the Known Issues table.
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() })

const put = (w: TillWorld, id: string, lines: any[]) => {
  const total = +lines.reduce((s, l) => s + l.lineTotal, 0).toFixed(2)
  const taxTotal = +lines.reduce((s, l) => s + l.taxAmount, 0).toFixed(2)
  return w.call('PUT', `/invoices/${id}`, { lines, subtotal: +(total - taxTotal).toFixed(2), taxTotal, total })
}
const movementsOf = (id: string) => StockMovement.find({ invoiceId: id }).sort({ _id: 1 }).lean().exec() as Promise<any[]>
const levelAt = async (w: TillWorld, warehouseId: unknown) =>
  Number((await StockLevel.findOne({ orgId: w.org._id, productId: w.product._id, warehouseId }).lean().exec())?.quantity ?? 0)

const issued = async (w: TillWorld, quantity: number, o: { extra?: Record<string, unknown>; type?: string } = {}) => {
  const d = await draftOf(w, { method: 'bank_transfer', lines: [line(w, quantity)], ...o })
  const incoming = o.extra?.direction === 'incoming'
  const r = await w.call('POST', `/invoices/${d.id}/${incoming ? 'receive' : 'send'}`, {})
  expect(r.status).toBe(200)
  return d
}

describe('an issued invoice whose quantity is edited', () => {
  it('re-books its own dispatch, under its own number: 100 edited to 1 takes 1', async () => {
    const w = await tillWorld(app, { device: false, stock: 200 })
    const d = await issued(w, 100)
    const [before] = await movementsOf(d.id)
    expect(before.lines[0].quantity).toBe(100)
    expect((await w.stock()).quantity).toBe(100)

    expect((await put(w, d.id, [line(w, 1)])).status).toBe(200)

    const after = await movementsOf(d.id)
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ movementNumber: before.movementNumber, type: 'dispatch', status: 'completed', revision: 1 })
    expect(after[0].lines.map((l: any) => l.quantity)).toEqual([1])
    expect((await w.stock()).quantity).toBe(199)
    expect((await raw(d.id)).lines[0].quantity).toBe(1)
  })

  it('a price changed alone moves no goods and books nothing again', async () => {
    const w = await tillWorld(app, { device: false, stock: 50 })
    const d = await issued(w, 5)

    expect((await put(w, d.id, [line(w, 5, 12)])).status).toBe(200)

    const [m] = await movementsOf(d.id)
    expect(m.revision ?? 0).toBe(0)
    expect((await w.stock()).quantity).toBe(45)
  })

  it('a line moved to another warehouse: the first movement is reverted, the other one books its own', async () => {
    const w = await tillWorld(app, { device: false, stock: 50 })
    const other = await createTestWarehouse(w.org._id, { name: 'Втори склад', code: 'WH2' } as any)
    await createTestStockLevel(w.org._id, w.product._id, other._id, { quantity: 30, availableQuantity: 30, avgCost: 4 } as any)
    const d = await issued(w, 5)

    expect((await put(w, d.id, [line(w, 5, 10, 20, { warehouseId: String(other._id) })])).status).toBe(200)

    const ms = await movementsOf(d.id)
    expect(ms).toHaveLength(2)
    expect(ms[0].reversedBy).toBeTruthy()
    expect(ms[1]).toMatchObject({ type: 'dispatch', status: 'completed', fromWarehouseId: other._id })
    expect(await levelAt(w, w.warehouse._id)).toBe(50)
    expect(await levelAt(w, other._id)).toBe(25)
  })

  it('more than the warehouse holds, where the org allows no negative stock: refused, nothing changed', async () => {
    const w = await tillWorld(app, { device: false, stock: 10 })
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.allowNegativeStock': false } }).exec()
    const d = await issued(w, 5)

    const r = await put(w, d.id, [line(w, 50)])

    expect(r.status).toBe(422)
    expect(r.json.code).toBe('edit_short_stock')
    expect((await raw(d.id)).lines[0].quantity).toBe(5)
    expect((await movementsOf(d.id))[0].lines[0].quantity).toBe(5)
    expect((await w.stock()).quantity).toBe(5)
  })

  it('a voided invoice is edited alone: its stock was given back by the void', async () => {
    const w = await tillWorld(app, { device: false, stock: 50 })
    const d = await issued(w, 5)
    expect((await w.call('POST', `/invoices/${d.id}/void`, { reason: 'test' })).status).toBe(200)
    const was = await movementsOf(d.id)

    expect((await put(w, d.id, [line(w, 1)])).status).toBe(200)

    const now = await movementsOf(d.id)
    expect(now.map(m => [m.movementNumber, m.revision ?? 0, m.lines[0].quantity])).toEqual(was.map(m => [m.movementNumber, m.revision ?? 0, m.lines[0].quantity]))
    expect((await w.stock()).quantity).toBe(50)
  })
})

describe('a received bill whose quantity is edited', () => {
  it('re-books its receipt: 501 typed for 50 receives 50', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await issued(w, 501, { extra: { direction: 'incoming' } })
    expect((await w.stock()).quantity).toBe(501)

    expect((await put(w, d.id, [line(w, 50)])).status).toBe(200)

    const [m] = await movementsOf(d.id)
    expect(m).toMatchObject({ type: 'receipt', revision: 1 })
    expect(m.lines[0].quantity).toBe(50)
    expect((await w.stock()).quantity).toBe(50)
  })

  it('#1571: in leva, its goods still cost the org\'s currency after the edit', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await issued(w, 5, { extra: { direction: 'incoming', currency: 'BGN', exchangeRate: 1 / 1.95583 } })
    const cost = +(10 / 1.95583).toFixed(8)
    expect((await movementsOf(d.id))[0].lines[0].resolvedUnitCost).toBeCloseTo(cost, 7)
    expect((await put(w, d.id, [line(w, 7)])).status).toBe(200)
    const [m] = await movementsOf(d.id)
    expect([m.revision, m.lines[0].quantity, m.lines[0].unitCost]).toEqual([1, 7, 10])
    expect(m.lines[0].resolvedUnitCost).toBeCloseTo(cost, 7)
  })
})

describe('a bill received before its line had an article (#1510)', () => {
  const text = (w: TillWorld) => ({ ...line(w, 3), productId: undefined, description: 'Typed as text' })
  const listed = async (w: TillWorld, id: string) => {
    const r = await w.call('GET', '/invoices?direction=incoming&type=invoice')
    expect(r.status).toBe(200)
    return (r.json.invoices ?? r.json.items ?? r.json.data).find((i: any) => String(i._id ?? i.id) === id)
  }
  const received = async (w: TillWorld, lines: any[]) => {
    const d = await draftOf(w, { method: 'bank_transfer', lines, extra: { direction: 'incoming' } })
    expect((await w.call('POST', `/invoices/${d.id}/receive`, {})).status).toBe(200)
    return d
  }

  it('books the article put on it later, and offers its print on the page and the list', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await received(w, [text(w)])
    expect(await movementsOf(d.id)).toHaveLength(0)
    expect((await listed(w, d.id)).hasStockReceipt).toBe(false)

    expect((await put(w, d.id, [line(w, 3)])).status).toBe(200)

    const ms = await movementsOf(d.id)
    expect(ms.map(m => [m.type, m.status, m.lines[0].quantity])).toEqual([['receipt', 'completed', 3]])
    expect((await w.stock()).quantity).toBe(3)
    expect((await w.call('GET', `/invoices/${d.id}`)).json.invoice.stockMovements.map((m: any) => m.number)).toEqual([ms[0].movementNumber])
    expect((await listed(w, d.id)).hasStockReceipt).toBe(true)
    // Saved again, it books nothing more.
    expect((await put(w, d.id, [line(w, 3)])).status).toBe(200)
    expect(await movementsOf(d.id)).toHaveLength(1)
    expect((await w.stock()).quantity).toBe(3)
  })

  it('is refused without a warehouse; one saved that way before books once its warehouse is chosen', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await received(w, [text(w)])
    const bare = line(w, 3, 10, 20, { warehouseId: undefined })

    const r = await put(w, d.id, [bare])
    expect([r.status, r.json.code]).toEqual([422, 'stock_line_without_warehouse'])
    expect((await raw(d.id)).lines[0].productId).toBeFalsy()

    await Invoice.updateOne({ _id: d.id }, { $set: { 'lines.0.productId': w.product._id }, $unset: { 'lines.0.warehouseId': 1 } }).exec()
    expect((await put(w, d.id, [line(w, 3)])).status).toBe(200)
    expect(await movementsOf(d.id)).toHaveLength(1)
    expect((await w.stock()).quantity).toBe(3)
  })

  it('books again when its article was taken off and put back', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await received(w, [line(w, 3)])
    expect((await put(w, d.id, [text(w)])).status).toBe(200)
    expect((await w.stock()).quantity).toBe(0)
    expect((await put(w, d.id, [line(w, 2)])).status).toBe(200)
    expect((await w.stock()).quantity).toBe(2)
  })

  it('books on a plain save when an earlier save put the goods on it and booked nothing', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await received(w, [text(w)])
    await Invoice.updateOne({ _id: d.id }, { $set: { 'lines.0.productId': w.product._id } }).exec()
    expect((await put(w, d.id, [line(w, 3)])).status).toBe(200)
    expect(await movementsOf(d.id)).toHaveLength(1)
    expect((await w.stock()).quantity).toBe(3)
  })

  it('books nothing for goods a receipt already brought in, nor for a migrated bill', async () => {
    const w = await tillWorld(app, { device: false, stock: 0 })
    const d = await received(w, [text(w)])
    const bill = await raw(d.id)
    await StockMovement.create({
      orgId: w.org._id, movementNumber: 'SM-OWN-1', type: 'receipt', status: 'completed', date: bill.issueDate, toWarehouseId: w.warehouse._id,
      contactId: bill.contactId, lines: [{ productId: w.product._id, quantity: 3, unitCost: 10, totalCost: 30 }], totalAmount: 30, createdBy: w.user._id,
    } as any)
    expect((await put(w, d.id, [line(w, 3)])).status).toBe(200)
    expect(await movementsOf(d.id)).toHaveLength(0)

    const old = await received(w, [line(w, 4)])
    await StockMovement.deleteMany({ invoiceId: old.id }).exec()
    await Invoice.updateOne({ _id: old.id }, { $unset: { issue: 1 } }).exec()
    expect((await put(w, old.id, [line(w, 5)])).status).toBe(200)
    expect(await movementsOf(old.id)).toHaveLength(0)
  })
})

describe('an issued credit note whose quantity is edited', () => {
  it('re-books its return at what the goods left at, never at its price', async () => {
    const w = await tillWorld(app, { device: false, stock: 20 })
    const inv = await issued(w, 5)
    const note = await issued(w, 3, { type: 'credit_note', extra: { relatedInvoiceId: inv.id, contactId: inv.contactId } })
    expect((await w.stock()).quantity).toBe(18)

    expect((await put(w, note.id, [line(w, 2)])).status).toBe(200)

    const [m] = await movementsOf(note.id)
    expect(m).toMatchObject({ type: 'return', revision: 1 })
    expect(m.lines[0]).toMatchObject({ quantity: 2, resolvedUnitCost: 4 })
    expect(await w.stock()).toEqual({ quantity: 17, avgCost: 4 })
  })
})

describe('a document edited before its stock followed (scripts/follow-document-stock.ts)', () => {
  it('says what would change, writes it, and a second run changes nothing', async () => {
    const w = await tillWorld(app, { device: false, stock: 200 })
    const d = await issued(w, 100)
    // The edit as it was written until #1365: the document alone.
    await Invoice.updateOne({ _id: d.id }, { $set: { 'lines.0.quantity': 1 } }).exec()
    const doc = (await getRepos().invoices.findOne({ id: d.id, orgId: w.orgId }))!
    const [m] = await movementsOf(d.id)

    const steps = await stockFollowSteps(w.orgId, doc, doc)
    expect(steps).toEqual([{ warehouseId: String(w.warehouse._id), movementNumber: m.movementNumber, action: 'edit', was: { [String(w.product._id)]: 100 }, now: { [String(w.product._id)]: 1 } }])

    expect(await followDocumentStock(w.orgId, doc, doc, String(w.user._id))).toEqual({ edited: [m.movementNumber], reverted: [], booked: [] })
    expect((await w.stock()).quantity).toBe(199)
    expect(await stockFollowSteps(w.orgId, doc, doc)).toEqual([])
  })
})
