import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { computePosTotals } from 'config/pos-totals'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { Invoice, StockLevel } from 'db/models'

/**
 * #1892: the till sells half a metre and 0.3 kg. Its server took no quantity below 1 and said so in English. What a
 * receipt cannot carry (0, less, a fourth decimal) is refused by a code the till has words for, and nothing is written.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  app = tillApp() as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const read = (id: unknown): Promise<any> => Invoice.findById(id).lean().exec() as Promise<any>
const level = async (w: TillWorld) => ((await StockLevel.findOne({ orgId: w.oid, productId: w.product._id, warehouseId: w.warehouse._id }).lean().exec()) as any).quantity

function sell(w: TillWorld, quantities: number[], unitPrice = 10) {
  const lines = quantities.map((quantity) => ({ productId: String(w.product._id), name: 'Въже', quantity, unitPrice, taxRate: 20, discount: 0, taxAmount: 0, lineTotal: quantity * unitPrice }))
  const t = computePosTotals(lines)
  return w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, {
    type: 'sale', lines, subtotal: t.subtotal, discountTotal: 0, taxTotal: t.taxTotal, total: t.total, payments: [{ method: 'cash', amount: t.total }], changeDue: 0,
  })
}

describe('a quantity below one at the till (#1892)', () => {
  /** What the device printed for the line: 0.5 as it is, or, where its rounded price would not add up, the one amount. */
  for (const [price, total, onDevice, parts] of [[10, 6, { quantity: 0.5, price: 12 }, [2.4, 3.6]], [9.99, 5.99, { quantity: 1, price: 5.99 }, [2.4, 3.59]]] as const) {
    it(`0.5 at ${price} is sold, printed and taken from the stock, and comes back in two parts to the cent`, async () => {
      const w = await tillWorld(app)
      const sold = await sell(w, [0.5], price)
      expect([sold.status, sold.json.receiptError]).toEqual([200, undefined])
      const sale = await read(sold.json.transaction.id ?? sold.json.transaction._id)
      expect([sale.total, sale.lines[0].quantity]).toEqual([total, 0.5])
      const [printed] = w.sim!.receipts
      expect(printed.sales).toEqual([expect.objectContaining(onDevice)])
      expect(printed.total).toBe(total)
      expect(await level(w)).toBe(9.5)

      for (const [i, quantity] of [0.2, 0.3].entries()) {
        const back = await w.storno(String(sale._id), undefined, { lines: [{ lineId: String(sale.lines[0]._id), quantity }] })
        expect(back.status).toBe(200)
        expect(w.sim!.receipts[i + 1].total).toBe(parts[i])
        expect(await level(w)).toBe([9.7, 10][i])
      }
      const stornos: any[] = await Invoice.find({ type: 'cash_storno', relatedInvoiceId: sale._id }).sort({ _id: 1 }).lean().exec()
      expect(stornos.map((d) => [d.total, d.lines[0].quantity])).toEqual([[parts[0], 0.2], [parts[1], 0.3]])
    })
  }

  it('the least a device takes is sold: 0.001', async () => {
    const w = await tillWorld(app)
    const sold = await sell(w, [0.001], 1000)
    expect([sold.status, sold.json.receiptError]).toEqual([200, undefined])
    expect(w.sim!.receipts[0].sales[0].quantity).toBe(0.001)
    expect(await level(w)).toBe(9.999)
  })

  for (const quantity of [0, -1, -0.5, 0.0004, 1.2345]) {
    it(`${quantity} is refused by its code, naming the line, and nothing is written`, async () => {
      const w = await tillWorld(app)
      const res = await sell(w, [1, quantity])
      expect(res.status).toBe(422)
      expect(res.json).toMatchObject({ code: 'sale_quantity_invalid', lines: [{ line: 2 }] })
      expect(await Invoice.countDocuments({ orgId: w.oid })).toBe(0)
      expect(w.sim!.receipts).toHaveLength(0)
      expect(await level(w)).toBe(10)
    })
  }
})
