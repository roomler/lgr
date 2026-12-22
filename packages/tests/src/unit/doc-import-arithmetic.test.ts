import { describe, expect, it } from 'bun:test'
import { judgeInvoice, judgeStockNote, judgeStored } from 'services/biz/doc-import/arithmetic'
import type { DraftResult, ExtractedLineItem, MappedInvoice } from 'services/biz/doc-import/types'

/**
 * #1530. Two halves: a correct document is never flagged, however its supplier rounds, and a wrong figure
 * is, with its place and its size. `mapped` is built as `map-invoice.ts` builds it.
 */
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
type Totals = { net_total?: number | null; vat_total?: number | null; gross_total?: number | null }

function draftOf(line_items: ExtractedLineItem[], totals: Totals = {}): DraftResult {
  return { extraction: { supplier: {}, customer: {}, line_items, ...totals }, validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test' }
}
function mappedOf(d: DraftResult, type = 'invoice'): MappedInvoice {
  const abs = type === 'invoice' ? (n: number) => n : Math.abs
  const e = d.extraction
  const lines = e.line_items.map((l) => {
    const net = l.total ?? r2((l.quantity ?? 0) * (l.unit_price ?? 0))
    const taxRate = l.vat_rate ?? 20
    const tax = r2((net * taxRate) / 100)
    return { description: l.description, quantity: abs(l.quantity ?? 0), unit: 'бр', unitPrice: abs(l.unit_price ?? 0), discount: 0, taxRate, taxAmount: abs(tax), lineTotal: abs(r2(net + tax)) }
  })
  const subtotal = abs(e.net_total ?? r2(lines.reduce((s, l) => s + l.lineTotal - l.taxAmount, 0)))
  const taxTotal = abs(e.vat_total ?? r2(lines.reduce((s, l) => s + l.taxAmount, 0)))
  return { type, direction: 'incoming', currency: 'EUR', exchangeRate: 1, lines, subtotal, taxTotal, total: abs(e.gross_total ?? r2(subtotal + taxTotal)), tags: [] }
}
const judge = (items: ExtractedLineItem[], totals: Totals = {}, text = '', type = 'invoice') => {
  const d = draftOf(items, totals)
  return judgeInvoice(mappedOf(d, type), d, text)
}

/** A repeatable random number in [0, 1). */
function seeded(seed: number) {
  let a = seed
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

describe('a correct document is not flagged', () => {
  it('3000 correct invoices, by every way a supplier rounds', () => {
    const rnd = seeded(1530)
    const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]
    let lines = 0
    for (let n = 0; n < 3000; n++) {
      const printed = pick([2, 2, 3, 4]), vatPerLine = rnd() < 0.5, sumRounded = rnd() < 0.5
      const sign = pick([1, 1, 1, -1]), type = sign < 0 ? 'credit_note' : 'invoice'
      const items: ExtractedLineItem[] = []
      const exact: Array<{ net: number; rate: number }> = []
      for (let i = pick([1, 2, 5, 20, 120]); i > 0; i--) {
        const quantity = sign * pick([1, 3, 12, 1000, 3000, 0.375, 17.5])
        const price = rnd() * pick([0.05, 2, 60, 900])          // the supplier's own, unrounded
        const rate = pick([20, 20, 20, 9, 0])
        const net = quantity * price
        exact.push({ net, rate })
        items.push({ description: `Артикул ${i}`, quantity, unit_price: Number(price.toFixed(printed)), vat_rate: rate, total: r2(net) })
      }
      lines += items.length
      const net_total = r2(sumRounded ? items.reduce((s, l) => s + l.total!, 0) : exact.reduce((s, l) => s + l.net, 0))
      const vat_total = r2(vatPerLine ? items.reduce((s, l) => s + r2((l.total! * l.vat_rate!) / 100), 0) : exact.reduce((s, l) => s + (l.net * l.rate) / 100, 0))
      // An invoice of 120 unrounded lines may miss its printed sum by more than a cent, by the sums alone.
      const found = judge(items, { net_total, vat_total, gross_total: r2(net_total + vat_total) }, '', type)
      expect({ n, found }).toEqual({ n, found: [] })
    }
    expect(lines).toBeGreaterThan(50_000)
  })

  it('a price printed rounded: 3000 × 0.0213 = 64.00, and 1000 × 0.01 = 7.70', () => {
    expect(judge([{ description: 'Гайка', quantity: 3000, unit_price: 0.0213, total: 64 }], { net_total: 64, vat_total: 12.8, gross_total: 76.8 })).toEqual([])
    expect(judge([{ description: 'Шайба', quantity: 1000, unit_price: 0.01, total: 7.7 }])).toEqual([])
  })

  it('a discount the document states, on a line and on the whole', () => {
    const text = ['No Име Кол Цена Отст.% Стойност', '1 Болт М10 10 10.00 10 90.00', '2 Гайка 2 1 000.00 5 1 900.00'].join('\n')
    expect(judge([
      { description: 'Болт М10', quantity: 10, unit_price: 10, total: 90 },
      { description: 'Гайка', quantity: 2, unit_price: 1000, total: 1900 },
    ], { net_total: 1990, vat_total: 398, gross_total: 2388 }, text)).toEqual([])
    const one = [{ description: 'Болт', quantity: 10, unit_price: 10, total: 100 }]
    const totals = { net_total: 95, vat_total: 19, gross_total: 114 }
    expect(judge(one, totals, 'Сума 100.00\nТърговска отстъпка 5% 5.00\nДанъчна основа 95.00')).toEqual([])
    expect(judge(one, totals).map(m => m.figure)).toEqual(['net'])     // nothing states it: a wrong figure
  })

  it('a document without prices, and a stock note without a value on some line', () => {
    expect(judge([{ description: 'Болт', quantity: 100 }, { description: 'Гайка', quantity: 5 }])).toEqual([])
    expect(judgeStockNote(draftOf([{ description: 'Болт', quantity: 100 }]))).toEqual([])
    expect(judgeStockNote(draftOf([{ description: 'Болт', quantity: 1, total: 5 }, { description: 'Гайка', quantity: 5 }], { net_total: 9 }))).toEqual([])
  })
})

describe('a figure that does not fit is named, with its size', () => {
  const good = { description: 'Болт', quantity: 12, unit_price: 3.5, total: 42 }

  it('a misread quantity', () => {
    expect(judge([good, { description: 'Гайка М12', quantity: 40, unit_price: 0.25, total: 100 }], { net_total: 142, vat_total: 28.4, gross_total: 170.4 }))
      .toEqual([{ figure: 'line', line: 2, text: 'Гайка М12', quantity: 40, unitPrice: 0.25, expected: 10, stated: 100 }])
  })

  it('a quantity that equals the missing percent is not a discount', () => {
    const text = 'Име Кол Цена Отстъпка Стойност\nБолт 10 10.00 90.00'
    expect(judge([{ description: 'Болт', quantity: 10, unit_price: 10, total: 90 }], {}, text)).toHaveLength(1)
  })

  it('a net, a VAT and a total, one finding each', () => {
    expect(judge([good], { net_total: 47, vat_total: 9.4, gross_total: 56.4 })).toEqual([{ figure: 'net', expected: 42, stated: 47 }])
    expect(judge([good], { net_total: 42, vat_total: 3.4, gross_total: 45.4 })).toEqual([{ figure: 'vat', expected: 8.4, stated: 3.4 }])
    expect(judge([good], { net_total: 42, vat_total: 8.4, gross_total: 60.4 })).toEqual([{ figure: 'total', expected: 50.4, stated: 60.4 }])
  })

  it('a credit note, by its size and not its sign', () => {
    const note = (total: number) => judge([{ description: 'Болт', quantity: -2, unit_price: 10, total }], { net_total: total, vat_total: r2(total * 0.2), gross_total: r2(total * 1.2) }, '', 'credit_note')
    expect(note(-20)).toEqual([])
    expect(note(-26)).toMatchObject([{ figure: 'line', expected: 20, stated: 26 }])
  })

  it('a stock note whose lines miss its foot', () => {
    expect(judgeStockNote(draftOf([{ ...good }], { net_total: 24 }))).toEqual([{ figure: 'net', expected: 42, stated: 24 }])
  })

  it('a document analysed before the verdict was kept: its line from the reader’s check, its sums from its mapping', () => {
    const d = draftOf([good], { net_total: 47, vat_total: 9.4, gross_total: 56.4 })
    const stored = {
      mapped: mappedOf(d), diagnostics: { perLine: [{ sourceText: 'Болт' }] },
      validation: { status: 'needs_review' as const, checks: [
        { check: 'line_1_arithmetic', status: 'fail' as const, details: '3 × 10 = 30.0000 ≠ 50' },
        { check: 'line_2_arithmetic', status: 'fail' as const, details: '3000 × 0.0213 = 63.9000 ≠ 64' },   // rounding only
      ] },
    }
    expect(judgeStored(stored)).toEqual([
      { figure: 'line', line: 1, text: 'Болт', quantity: 3, unitPrice: 10, expected: 30, stated: 50 },
      { figure: 'net', expected: 42, stated: 47 },
    ])
    expect(judgeStored({ ...stored, draftSource: 'parsed' })).toEqual([])
  })
})
