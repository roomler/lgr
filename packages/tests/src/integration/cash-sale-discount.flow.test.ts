import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import type { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { createTestContact, createTestProduct, createTestStockLevel } from '../helpers/factories'
import { Invoice, StockLevel } from 'db/models'
import { computePosTotals, tillLineAmounts, tillTotals } from 'config/pos-totals'
import { documentLineFigures } from 'config/line-amounts'
import { buildPayloadLines, computeTotals } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { tillSaleBody, type TillCartLine } from '../../../web/src/modules/invoicing/pos/till-sale'

/**
 * Owner, 2026-12-13: a back-office cash sale takes a line discount, toggled as on an invoice. The form sends each line's
 * discount; the server stores it, totals the sale as the till totals one (`computePosTotals`, the discount included) and
 * prints it on the session's device as the till prints a discounted line. Its invoice carries the same discount.
 * Synthetic articles and prices.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
beforeAll(async () => {
  await setupTestDB()
  app = tillApp()
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  forgetDevices()
  await clearCollections()
}, 30_000)

interface Article { id: string; name: string; price: number }

async function articles(w: TillWorld): Promise<[Article, Article]> {
  const out: Article[] = []
  for (const s of [{ name: 'Кран сферичен', price: 25 }, { name: 'Холендър', price: 10 }]) {
    const p = await createTestProduct(w.oid, { name: s.name, sellingPrice: s.price, purchasePrice: 1, taxRate: 20, unit: 'бр.' } as any)
    await createTestStockLevel(w.oid, p._id, w.warehouse._id, { quantity: 50, availableQuantity: 50, avgCost: 1 } as any)
    out.push({ id: String(p._id), ...s })
  }
  return out as [Article, Article]
}

/** 4 taps at 25.00, 10 % off, and 1 union at 10.00, both at 20 %: what the cash-sale form holds. */
function formLines(w: TillWorld, tap: Article, union: Article) {
  return [
    { productId: tap.id, warehouseId: String(w.warehouse._id), description: tap.name, quantity: 4, unit: 'бр.', unitPrice: tap.price, discount: 10, taxRate: 20 },
    { productId: union.id, warehouseId: String(w.warehouse._id), description: union.name, quantity: 1, unit: 'бр.', unitPrice: union.price, taxRate: 20 },
  ]
}

const stored = (id: string) => Invoice.findById(id).lean().exec() as Promise<any>

/** The same two lines in the till's cart: the taps 10 % off, typed in the Discount column; the union as it is. */
function tillCart(tap: Article, union: Article): TillCartLine[] {
  return [
    { productId: tap.id, name: tap.name, quantity: 4, unitPrice: tap.price, taxRate: 20, discount: 10 },
    { productId: union.id, name: union.name, quantity: 1, unitPrice: union.price, taxRate: 20 },
  ]
}

const onHand = async (w: TillWorld, a: Article) =>
  ((await StockLevel.findOne({ orgId: w.oid, productId: a.id, warehouseId: w.warehouse._id }).lean().exec()) as any)?.quantity
const deviceLines = (r: { sales: { quantity: number; price: number; percent: number; amount: number }[] }) =>
  r.sales.map((s) => [s.quantity, s.price, s.percent, s.amount])

describe('a discount at the till (owner, 2026-12-13)', () => {
  it('is sent with its line, stored with the till\'s totals, printed with the device\'s own percent, and reversed by the storno', async () => {
    const w = await tillWorld(app)
    const [tap, union] = await articles(w)

    // What the terminal posts for that cart, paid in cash.
    const body = tillSaleBody(tillCart(tap, union), 'cash')
    expect(body.lines.map((l) => [l.discount, l.taxAmount, l.lineTotal])).toEqual([[10, 18, 90], [0, 2, 10]])
    const till = computePosTotals(body.lines)
    expect(till).toEqual({ subtotal: 110, discountTotal: 10, taxTotal: 20, total: 120 })
    expect({ subtotal: body.subtotal, discountTotal: body.discountTotal, taxTotal: body.taxTotal, total: body.total }).toEqual(till)
    expect(body.payments).toEqual([{ method: 'cash', amount: 120 }])

    const res = await w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, body)
    expect(res.status).toBe(200)
    const saleId = String(res.json.transaction.id)
    const sale = await stored(saleId)
    expect(sale.register.origin).toBe('pos')
    expect(sale.register.fiscal.state).toBe('printed')
    // Stored: the line's discount and `computePosTotals`' figures; each line's gross with its discount off.
    expect({ subtotal: sale.subtotal, discountTotal: sale.discountTotal, taxTotal: sale.taxTotal, total: sale.total }).toEqual(till)
    expect(sale.lines.map((l: any) => [l.discount ?? 0, l.taxAmount, l.lineTotal])).toEqual([[10, 18, 108], [0, 2, 12]])
    expect(sale.lines.map((l: any) => documentLineFigures(l, sale))).toEqual([{ net: 90, gross: 108 }, { net: 10, gross: 12 }])

    // On the device: the discounted line at its own price, its 10 % sent as the device's discount — as the form's sale.
    const receipt = w.sim!.receipts.at(-1)!
    expect(receipt.kind).toBe('fiscal')
    expect(deviceLines(receipt)).toEqual([[4, 30, -10, 108], [1, 12, 0, 12]])
    expect(receipt.total).toBe(120)
    expect([await onHand(w, tap), await onHand(w, union)]).toEqual([46, 49])

    // The storno reverses what was sold: the same lines, the same discount, the same money, on the device too.
    const storno = await w.storno(saleId)
    expect(storno.status).toBe(200)
    const back = await stored(String(storno.json.transaction.id))
    expect(back.type).toBe('cash_storno')
    expect(back.lines.map((l: any) => [l.quantity, l.unitPrice, l.discount ?? 0, l.taxAmount, l.lineTotal])).toEqual(
      sale.lines.map((l: any) => [l.quantity, l.unitPrice, l.discount ?? 0, l.taxAmount, l.lineTotal]),
    )
    expect({ subtotal: back.subtotal, discountTotal: back.discountTotal, taxTotal: back.taxTotal, total: back.total }).toEqual(till)
    expect(back.payments.map((p: any) => [p.method, p.amount])).toEqual([['cash', 120]])
    const reversed = w.sim!.receipts.at(-1)!
    expect(reversed.kind).toBe('storno')
    expect(deviceLines(reversed)).toEqual(deviceLines(receipt))
    expect(reversed.total).toBe(120)
    expect((await stored(saleId)).register.stornoState).toBe('full')
    expect([await onHand(w, tap), await onHand(w, union)]).toEqual([50, 50])
  }, 120_000)

  it('a storno of part of the discounted line gives back what that part was sold for', async () => {
    const w = await tillWorld(app)
    const [tap, union] = await articles(w)
    const res = await w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, tillSaleBody(tillCart(tap, union), 'cash'))
    expect(res.status).toBe(200)
    const sale = await stored(String(res.json.transaction.id))
    const tapLine = sale.lines.find((l: any) => String(l.productId) === tap.id)

    // Two of the four taps come back: 2 × 30.00 less 10 %, 54.00.
    const part = await w.storno(String(sale._id), undefined, { lines: [{ lineId: String(tapLine._id), quantity: 2 }] })
    expect(part.status).toBe(200)
    const back = await stored(String(part.json.transaction.id))
    expect(back.lines.map((l: any) => [l.quantity, l.unitPrice, l.discount ?? 0, l.lineTotal])).toEqual([[2, 25, 10, 54]])
    expect([back.discountTotal, back.total]).toEqual([5, 54])
    const reversed = w.sim!.receipts.at(-1)!
    expect(reversed.kind).toBe('storno')
    expect(deviceLines(reversed)).toEqual([[2, 30, -10, 54]])
    expect(reversed.total).toBe(54)
    expect(await onHand(w, tap)).toBe(48)
  }, 120_000)
})

describe('a discount on a back-office cash sale (owner, 2026-12-13)', () => {
  it('is stored, totalled as the till totals it, printed as the till prints it, and on the page and every print', async () => {
    const w = await tillWorld(app)
    const [tap, union] = await articles(w)
    const form = formLines(w, tap, union)

    // What the cash-sale form sends, and the totals it shows.
    const lines = buildPayloadLines(form, DOCUMENT_CONFIGS.cash_sale)
    const shown = computeTotals(form, DOCUMENT_CONFIGS.cash_sale)
    expect(lines.map((l) => l.discount)).toEqual([10, undefined])
    const till = computePosTotals(form.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate, discount: l.discount ?? 0 })))
    // 100.00 less 10 % is 90.00, at 20 % 108.00; and 12.00: 120.00, 10.00 of it off.
    expect(till).toEqual({ subtotal: 110, discountTotal: 10, taxTotal: 20, total: 120 })
    expect(shown).toMatchObject(till)

    const res = await w.cashierBackOfficeSale(1, {
      lines, subtotal: shown.subtotal, discountTotal: shown.discountTotal, taxTotal: shown.taxTotal, total: shown.total,
    })
    expect(res.status).toBe(200)
    const doc = await stored(res.json.invoice.id)
    expect(doc.register.joinedFrom).toBe('backoffice')
    expect(doc.register.fiscal.state).toBe('printed')

    // Stored: the till's totals, and the line's discount.
    expect({ subtotal: doc.subtotal, discountTotal: doc.discountTotal, taxTotal: doc.taxTotal, total: doc.total }).toEqual(till)
    expect(doc.lines.map((l: any) => [l.discount ?? 0, l.taxAmount, l.lineTotal])).toEqual([[10, 18, 108], [0, 2, 12]])

    // On the session's device: the discounted line as it is, its 10 % sent as the device's own discount.
    const backOffice = w.sim!.receipts.at(-1)!
    expect(backOffice.sales.map((s) => [s.quantity, s.price, s.percent, s.amount])).toEqual([[4, 30, -10, 108], [1, 12, 0, 12]])
    expect(backOffice.total).toBe(120)

    // The till rings the same two lines up the same way.
    const cart = form.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate, discount: l.discount ?? 0 }))
    const screen = tillTotals(cart)
    const rung = await w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, {
      type: 'sale',
      lines: form.map((l, i) => ({
        productId: l.productId, name: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount ?? 0, taxRate: l.taxRate,
        ...tillLineAmounts(cart[i]!),
      })),
      subtotal: screen.subtotal, discountTotal: screen.discountTotal, taxTotal: screen.taxTotal, total: screen.total,
      payments: [{ method: 'cash', amount: screen.total }], changeDue: 0,
    })
    expect(rung.status).toBe(200)
    const atTheTill = w.sim!.receipts.at(-1)!
    expect(atTheTill).not.toBe(backOffice)
    expect(backOffice.sales).toEqual(atTheTill.sales)

    // The page and every print: each line's own figures, its discount off.
    expect(doc.lines.map((l: any) => documentLineFigures(l, doc))).toEqual([{ net: 90, gross: 108 }, { net: 10, gross: 12 }])
  }, 120_000)

  it('is invoiced with the same discount: the invoice\'s lines and totals are the sale\'s', async () => {
    const w = await tillWorld(app)
    const [tap, union] = await articles(w)
    const form = formLines(w, tap, union)
    const lines = buildPayloadLines(form, DOCUMENT_CONFIGS.cash_sale)
    const shown = computeTotals(form, DOCUMENT_CONFIGS.cash_sale)
    const res = await w.cashierBackOfficeSale(1, {
      lines, subtotal: shown.subtotal, discountTotal: shown.discountTotal, taxTotal: shown.taxTotal, total: shown.total,
    })
    expect(res.status).toBe(200)
    const cs = await stored(res.json.invoice.id)

    const customer = await createTestContact(w.oid, { companyName: 'Купувач ООД', type: 'customer' } as any)
    const made = await w.call('POST', `/invoices/${cs._id}/to-invoice`, { contactId: String(customer._id), issueDate: '2026-10-27' })
    expect(made.status).toBe(200)
    const inv = await stored(made.json.invoice.id)
    expect(inv.type).toBe('invoice')
    expect(inv.lines.map((l: any) => [String(l.cashSaleLineId), l.quantity, l.unitPrice, l.discount ?? 0, l.lineTotal])).toEqual(
      cs.lines.map((l: any) => [String(l._id), l.quantity, l.unitPrice, l.discount ?? 0, l.lineTotal]),
    )
    expect(inv.lines.map((l: any) => l.discount ?? 0)).toEqual([10, 0])
    expect([inv.subtotal, inv.discountTotal, inv.taxTotal, inv.total]).toEqual([cs.subtotal, cs.discountTotal, cs.taxTotal, cs.total])
    // Its print shows the discounted line as the sale's does.
    expect(inv.lines.map((l: any) => documentLineFigures(l, inv))).toEqual([{ net: 90, gross: 108 }, { net: 10, gross: 12 }])
  }, 120_000)
})
