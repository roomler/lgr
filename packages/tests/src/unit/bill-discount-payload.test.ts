import { describe, expect, it } from 'bun:test'
import { hasDiscounts, taxUnderDiscount, wholeDiscountOf } from 'config/document-discount'
import { documentLineAmounts } from 'config/line-amounts'
import { fullPrecision } from 'config/pos-totals'
import { leavesDiscountOut } from 'services/biz/document-amounts'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { buildPayload, computeTotals, copyOfDocument, noteFromInvoice } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'

/** #1784: the discounts of a purchase bill in its form, and those of a whole document in every form. */

const BILL = DOCUMENT_CONFIGS.purchase_invoice
const row = (quantity: number, unitPrice: number, discount = 0, taxRate = 20) => ({ productId: 'p1', description: 'Bolt', quantity, unit: 'pcs', unitPrice, discount, taxRate })
const wire = (p: unknown) => JSON.parse(JSON.stringify(p))
const amounts = (p: any) => [p.subtotal, p.discountTotal, p.taxTotal, p.total]
/** A stored bill: 60.00, 10 % off its line, 5.00 off the whole. */
const STORED = { type: 'invoice', direction: 'incoming', lines: [row(10, 6, 10)], subtotal: 60, discountTotal: 11, taxTotal: 9.8, total: 58.8 }

describe('#1784: what the form of a purchase bill sends', () => {
  it('without a discount: no word of one, and every line to the last digit as it was', () => {
    let seed = 7
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    for (let i = 0; i < 5000; i++) {
      const l = row(+(rnd() * 40).toFixed(3), +(rnd() * 90).toFixed(4), 0, i % 3 ? 20 : 9)
      const p = wire(buildPayload({ lines: [l] }, BILL))
      expect(Object.keys(p)).not.toContain('discountTotal')
      expect(Object.keys(p)).not.toContain('taxTotal')
      expect(Object.keys(p.lines[0])).not.toContain('discount')
      const net = l.quantity * l.unitPrice
      expect([p.lines[0].taxAmount, p.lines[0].lineTotal]).toEqual([fullPrecision(net * l.taxRate / 100), fullPrecision(net * (1 + l.taxRate / 100))])
      expect(documentLineAmounts(l, STORED)).toEqual({ net: fullPrecision(net), tax: p.lines[0].taxAmount, gross: p.lines[0].lineTotal })
    }
  })

  it('with a discount it says both, and the VAT under them; one taken away is said too', () => {
    const p = wire(buildPayload({ lines: [row(10, 6, 10)], documentDiscount: 5 }, BILL))
    expect([p.lines[0].discount, ...amounts(p)]).toEqual([10, 60, 11, 9.8, 58.8])
    const line = wire(buildPayload({ lines: [row(10, 6, 10), row(1, 1)] }, BILL))
    expect([line.lines.map((l: any) => l.discount), ...amounts(line)]).toEqual([[10, 0], 61, 6, 11, 66])
    const none = wire(buildPayload({ lines: [row(10, 6)], documentDiscount: 0 }, BILL, false, STORED))
    expect([none.lines[0].discount, ...amounts(none)]).toEqual([0, 60, 0, 12, 72])
  })

  it('a discounted bill nobody changed keeps the figures of its paper, and one that changed is reckoned', () => {
    // The VAT its supplier charged before the discount.
    const paper = { ...STORED, taxTotal: 10.8, total: 59.8 }
    expect(amounts(wire(buildPayload({ lines: [row(10, 6, 10)], documentDiscount: 5 }, BILL, false, paper)))).toEqual([60, 11, 10.8, 59.8])
    expect(computeTotals([row(10, 6, 10)], BILL, false, { whole: 4, stored: paper }).total).toBe(60)
    expect(computeTotals([row(10, 6, 20)], BILL, false, { whole: 5, stored: paper }).total).toBe(51.6)
  })

  it('a line below zero bears none of it: the VAT falls by the VAT of what does', () => {
    const lines = [row(10, 10), row(1, -50, 0, 9)]
    expect(computeTotals(lines, BILL, false, { whole: 10 }).taxTotal).toBe(13.5)
    expect(taxUnderDiscount(20, [{ net: 100, tax: 20 }], 0)).toBe(20)
  })
})

describe('#1784: a discount of the whole document in the other forms', () => {
  for (const docType of ['invoice', 'proforma', 'offer', 'credit_note', 'debit_note', 'purchase_credit_note', 'purchase_debit_note'] as const) {
    it(`${docType}: kept and said while there is one, and not a word more without`, () => {
      const config = DOCUMENT_CONFIGS[docType]
      expect(amounts(wire(buildPayload({ lines: [row(10, 6, 10)], documentDiscount: 5 }, config, false, STORED)))).toEqual([60, 11, 9.8, 58.8])
      const own = { ...STORED, discountTotal: 6, taxTotal: 10.8, total: 64.8 }
      expect(wire(buildPayload({ lines: [row(10, 6, 10)], documentDiscount: 0 }, config, false, own))).toEqual(wire(buildPayload({ lines: [row(10, 6, 10)] }, config)))
    })
  }

  it('a copy and a note over the whole invoice carry it', () => {
    expect([copyOfDocument(STORED, 'EUR').documentDiscount, noteFromInvoice(STORED, 'EUR').documentDiscount]).toEqual([5, 5])
    expect([wholeDiscountOf(null), wholeDiscountOf({ ...STORED, type: 'cash_sale' }), hasDiscounts({ lines: [row(1, 2)] })]).toEqual([0, 0, false])
  })
})

describe('#1784: an edit that leaves a discount out', () => {
  const bare = [{ quantity: 10, unitPrice: 6, taxRate: 20 }]
  it('is told by its silence, never by a discount taken away', () => {
    expect(leavesDiscountOut(STORED, { lines: bare, total: 72 })).toBe(true)
    expect(leavesDiscountOut({ ...STORED, discountTotal: 6, taxTotal: 10.8, total: 64.8 }, { lines: bare, discountTotal: 0 })).toBe(true)
    expect(leavesDiscountOut(STORED, { lines: [row(10, 6)], discountTotal: 0, total: 72 })).toBe(false)
    expect(leavesDiscountOut(STORED, { total: 72 })).toBe(false)
    expect(leavesDiscountOut({ ...STORED, lines: [row(10, 6)], discountTotal: 0, taxTotal: 12, total: 72 }, { lines: bare, total: 72 })).toBe(false)
    // An issued invoice's lines have always said their discount; an API that leaves it out is taken as it was.
    expect(leavesDiscountOut({ ...STORED, direction: 'outgoing', discountTotal: 6, taxTotal: 10.8, total: 64.8 }, { lines: bare, total: 72 })).toBe(false)
    expect(leavesDiscountOut({ ...STORED, direction: 'outgoing' }, { lines: [row(10, 6, 10)], total: 64.8 })).toBe(true)
  })
})
