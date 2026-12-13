import { describe, it, expect } from 'bun:test'
import { cashSaleLineAmounts, documentLineFigures, lineAmounts, lineFigures, lineHasDiscount } from 'config/line-amounts'
import { computePosTotals } from 'config/pos-totals'
import { buildPayloadLines, lineAmounts as formLineAmounts } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'

/**
 * #573 — the server stores a back-office cash sale's line amounts by the rule its form sends them with. One
 * implementation (`config/line-amounts`), which the forms re-export; these pin the server's rounded amounts to
 * what the cash-sale form's payload carries.
 */
describe('cashSaleLineAmounts (#573)', () => {
  it('the forms compute with the same function', () => {
    expect(formLineAmounts).toBe(lineAmounts)
  })

  it('is what the cash-sale form sends, for any line, a discounted one too (owner, 2026-12-13)', () => {
    let seed = 23
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const lines = Array.from({ length: 5000 }, (_, i) => ({
      productId: `p${i}`,
      description: `Артикул ${i}`,
      quantity: rnd() < 0.2 ? Math.round(rnd() * 5000) / 1000 : 1 + Math.floor(rnd() * 120),
      unit: 'бр.',
      unitPrice: Math.round(rnd() * 400 * 10000) / 10000,
      taxRate: [0, 9, 20][Math.floor(rnd() * 3)],
      ...(i % 4 === 0 ? { discount: [5, 10, 12.5, 33][Math.floor(rnd() * 4)] } : {}),
    }))
    const sent = buildPayloadLines(lines, DOCUMENT_CONFIGS.cash_sale)
    expect(sent).toHaveLength(lines.length)
    sent.forEach((s, i) => expect(cashSaleLineAmounts(lines[i])).toEqual({ taxAmount: s.taxAmount, lineTotal: s.lineTotal }))
    // The form sends each line's discount, which the server stores.
    expect(sent.filter((s) => s.discount > 0)).toHaveLength(1250)
  })

  it('a line without a discount keeps the amounts it always had', () => {
    // 27 × 50.0625 at 20 %: the discount-aware sum (1622.025) rounds up where the plain product (1622.0249…) rounds
    // down. A cash sale's undiscounted line keeps the plain product's, as every cash sale before 2026-12-13 stored.
    const line = { quantity: 27, unitPrice: 50.0625, taxRate: 20 }
    expect(cashSaleLineAmounts(line)).toEqual({ taxAmount: 270.34, lineTotal: 1622.02 })
    expect(cashSaleLineAmounts({ ...line, discount: 0 })).toEqual({ taxAmount: 270.34, lineTotal: 1622.02 })
    expect(buildPayloadLines([{ productId: 'p', ...line }], DOCUMENT_CONFIGS.cash_sale)[0]).toMatchObject({ taxAmount: 270.34, lineTotal: 1622.02 })
  })

  it('a discount, which only an API client sends, comes off the way the discount-aware forms take it', () => {
    const line = { quantity: 4, unitPrice: 25, discount: 10, taxRate: 20 }
    expect(cashSaleLineAmounts(line)).toEqual({ taxAmount: 18, lineTotal: 108 })
    const [invoiceLine] = buildPayloadLines([{ productId: 'p', ...line }], DOCUMENT_CONFIGS.invoice)
    expect(cashSaleLineAmounts(line)).toEqual({ taxAmount: invoiceLine.taxAmount, lineTotal: invoiceLine.lineTotal })
  })

  it('reads blank fields as nothing, as the forms do', () => {
    expect(cashSaleLineAmounts({ quantity: '2', unitPrice: '1.5', taxRate: '' })).toEqual({ taxAmount: 0, lineTotal: 3 })
    expect(cashSaleLineAmounts({})).toEqual({ taxAmount: 0, lineTotal: 0 })
  })
})

/**
 * Owner, 2026-12-12: a printed line shows the figures its document's page shows. The page and every print read one
 * rule: whether the kind's form takes the line's discount (`lineHasDiscount`), and the line's own terms to the cent
 * (`lineFigures`). Three lines whose stored gross less stored VAT sat a cent off their net (20 % VAT).
 */
describe('a line\'s figures on its page and on every print (owner, 2026-12-12)', () => {
  const sold = (quantity: number, unitPrice: number, taxAmount: number, lineTotal: number) =>
    ({ quantity, unitPrice, discount: 0, taxRate: 20, taxAmount, lineTotal })
  const THREE = [sold(1, 1.2143, 0.24, 1.46), sold(5, 0.7158, 0.72, 4.29), sold(20, 0.0614, 0.25, 1.47)]

  it('every form takes the discount by the rule the prints read', () => {
    for (const [name, config] of Object.entries(DOCUMENT_CONFIGS)) {
      expect({ name, hasDiscount: config.line.hasDiscount }).toEqual({ name, hasDiscount: lineHasDiscount(config.apiType, config.direction)! })
    }
    // A purchase invoice takes none, a cash sale does (owner, 2026-12-13); a kind no form computes has no rule.
    expect([lineHasDiscount('invoice', 'incoming'), lineHasDiscount('cash_sale', 'outgoing'), lineHasDiscount('credit_note', 'incoming')])
      .toEqual([false, true, true])
    expect([lineHasDiscount('cash_storno'), lineHasDiscount('payment_receipt'), lineHasDiscount('payment_storno')]).toEqual([null, null, null])
    expect(lineHasDiscount(undefined)).toBe(true)
  })

  it('the three lines: their own net and gross, never the stored gross less the stored VAT', () => {
    const doc = { type: 'invoice', direction: 'outgoing' }
    expect(THREE.map((l) => documentLineFigures(l, doc))).toEqual([
      { net: 1.21, gross: 1.46 }, { net: 3.58, gross: 4.29 }, { net: 1.23, gross: 1.47 },
    ])
    expect(THREE.map((l) => +(l.lineTotal - l.taxAmount).toFixed(2))).toEqual([1.22, 3.57, 1.22])
  })

  it('a half cent goes away from zero, also where the float lands just under it', () => {
    // 3 × 1.785 = 5.3549999999999995 as a double, 5.355 as written; 1 × 1.8375 × 1.2 = 2.2049999999999996.
    expect(lineFigures({ quantity: 3, unitPrice: 1.785 }, true).net).toBe(5.36)
    expect(lineFigures({ quantity: 1, unitPrice: 1.8375, taxRate: 20 }, false).gross).toBe(2.21)
    expect(lineFigures({ quantity: -3, unitPrice: 1.785 }, true).net).toBe(-5.36)
    expect(Object.is(lineFigures({ quantity: -1, unitPrice: 0.001 }, true).net, 0)).toBe(true)
  })

  it('a discount comes off where the form takes it: not on a bill, and on a cash sale since 2026-12-13', () => {
    const line = { quantity: 2.5, unitPrice: 41, discount: 12.5, taxRate: 20 }
    expect(documentLineFigures(line, { type: 'invoice', direction: 'outgoing' })).toEqual({ net: 89.69, gross: 107.63 })
    expect(documentLineFigures(line, { type: 'credit_note', direction: 'incoming' })).toEqual({ net: 89.69, gross: 107.63 })
    expect(documentLineFigures(line, { type: 'invoice', direction: 'incoming' })).toEqual({ net: 102.5, gross: 123 })
    expect(documentLineFigures(line, { type: 'cash_sale', direction: 'outgoing' })).toEqual({ net: 89.69, gross: 107.63 })
  })

  it('a cash sale prints the gross its page shows, the till\'s total of the line, for any line, a discounted one too', () => {
    // The cash-sale page shows a line's gross as `computePosTotals` of that line alone (`CashSaleTerminal.vue`), its
    // discount off (owner, 2026-12-13). Its undiscounted lines print as before: the rule turned on moves none of them.
    let seed = 41
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const lines = [...THREE, ...Array.from({ length: 20000 }, (_, i) => ({
      quantity: rnd() < 0.2 ? Math.round(rnd() * 5000) / 1000 : 1 + Math.floor(rnd() * 60),
      unitPrice: Math.round(rnd() * 90 * 10000) / 10000,
      taxRate: [0, 9, 20][Math.floor(rnd() * 3)]!,
      discount: i % 3 === 0 ? [5, 10, 12.5, 33][Math.floor(rnd() * 4)]! : 0,
    }))]
    for (const l of lines) {
      const page = computePosTotals([{ quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate, discount: l.discount }]).total
      const printed = documentLineFigures(l, { type: 'cash_sale', direction: 'outgoing' })
      expect({ l, gross: printed.gross }).toEqual({ l, gross: page })
      if (!l.discount) expect({ l, printed }).toEqual({ l, printed: lineFigures(l, false) })
    }
  })

  it('a kind no form computes (a till\'s storno, a payment\'s receipt) shows what it stores, as its page does', () => {
    expect(documentLineFigures({ quantity: 5, unitPrice: 0.7158, taxRate: 20, taxAmount: 0.72, lineTotal: 4.3 }, { type: 'cash_storno' }))
      .toEqual({ net: 3.58, gross: 4.3 })
    expect(documentLineFigures({ lineTotal: 12 }, { type: 'payment_receipt' })).toEqual({ net: 12, gross: 12 })
  })
})
