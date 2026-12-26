import { describe, it, expect } from 'bun:test'
import { documentRoundsLines, lineRoundingOf, ruleOfTotal } from 'config/line-rounding'
import { documentLineFigures, lineAmounts } from 'config/line-amounts'
import { computePosTotals, lineNet, roundMoney, tillTotals } from 'config/pos-totals'
import { invoiceTotalsOf, withLineAmounts } from 'services/biz/document-amounts'
import { buildPayload, computeTotals, noteFromInvoice } from '../../../web/src/modules/invoicing/composables/document-form/document-payload'
import { DOCUMENT_CONFIGS } from '../../../web/src/modules/invoicing/composables/document-form/configs'
import { tillSaleBody } from '../../../web/src/modules/invoicing/pos/till-sale'

/**
 * #1537 (owner, 2026-12-22): where the org rounds its lines, quantity × price is to the cent, the net is the sum of the
 * rounded lines, and the VAT is that sum's, rounded. The owner's example: three lines of 1 × 1.2143 at 20 %.
 */
const three = () => Array.from({ length: 3 }, (_, i) => ({ productId: `p${i}`, description: `Артикул ${i}`, quantity: 1, unit: 'бр.', unitPrice: 1.2143, taxRate: 20 }))
const ROUNDED = { subtotal: 3.63, discountTotal: 0, taxTotal: 0.73, total: 4.36 }
const PLAIN = { subtotal: 3.64, discountTotal: 0, taxTotal: 0.73, total: 4.37 }

describe('the rule (#1537)', () => {
  it('an org that never set it, and a document from before it, do not round', () => {
    for (const org of [null, undefined, {}, { settings: {} }, { settings: { invoicing: null } }, { settings: { invoicing: { roundLines: 'true' } } }]) expect(lineRoundingOf(org as any)).toBe(false)
    expect(lineRoundingOf({ settings: { invoicing: { roundLines: true } } })).toBe(true)
    expect([documentRoundsLines(null), documentRoundsLines({}), documentRoundsLines({ roundsLines: true })]).toEqual([false, false, true])
  })

  it('a total tells which rule its sender used', () => {
    const by = (rounds: boolean) => (rounds ? 4.36 : 4.37)
    expect(ruleOfTotal(true, undefined, by, false)).toBe(true)
    expect(ruleOfTotal(true, 4.36, by, false)).toBe(true)
    expect(ruleOfTotal(true, 4.37, by, false)).toBe(false)
    expect(ruleOfTotal(false, 4.36, by, false)).toBe(true)
    expect([ruleOfTotal(true, 9, by, false), ruleOfTotal(true, 9, by, true)]).toEqual([false, true])
    expect(ruleOfTotal(true, 4.36, () => 4.36, false)).toBe(true)
  })
})

describe('the arithmetic (#1537)', () => {
  it('a line\'s base and its discount are each to the cent; a minus is a plus turned round', () => {
    expect(lineNet(1, 1.2143, 0, true)).toEqual({ base: 1.21, discount: 0, net: 1.21 })
    expect(lineNet(3, 1.2143, 10, true)).toEqual({ base: 3.64, discount: 0.36, net: 3.28 })
    expect(lineNet(-3, 1.2143, 10, true)).toEqual({ base: -3.64, discount: -0.36, net: -3.28 })
    expect(lineAmounts({ quantity: 1, unitPrice: 1.2143, taxRate: 20 }, true, true)).toMatchObject({ taxable: 1.21, taxAmount: 0.242, total: 1.452 })
  })

  it('the form, the server and the till give the owner\'s example the same figures, on and off', () => {
    for (const [rounds, want] of [[true, ROUNDED], [false, PLAIN]] as const) {
      // The invoice form's screen formats its totals; what it sends is rounded.
      const sent = buildPayload({ contactId: 'c', issueDate: '2026-12-22', dueDate: '2026-12-22', currency: 'EUR', exchangeRate: 1, tags: [], lines: three() } as any, DOCUMENT_CONFIGS.invoice, rounds)
      expect(sent).toMatchObject(want)
      expect(roundMoney(computeTotals(three(), DOCUMENT_CONFIGS.invoice, rounds).total)).toBe(want.total)
      expect(invoiceTotalsOf(three(), rounds)).toMatchObject(want)
      expect(computeTotals(three(), DOCUMENT_CONFIGS.cash_sale, rounds)).toMatchObject(want)
      expect(computePosTotals(three().map(l => ({ ...l, discount: 0 })), rounds)).toEqual(want)
      const cart = three().map(l => ({ productId: l.productId, name: l.description, quantity: 1, unitPrice: l.unitPrice, taxRate: 20 }))
      expect(tillTotals(cart, rounds)).toMatchObject(want)
      expect(tillSaleBody(cart, 'cash', rounds)).toMatchObject({ ...want, payments: [{ method: 'cash', amount: want.total }] })
    }
  })

  it('the form and the server agree on any document, and its net is the sum of what its lines show', () => {
    let seed = 1537
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    for (let n = 0; n < 400; n++) {
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 12) }, (_, i) => ({
        productId: `p${i}`, description: `Артикул ${i}`, unit: 'бр.', quantity: Math.round(rnd() * 20000) / 1000 + 0.001,
        unitPrice: Math.round(rnd() * 50 * 10000) / 10000, taxRate: [0, 9, 20][Math.floor(rnd() * 3)]!, discount: [0, 0, 5, 12.5][Math.floor(rnd() * 4)]!,
      }))
      const body = buildPayload({ contactId: 'c', issueDate: '2026-12-22', dueDate: '2026-12-22', currency: 'EUR', exchangeRate: 1, tags: [], lines } as any, DOCUMENT_CONFIGS.invoice, true)
      const server = invoiceTotalsOf(lines, true)
      expect([body.subtotal, body.discountTotal, body.taxTotal, body.total]).toEqual([server.subtotal, server.discountTotal, server.taxTotal, server.total])
      expect(body.lines.map((l: any) => [l.taxAmount, l.lineTotal])).toEqual(lines.map(l => withLineAmounts(l, true)).map((l: any) => [l.taxAmount, l.lineTotal]))
      const shown = lines.reduce((s, l) => s + documentLineFigures(withLineAmounts(l, true), { type: 'invoice', roundsLines: true }).net, 0)
      expect(roundMoney(shown)).toBe(roundMoney(server.subtotal - server.discountTotal))
    }
  })

  it('a note takes its invoice\'s rule', () => {
    expect(noteFromInvoice({ lines: three(), roundsLines: true } as any, 'EUR').sourceRoundsLines).toBe(true)
    expect(noteFromInvoice({ lines: three() } as any, 'EUR').sourceRoundsLines).toBe(false)
  })
})
