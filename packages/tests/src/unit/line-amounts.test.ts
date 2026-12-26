import { describe, it, expect } from 'bun:test'
import { cashSaleLineAmounts, documentLineAmounts, documentLineFigures, lineAmounts, lineFigures, lineHasDiscount } from 'config/line-amounts'
import { computePosTotals, fullPrecision, roundMoney } from 'config/pos-totals'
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

  it('a line keeps its full precision, with a discount of 0 or none (#1368)', () => {
    // 27 × 50.0625 at 20 %: the discount-aware sum's float says 1622.025 and the plain product's 1622.0249…, and one
    // rounded to the cent up and the other down. At full precision both are 1622.025, and only a display rounds it.
    const line = { quantity: 27, unitPrice: 50.0625, taxRate: 20 }
    expect(cashSaleLineAmounts(line)).toEqual({ taxAmount: 270.3375, lineTotal: 1622.025 })
    expect(cashSaleLineAmounts({ ...line, discount: 0 })).toEqual({ taxAmount: 270.3375, lineTotal: 1622.025 })
    expect(buildPayloadLines([{ productId: 'p', ...line }], DOCUMENT_CONFIGS.cash_sale)[0]).toMatchObject({ taxAmount: 270.3375, lineTotal: 1622.025 })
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

describe('a line keeps its full precision, and only a display rounds it (owner, 2026-12-18, #1368)', () => {
  // regal-sf CS-2026-00140: 1 × 20.513 at 20 %, stored by the till as 20.513 + 4.10 = 24.61 under a total of 24.62.
  const stored = { quantity: 1, unitPrice: 20.513, taxRate: 20, discount: 0, taxAmount: 4.1, lineTotal: 24.61 }

  it('a sale stored rounded before reads at what its terms are worth, so its page shows 24.62 as its total does', () => {
    expect(documentLineAmounts(stored, { type: 'cash_sale' })).toEqual({ net: 20.513, tax: 4.1026, gross: 24.6156 })
    expect(documentLineFigures(stored, { type: 'cash_sale' })).toEqual({ net: 20.51, gross: 24.62 })
    expect(computePosTotals([stored]).total).toBe(24.62)
  })

  it('a kind no form computes keeps what it stores, unrounded', () => {
    expect(documentLineAmounts({ quantity: 1, taxRate: 20, taxAmount: 0.71666, lineTotal: 4.3 }, { type: 'cash_storno' })).toEqual({ net: 3.58334, tax: 0.71666, gross: 4.3 })
  })

  it('no binary noise: the decimal value stands', () => {
    expect(fullPrecision(3 * 0.1 * 1.2)).toBe(0.36)
    expect(fullPrecision(27 * 50.0625 * 1.2)).toBe(1622.025)
    expect(fullPrecision(-0.1 - 0.2)).toBe(-0.3)
    expect(fullPrecision(NaN)).toBe(0)
  })

  it('money to the cent is half away from zero, where toFixed rounded a binary half down', () => {
    expect(+(24.615).toFixed(2)).toBe(24.61)
    expect(roundMoney(24.615)).toBe(24.62)
    expect(roundMoney(-24.615)).toBe(-24.62)
    expect(roundMoney(1.005)).toBe(1.01)
    expect(Object.is(roundMoney(-0.001), 0)).toBe(true)
  })
})
