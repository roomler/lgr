import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { localDayOf } from 'services/biz/local-day'
import type { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { createTestContact, createTestProduct, createTestStockLevel } from '../helpers/factories'
import { receiptBillController } from 'api/src/invoicing/controllers/receipt-bill.controller'
import { dispatchInvoiceController } from 'api/src/invoicing/controllers/dispatch-invoice.controller'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { Invoice, Org, StockMovement } from 'db/models'
import { buildPayload } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { tillSaleBody } from '../../../web/src/modules/invoicing/pos/till-sale'

/**
 * #1537 (owner, 2026-12-22): an org that rounds its lines gets every new document so, and a document keeps the rule it
 * was made with. The owner's example throughout: three lines of 1 × 1.2143 at 20 %, 4.36 with the rule and 4.37 without.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  app = tillApp().use(receiptBillController).use(dispatchInvoiceController).use(movementController) as any
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetDevices()
  await clearCollections()
}, 30_000)

const PRICE = 1.2143
const ON = [true, 3.63, 0.73, 4.36]
const OFF = [undefined, 3.64, 0.73, 4.37]
const load = (id: unknown) => Invoice.findById(id).lean().exec() as Promise<any>
const figures = (d: any) => [d.roundsLines, d.subtotal, d.taxTotal, d.total]
const setRule = (w: TillWorld, on: boolean) => Org.updateOne({ _id: w.org._id }, { $set: { 'settings.invoicing.roundLines': on } }).exec()

async function world(on: boolean) {
  const w = await tillWorld(app)
  await setRule(w, on)
  const products: any[] = []
  for (let i = 0; i < 3; i++) {
    const p = await createTestProduct(w.org._id, { name: `Артикул ${i}`, sellingPrice: PRICE, purchasePrice: PRICE, taxRate: 20, unit: 'бр.' } as any)
    await createTestStockLevel(w.org._id, p._id, w.warehouse._id, { quantity: 50, availableQuantity: 50, avgCost: 1 } as any)
    products.push(p)
  }
  const contactId = String((await createTestContact(w.org._id, { companyName: 'Клиент ООД', type: 'both' } as any))._id)
  const lines = () => products.map(p => ({ productId: String(p._id), warehouseId: String(w.warehouse._id), description: p.name, quantity: 1, unit: 'бр.', unitPrice: PRICE, taxRate: 20 }))
  /** A document as its form sends it: totalled by `rounds`, the rule the form's screen shows. */
  const make = async (kind: keyof typeof DOCUMENT_CONFIGS, rounds: boolean, extra: Record<string, unknown> = {}) => {
    const body = buildPayload({ contactId, issueDate: '2026-12-22', dueDate: '2026-12-29', currency: 'EUR', exchangeRate: 1, paymentMethod: '', tags: [], lines: lines(), ...extra } as any, DOCUMENT_CONFIGS[kind], rounds)
    const res = await w.call('POST', '/invoices', body)
    expect([res.status, res.json?.message]).toEqual([200, undefined])
    return load(res.json.invoice.id)
  }
  const cart = () => products.map(p => ({ productId: String(p._id), name: p.name, quantity: 1, unitPrice: PRICE, taxRate: 20 }))
  const ring = async (rounds: boolean) => {
    const res = await w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, tillSaleBody(cart(), 'cash', rounds))
    expect([res.status, res.json?.message]).toEqual([200, undefined])
    return load(res.json.transaction.id)
  }
  const note = async (type: 'receipt' | 'dispatch', by: (v: number) => number = v => v) => {
    const ls = products.map(p => ({ productId: String(p._id), quantity: 1, unitCost: PRICE, totalCost: by(PRICE) }))
    const side = type === 'receipt' ? { toWarehouseId: String(w.warehouse._id) } : { fromWarehouseId: String(w.warehouse._id) }
    const res = await w.call('POST', '/warehouse/movement', { type, date: '2026-12-22', ...side, contactId, lines: ls, totalAmount: ls.reduce((s, l) => s + l.totalCost, 0) })
    expect([res.status, res.json?.message]).toEqual([200, undefined])
    const id = res.json.stockMovement._id || res.json.stockMovement.id
    return { id: String(id), load: () => StockMovement.findById(id).lean().exec() as Promise<any> }
  }
  return { w, contactId, lines, make, ring, note }
}

describe('a new document rounds its lines where its org does (#1537)', () => {
  it('an invoice, an offer, a proforma and a bill: on 4.36, off 4.37', async () => {
    const { w, make } = await world(true)
    for (const kind of ['invoice', 'offer', 'proforma', 'bill'].filter(k => k in DOCUMENT_CONFIGS) as Array<keyof typeof DOCUMENT_CONFIGS>) {
      const doc = await make(kind, true)
      expect([kind, ...figures(doc)]).toEqual([kind, ...ON])
      expect([doc.amountDue, doc.totalBase]).toEqual([4.36, 4.36])
      expect(doc.lines.map((l: any) => [l.taxAmount, l.lineTotal])).toEqual(Array(3).fill([0.242, 1.452]))
    }
    await setRule(w, false)
    expect(figures(await make('invoice', false))).toEqual(OFF)
  }, 120_000)

  it('a body cannot set the flag, and a screen opened before the switch keeps the total its person read', async () => {
    const { w, make } = await world(true)
    expect(figures(await make('invoice', false))).toEqual(OFF)
    await setRule(w, false)
    const res = await w.call('POST', '/invoices', { ...buildPayload({ contactId: String((await createTestContact(w.org._id))._id), issueDate: '2026-12-22', dueDate: '2026-12-22', currency: 'EUR', exchangeRate: 1, tags: [], lines: [{ description: 'Монтаж', quantity: 1, unit: 'бр.', unitPrice: 10, taxRate: 20 }] } as any, DOCUMENT_CONFIGS.invoice), roundsLines: true })
    if (res.status === 200) expect((await load(res.json.invoice.id)).roundsLines).toBeUndefined()
    else expect(res.status).toBe(422)
  }, 120_000)

  it('an edit keeps the document\'s own rule, whatever the org says by then', async () => {
    const { w, make, lines } = await world(false)
    const before = await make('invoice', false)
    await setRule(w, true)
    const after = await make('invoice', true)
    await setRule(w, false)
    for (const [doc, want] of [[before, [undefined, 4.86, 0.97, 5.83]], [after, [true, 4.84, 0.97, 5.81]]] as const) {
      const four = [...lines(), lines()[0]!]
      const body = buildPayload({ contactId: String(doc.contactId), issueDate: '2026-12-22', dueDate: '2026-12-29', currency: 'EUR', exchangeRate: 1, paymentMethod: '', tags: [], lines: four } as any, DOCUMENT_CONFIGS.invoice, doc.roundsLines === true)
      const res = await w.call('PUT', `/invoices/${doc._id}`, body)
      expect([res.status, res.json?.message]).toEqual([200, undefined])
      expect(figures(await load(doc._id))).toEqual([...want])
    }
  }, 120_000)

  it('a credit note takes its invoice\'s rule, so a full credit equals it', async () => {
    const { w, make } = await world(false)
    const old = await make('invoice', false)
    expect((await w.call('POST', `/invoices/${old._id}/send`, {})).status).toBe(200)
    await setRule(w, true)
    const note = await make('credit_note', false, { relatedInvoiceId: String(old._id), reason: 'Върната стока' })
    expect(figures(note)).toEqual(OFF)
  }, 120_000)
})

describe('the till and its sale\'s invoice (#1537)', () => {
  it('the till stores, prints and reverses 4.36, and the sale\'s invoice is the sale\'s even after the switch goes off', async () => {
    const { w, contactId, ring } = await world(true)
    const sale = await ring(true)
    expect(figures(sale)).toEqual(ON)
    expect(w.sim!.receipts.at(-1)!.total).toBe(4.36)
    await setRule(w, false)
    const made = await w.call('POST', `/invoices/${sale._id}/to-invoice`, { contactId, issueDate: localDayOf(sale.issueDate) })
    expect([made.status, made.json?.message]).toEqual([200, undefined])
    expect(figures(await load(made.json.invoice.id))).toEqual(ON)

    await setRule(w, true)
    const second = await ring(true)
    const back = await w.storno(String(second._id))
    expect(back.status).toBe(200)
    expect(figures(await load(back.json.transaction.id))).toEqual(ON)
    expect(w.sim!.receipts.at(-1)!.total).toBe(4.36)
  }, 120_000)

  it('a till tab from before the switch rings up what the customer was told', async () => {
    const { ring } = await world(true)
    expect(figures(await ring(false))).toEqual(OFF)
  }, 120_000)

  it('where the org does not round, a total that is the rounded one rounds nothing', async () => {
    const { w, make, ring } = await world(false)
    expect(figures(await ring(true))).toEqual(OFF)
    expect((await make('invoice', true)).roundsLines).toBeUndefined()
    expect(w.sim!.receipts.at(-1)!.total).toBe(4.37)
  }, 120_000)

  it('a back-office cash sale is the till\'s', async () => {
    const { w, lines } = await world(true)
    const body = buildPayload({ issueDate: '2026-12-22', dueDate: '2026-12-22', currency: 'EUR', exchangeRate: 1, paymentMethod: 'cash', tags: [], lines: lines() } as any, DOCUMENT_CONFIGS.cash_sale, true)
    const res = await w.cashierBackOfficeSale(1, { lines: body.lines, subtotal: body.subtotal, discountTotal: body.discountTotal, taxTotal: body.taxTotal, total: body.total })
    expect([res.status, res.json?.message]).toEqual([200, undefined])
    expect(figures(await load(res.json.invoice.id))).toEqual(ON)
    expect(w.sim!.receipts.at(-1)!.total).toBe(4.36)
  }, 120_000)
})

describe('stock notes and what is made from them (#1537)', () => {
  it('a note\'s lines and total are to the cent, and one saved again keeps what it had', async () => {
    const { w, note } = await world(false)
    const old = await note('receipt')
    expect((await old.load()).totalAmount).toBeCloseTo(3.6429, 6)
    await setRule(w, true)
    const kept = await old.load()
    const again = await w.call('PUT', `/warehouse/movement/${old.id}`, { lines: kept.lines.map((l: any) => ({ productId: String(l.productId), quantity: l.quantity, unitCost: l.unitCost, totalCost: l.totalCost })), totalAmount: kept.totalAmount })
    expect([again.status, again.json?.message]).toEqual([200, undefined])
    expect((await old.load()).totalAmount).toBeCloseTo(3.6429, 6)

    const fresh = await (await note('receipt', () => 1.21)).load()
    expect([fresh.lines.map((l: any) => l.totalCost), fresh.totalAmount]).toEqual([[1.21, 1.21, 1.21], 3.63])
  }, 120_000)

  it('a bill from a receipt and an invoice from a dispatch round by the org; an issued invoice books a rounded note', async () => {
    const { w, contactId, note, make } = await world(true)
    const receipt = await note('receipt', () => 1.21)
    expect((await w.call('POST', `/warehouse/movement/${receipt.id}/confirm`, {})).status).toBe(200)
    const bill = await w.call('POST', '/invoicing/bills/from-receipt', { movementIds: [receipt.id], contactId })
    expect([bill.status, bill.json?.message]).toEqual([200, undefined])
    expect(figures(await load(bill.json.invoice.id ?? bill.json.invoice._id))).toEqual(ON)

    const dispatch = await note('dispatch', () => 1.21)
    expect((await w.call('POST', `/warehouse/movement/${dispatch.id}/confirm`, {})).status).toBe(200)
    const inv = await w.call('POST', '/invoicing/sales/from-dispatch', { movementIds: [dispatch.id], contactId })
    expect([inv.status, inv.json?.message]).toEqual([200, undefined])
    expect(figures(await load(inv.json.invoice.id ?? inv.json.invoice._id))).toEqual(ON)

    const issued = await make('invoice', true)
    expect((await w.call('POST', `/invoices/${issued._id}/send`, {})).status).toBe(200)
    const booked: any = await StockMovement.findOne({ orgId: w.org._id, invoiceId: issued._id }).lean().exec()
    expect([booked.lines.map((l: any) => l.totalCost), booked.totalAmount]).toEqual([[1.21, 1.21, 1.21], 3.63])
  }, 120_000)
})
