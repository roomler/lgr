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

type Row = [quantity: number, unit_price: number, total: number]
/** One line, `Болт М10`, under a head and over a foot: is it flagged? */
const flagged = (head: string, row: string, [quantity, unit_price, total]: Row, description = 'Болт М10', vat_rate?: number, foot = '') =>
  judge([{ description, quantity, unit_price, total, vat_rate }], {}, `${head}\n${row}\n${foot}`).length > 0

describe('a right line whose text says why (#1530, the review)', () => {
  const right: Array<[string, string, string, Row, string?]> = [
    ['PlusMinus’s own „ТО"', 'No Име Кол. Цена ТО Стойност', '1 Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['„ТО %" before the price', 'No Име Кол. ТО % Цена Стойност', '1 Болт М10 10 15 10.00 85.00', [10, 10, 85]],
    ['„Рабат"', 'Име Кол Ед. цена Рабат Стойност', 'Болт М10 4 25.00 12.5 87.50', [4, 25, 87.5]],
    ['„Намал."', 'Име Кол Цена Намал. ДДС% Стойност', 'Болт М10 4 25.00 20 20 80.00', [4, 25, 80]],
    ['a head over two rows', 'Име          Кол   Цена            Стойност\n                          Отст.%', 'Болт М10      10   10.00    10     90.00', [10, 10, 90]],
    ['two discounts, one after the other', 'Име Кол Цена ТО Отст.% Стойност', 'Болт М10 10 10.00 10 5 85.50', [10, 10, 85.5]],
    ['the discount as an amount per piece', 'Име Кол Цена Отстъпка Стойност', 'Болт М10 10 10.00 1.50 85.00', [10, 10, 85]],
    ['a discounted price', 'Име Кол Цена Цена с отст. Стойност', 'Болт М10 7 10.00 8.33 58.31', [7, 10, 58.31]],
    ['„Цена с ТО"', 'Име Кол Цена Цена с ТО Стойност', 'Болт М10 7 10.00 8.33 58.31', [7, 10, 58.31]],
    ['the percent sign on the row', 'Име', 'Болт М10 10 бр 10.00 10% 90.00', [10, 10, 90]],
    ['a row over two text lines, the figures under the name', 'Име Кол Цена Отст.% Стойност', 'Болт М10\n10 10.00 10 90.00', [10, 10, 90]],
    ['a name that goes on under its figures', 'Име Кол Цена Отст.% Стойност', 'Болт М10 10 10.00 10 90.00\nпоцинкован клас 8.8', [10, 10, 90], 'Болт М10 поцинкован клас 8.8'],
    ['the discount on a row under the line', 'Име Кол Цена Стойност', 'Болт М10 10 10.00 90.00\n  отстъпка 10%', [10, 10, 90]],
    ['a price per hundred, by its head', 'Име Кол Цена за 100 бр Стойност', 'Болт М10 250 4.00 10.00', [250, 4, 10]],
    ['a price per hundred, on the row', 'Име Кол Цена Стойност', 'Болт М10 250 4.00/100 10.00', [250, 4, 10]],
    ['a price per pack', 'Име Кол Цена Стойност', 'Болт М10 оп. 50 200 5.00 20.00', [200, 5, 20], 'Болт М10 оп. 50'],
    ['a price with VAT', 'Име Кол Цена с ДДС Стойност без ДДС', 'Болт М10 5 12.00 50.00', [5, 12, 50]],
    ['both prices, the one with VAT read', 'Име Кол Цена Цена с ДДС Стойност', 'Болт М10 5 10.00 12.00 50.00', [5, 12, 50]],
    ['a decimal comma', 'Име Кол Цена Отст.% Стойност', 'Болт М10 4 12,50 10 45,00', [4, 12.5, 45]],
    ['a price in thousands, printed to four decimals', 'Име Кол Цена Стойност', 'Болт М10 2 1 100.0055 10% 1 980.01', [2, 1100.0055, 1980.01]],
    ['the price before the quantity', 'Име Цена Кол Отст.% Стойност', 'Болт М10 12.00 10 10 108.00', [10, 12, 108]],
    ['the discount between the price and the quantity', 'Име Цена Отст.% Кол Стойност', 'Болт М10 10.00 10 10.00 90.00', [10, 10, 90]],
    ['a discount that equals the price it stands before', 'Име Кол Отст.% Цена Стойност', 'Болт М10 4 10.00 10.00 36.00', [4, 10, 36]],
    ['a name that ends with a word of the row’s end', 'Име', 'Болт цинк 4 10.00 10% 36.00 EUR', [4, 10, 36], 'Болт цинк EUR'],
    ['a name that goes on before the rest of the figures', 'Име Кол Цена Отст.% Стойност', 'Болт М10 4 10.00\nпоцинкован 10 36.00', [4, 10, 36], 'Болт М10 поцинкован'],
    ['a third, printed 33.33', 'Име Кол Цена Отст.% Стойност', 'Болт М10 1 1000.00 33.33 666.67', [1, 1000, 666.67]],
    ['the discount as an amount for the line', 'Име Кол Цена Отстъпка Стойност', 'Болт М10 4 50.00 30.00 170.00', [4, 50, 170]],
    ['a discount that equals the VAT rate, the rate after the value', 'Име Кол Цена Отст.% Стойност ДДС%', 'Болт М10 4 25.00 20 80.00 20', [4, 25, 80]],
    ['a discount that equals the VAT rate, the rate first', 'Име ДДС% Кол Цена Отст.% Стойност', 'Болт М10 20 4 25.00 20 80.00', [4, 25, 80]],
    ['a discount that equals a VAT rate no column names', 'Име Кол Цена Отст.% Стойност', 'Болт М10 4 25.00 20 80.00', [4, 25, 80]],
    ['two discounts, added up', 'Име Кол Цена ТО Отст.% Стойност', 'Болт М10 10 10.00 10 5 85.00', [10, 10, 85]],
    ['packs counted, the price of a piece', 'Име Кол Цена Стойност', 'Болт М10 оп. 50 4 0.10 20.00', [4, 0.1, 20], 'Болт М10 оп. 50'],
    ['a price per pack, „50бр/оп"', 'Име Кол Цена Стойност', 'Болт М10 50бр/оп 200 5.00 20.00', [200, 5, 20], 'Болт М10 50бр/оп'],
    ['„Общо" as the value’s head', 'Име Кол Цена Отст.% Общо', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['„Ст-ст"', 'Име Кол Цена Отст. Ст-ст', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['„Disc %"', 'Item Qty Price Disc % Amount', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['„E-Preis, G-Preis"', 'Artikel Menge E-Preis Rabatt G-Preis', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['„Einzelpreis, Gesamtpreis"', 'Artikel Menge Einzelpreis Rabatt Gesamtpreis', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['„Einzelpreis, Gesamt"', 'Artikel Menge Einzelpreis Rabatt % Gesamt', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['the quantity before the name', 'Кол Име Цена Стойност', '4 Болт М10 25.00 10% 90.00', [4, 25, 90]],
  ]
  for (const [name, head, row, figures, description] of right) {
    it(name, () => expect(flagged(head, row, figures, description)).toBe(false))
  }

  it('prices with VAT on every line of three, though no head says so', () => {
    const line = (quantity: number, unit_price: number, total: number) => ({ description: 'Болт', quantity, unit_price, total })
    expect(judge([line(5, 12, 50), line(1, 2.4, 2), line(3, 6, 15)])).toEqual([])
    expect(judge([line(5, 12, 50), line(1, 2.4, 2), line(3, 6, 18)])).toHaveLength(2)
  })

  it('transport below the lines, an advance before the VAT and after it', () => {
    const one = [{ description: 'Болт', quantity: 10, unit_price: 10, total: 100 }]
    expect(judge(one, { net_total: 115, vat_total: 23, gross_total: 138 }, 'Транспорт 15.00')).toEqual([])
    expect(judge(one, { net_total: 105, vat_total: 21, gross_total: 126 }, 'Рабат 10% 10.00\nДоставка 15.00')).toEqual([])
    expect(judge(one, { net_total: 60, vat_total: 12, gross_total: 72 }, 'Приспаднат аванс 40.00')).toEqual([])
    expect(judge(one, { net_total: 100, vat_total: 20, gross_total: 70 }, 'Приспаднат аванс 50.00')).toEqual([])
    expect(judge(one, { net_total: 115, vat_total: 23, gross_total: 138 }, 'Екотакса 15.00')).toEqual([])
    for (const text of ['Транспорт 15 лв.', 'Транспорт: 15 €', 'Доставка 15 EUR']) expect({ text, found: judge(one, { net_total: 115, vat_total: 23, gross_total: 138 }, text) }).toEqual({ text, found: [] })
    // The same gaps with another amount after the word, or a date.
    expect(judge(one, { net_total: 115, vat_total: 23, gross_total: 138 }, 'Транспорт 12.00')).toHaveLength(1)
    expect(judge(one, { net_total: 115, vat_total: 23, gross_total: 138 }, 'Дата на доставка: 15.12.2026')).toHaveLength(1)
    expect(judge(one, { net_total: 100, vat_total: 20, gross_total: 70 }, 'Аванс 0.00')).toHaveLength(1)
  })
})

describe('a stray number hides nothing (#1530, the review)', () => {
  const wrong: Array<[string, string, string, Row, string?]> = [
    ['the 10 of М10, the word elsewhere', 'Име Кол Цена Стойност', 'Болт М10 10 10.00 90.00', [10, 10, 90]],
    ['the 10 of М10 under a discount head', 'Име Кол Цена Отст.% Стойност', 'Болт М10 10 10.00 0.00 90.00', [10, 10, 90]],
    ['the 10 of М10 the reader left out', 'Име Кол Цена Отст.% Стойност', 'Болт М10 10 10.00 90.00', [10, 10, 90], 'Болт'],
    ['the number of the line', 'No Име Кол Цена Отст.% Стойност', '20 Болт М10 10 10.00 80.00', [10, 10, 80]],
    ['the VAT rate', 'Име Кол Цена Отст.% ДДС% Стойност', 'Болт М10 10 10.00 20 80.00', [10, 10, 80]],
    ['the VAT rate with its sign', 'Име Кол Цена Стойност', 'Болт М10 10 10.00 20% 80.00', [10, 10, 80]],
    ['a number out of the discount’s place', 'Име Кол Цена Отст.% Стойност Код', 'Болт М10 10 10.00 90.00 10', [10, 10, 90]],
    ['a quantity the text does not print', 'Име Кол Цена Отст.% Стойност', 'Болт М10 9 10.00 10 90.00', [10, 10, 90]],
    ['a hundredfold price nobody states', 'Име Кол Цена Стойност', 'Болт М10 250 4.00 10.00', [250, 4, 10]],
    ['the 10 of М10 where the discount comes first', 'Име Отст.% Кол Цена Стойност', 'Болт М10 10 10.00 90.00', [10, 10, 90], 'Болт'],
    ['a quantity printed only after the price', 'Име Кол Цена Отст.% Код Стойност', 'Болт М10 9 10.00 10 10 90.00', [10, 10, 90]],
    ['a row of another product with the same number in its name', 'Име', 'Гайка 8 10 10.00 10% 90.00', [10, 10, 90], 'Винт 8'],
    ['a value that is only the number of the line', 'Име', '90 Болт М10 10 10.00 10%', [10, 10, 90]],
    ['a price that is only the number of the line', 'Име', '12 Болт М10 10 10% 108.00', [10, 12, 108]],
    ['a discount of 0.00 beside a value that misses by cents', 'Име Кол Цена Отст.% Стойност', 'Болт М10 1 1000.00 0.00 1000.04', [1, 1000, 1000.04]],
    ['a percent is not an amount', 'Име Кол Цена Отстъпка Стойност', 'Болт М10 4 50.00 10.00% 190.00', [4, 50, 190]],
    ['one discount is not two', 'Име Кол Цена ТО Отст.% Стойност', 'Болт М10 10 10.00 10 81.00', [10, 10, 81]],
    ['a price per hundred on a row of another quantity', 'Име Кол Цена Стойност', 'Болт М10 240 4.00/100 10.00 250', [250, 4, 10]],
    ['a text without line breaks', `Име Кол Цена Отст.% Стойност\n${'описание '.repeat(120)}`, 'Болт М10 10 10.00 10% 90.00'.padStart(1100), [10, 10, 90]],
    ['words of three rows, which are not one head', 'Отстъпка по договор\nЦена\nСтойност', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['a row of figures that holds the words of a head', 'Име Кол Цена Стойност\nЕтикет цена отстъпка сума 3 1.00 3.00', 'Болт М10 10 10.00 10 90.00', [10, 10, 90]],
    ['a quantity read 6 for 5 beside both prices', 'Име Кол Цена Цена с ДДС Стойност', 'Болт М10 6 10.00 12.00 50.00', [6, 10, 50]],
  ]
  for (const [name, head, row, figures, description] of wrong) {
    it(name, () => expect(flagged(head, row, figures, description, undefined, 'Отстъпка 0.00')).toBe(true))
  }

  it('a price with VAT under a head with a VAT column: judged, not given up', () => {
    const text = 'Име Кол Цена с ДДС ДДС% Стойност\nБолт М10 6 12.00 20 50.00'
    expect(judge([{ description: 'Болт М10', quantity: 6, unit_price: 12, total: 50 }], {}, text).map(m => m.figure)).toEqual(['line'])
  })

  it('a value of the other sign is no discount', () => {
    expect(judge([{ description: 'Болт М10', quantity: 10, unit_price: 10, total: -90 }], {}, 'Болт М10 10 10.00 10% -90.00').map(m => m.figure)).toEqual(['line'])
  })

  it('a line off by its VAT where another is not', () => {
    const line = (quantity: number, unit_price: number, total: number) => ({ description: 'Болт', quantity, unit_price, total })
    expect(judge([line(5, 12, 50), line(1, 2.4, 2), line(3, 6, 15), line(2, 5, 10)]).map(m => m.line)).toEqual([1, 2, 3])
  })

  it('a price printed to four decimals is that exact: 3000 × 0.0213 is not 70', () => {
    expect(flagged('Име Кол Цена Стойност', 'Болт М10 3000 0.0213 70.00', [3000, 0.0213, 70])).toBe(true)
  })

  it('a sum: only an amount after its own word, written as money, or a percent', () => {
    const one = [{ description: 'Болт', quantity: 10, unit_price: 20, total: 200 }]
    const off = (net_total: number, text: string) => judge(one, { net_total, vat_total: r2(net_total * 0.2), gross_total: r2(net_total * 1.2) }, text).map(m => m.figure)
    expect(off(180, 'Отстъпка 10%')).toEqual([])
    for (const text of ['Код 20.00', 'Отстъпка по договор 20', 'ако то 20.00', 'ТОК 20.00', '20.00 отстъпка']) expect({ text, found: off(180, text) }).toEqual({ text, found: ['net'] })
    for (const text of ['Транспорт 15', 'Общо 15.00 транспорт 12.00']) expect({ text, found: off(215, text) }).toEqual({ text, found: ['net'] })
  })

  it('a dropped line whose name holds a word for a charge: its row is a row of the table (#1530, the second review)', () => {
    const kept = [{ description: 'Болт', quantity: 10, unit_price: 10, total: 100 }]
    const found = (text: string) => judge(kept, { net_total: 115, vat_total: 23, gross_total: 138 }, text).map(m => m.figure)
    for (const name of ['Кутия опаковка', 'Куриерски плик', 'Транспортна лента']) {
      expect({ name, found: found(`Болт 10 10.00 100.00\n${name} 1 15.00 15.00`) }).toEqual({ name, found: ['net'] })
      expect({ name, found: found(`Болт 10 10.00 100.00\n${name} 3 5.00 15.00`) }).toEqual({ name, found: ['net'] })
    }
    // The charge itself, with its rate beside it.
    expect(found('Болт 10 10.00 100.00\nТранспорт 20% 15.00')).toEqual([])
  })

  it('a sum is tried with twenty amounts of a kind, and no more', () => {
    const one = [{ description: 'Болт', quantity: 10, unit_price: 20, total: 200 }]
    const found = (n: number) => judge(one, { net_total: 180, vat_total: 36, gross_total: 216 }, [...Array.from({ length: n }, (_, i) => `Аванс ${i + 1}.07`), 'Аванс 20.00'].join('\n')).length
    expect([found(19), found(20)]).toEqual([0, 1])
  })

  it('4000 lines under a discount head: every right one passes, every misread digit is seen', () => {
    const rnd = seeded(1532)
    const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]
    let misread = 0
    for (let n = 0; n < 4000; n++) {
      const size = pick([6, 8, 10, 12, 16, 20]), q = pick([1, 5, 10, 12, 100, 250]), p = r2(0.05 + rnd() * pick([1, 20, 300]))
      const off = pick([0, 0, 5, 10, 12.5, 20, 33.33]), v = r2(q * p * (1 - off / 100))
      const head = 'No Име Кол. Цена ТО ДДС% Стойност', name = `Болт М${size} DIN 933`
      const row = (price: number) => `${1 + Math.floor(rnd() * 30)} ${name} ${q} бр ${price.toFixed(2)} ${off || ''} 20 ${v.toFixed(2)}`
      expect({ n, flagged: flagged(head, row(p), [q, p, v], name, 20) }).toEqual({ n, flagged: false })
      // One digit of the price read as another, in the text as in the draft: what a scan does.
      const digits = p.toFixed(2).split(''), at = pick(digits.flatMap((d, i) => (d === '.' ? [] : [i])))
      digits[at] = String((Number(digits[at]) + 1 + Math.floor(rnd() * 9)) % 10)
      const bad = Number(digits.join(''))
      // Within the rounding of a printed price, with the discount or without it: nothing on the paper is wrong then.
      if ([1, 1 - off / 100].some(f => Math.abs(q * bad * f - v) <= 0.02 + q * 0.005 + (off === 33.33 ? q * bad * 0.00005 : 0))) continue
      misread++
      expect({ n, q, p, bad, off, v, flagged: flagged(head, row(bad), [q, bad, v], name, 20) }).toMatchObject({ n, flagged: true })
    }
    expect(misread).toBeGreaterThan(3000)
  })
})

describe('the document’s text is read once, and a line reads only its own rows (#1530)', () => {
  /** What judging `n` lines reads: how often the text is split into rows, and how many runs of a regular expression. */
  function work(n: number, same: boolean) {
    const items: ExtractedLineItem[] = [], rows = ['No Име Кол Цена Отст.% ДДС% Стойност']
    for (let i = 1; i <= n; i++) {
      const quantity = same ? 10 : 1 + (i * 7) % 90, unit_price = same ? 10 : r2(1 + ((i * 37) % 900) / 100), total = r2(quantity * unit_price * 0.7)
      items.push({ description: `Болт М10 DIN 933 вид ${i}`, quantity, unit_price, total, vat_rate: 20 })
      rows.push(`${i} Болт М10 DIN 933 вид ${i} ${quantity} бр ${unit_price.toFixed(2)} 0.00 20 ${total.toFixed(2)}`)
    }
    const text = rows.join('\n') + '\nОтстъпка 0.00'
    const d = draftOf(items), mapped = mappedOf(d)
    const { split, matchAll } = String.prototype
    let reads = 0, runs = 0
    String.prototype.split = function (this: string, ...a: any[]) { if (String(this) === text) reads++; return (split as any).apply(this, a) } as any
    String.prototype.matchAll = function (this: string, ...a: any[]) { runs++; return (matchAll as any).apply(this, a) } as any
    try { expect(judgeInvoice(mapped, d, text)).toHaveLength(n) } finally { Object.assign(String.prototype, { split, matchAll }) }
    return { reads, runs }
  }
  for (const same of [false, true]) {
    it(`every line mismatched, ${same ? 'all of the same three figures' : 'each of its own'}: three times the lines, three times the work`, () => {
      const small = work(300, same), large = work(900, same)
      expect([small.reads, large.reads]).toEqual([1, 1])
      expect(large.runs / small.runs).toBeLessThan(3.3)
      expect(large.runs / 900).toBeLessThan(same ? 400 : 100)
    })
  }

  it('a row is read once, however many words of a discount it holds, and one without an end not at all (#1530)', () => {
    /** The characters a rule is run over, while a sum that misses is judged. */
    function read(text: string) {
      const d = draftOf([{ description: 'Болт', quantity: 10, unit_price: 20, total: 200 }], { net_total: 180, vat_total: 36, gross_total: 216 }), mapped = mappedOf(d)
      const { matchAll } = String.prototype
      let chars = 0
      String.prototype.matchAll = function (this: string, ...a: any[]) { chars += this.length; return (matchAll as any).apply(this, a) } as any
      try { judgeInvoice(mapped, d, text) } finally { Object.assign(String.prototype, { matchAll }) }
      return chars
    }
    const row = (words: number) => ('ТО 7.07 '.repeat(words)).padEnd(900, '.')
    expect(read(row(100))).toBe(read(row(1)))
    expect(read('ТО 7.07 описание на стока '.repeat(8000))).toBeLessThan(1000)
    // The row under a line: „оп." and spaces without an end.
    const line = [{ description: 'Болт М10', quantity: 10, unit_price: 10, total: 90 }]
    const started = performance.now()
    expect(judge(line, {}, `Болт М10 10 10.00 90.00\nоп.${' '.repeat(80_000)}1`)).toHaveLength(1)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('a document that adds up does not read its text at all', () => {
    const d = draftOf([{ description: 'Болт', quantity: 2, unit_price: 5, total: 10 }])
    const text = { split: () => { throw new Error('read') } } as any
    expect(judgeInvoice(mappedOf(d), d, text)).toEqual([])
  })

  it('the n-th of many lines alike stands on the n-th such row, also in a second copy of the page', () => {
    const page = Array.from({ length: 40 }, (_, i) => `${i + 1} Болт вид${i} 10 10.00 ${i === 30 ? '0' : '10'} 90.00`)
    const text = ['No Име Кол Цена Отст.% Стойност', ...page, 'Копие', ...page].join('\n')
    const own = (i: number) => ({ description: `вид${i}`, quantity: 10, unit_price: 10, total: 90 })
    expect(judge(page.map((_, i) => own(i)), {}, text).map(m => m.line)).toEqual([31])
  })
})

describe('a document that cannot be judged says so (#1530)', () => {
  const d = draftOf([{ description: 'Болт', quantity: 1, unit_price: 5, total: 5 }])
  const unchecked = [{ figure: 'unchecked' }] as any

  it('no text is no reason: the figures are judged without it', () => {
    const wrong = draftOf([{ description: 'Болт', quantity: 2, unit_price: 5, total: 5 }])
    expect(judgeInvoice(mappedOf(wrong), wrong, null).map(m => m.figure)).toEqual(['line'])
    expect(judgeStockNote({ ...d, extraction: { ...d.extraction, net_total: 9 } }, null).map(m => m.figure)).toEqual(['net'])
    expect(judgeStored({ mapped: { ...mappedOf(d), subtotal: 9 } }, null).map(m => m.figure)).toContain('net')
  })

  it('a throw in any of the three', () => {
    const broken = { ...d, extraction: { ...d.extraction, line_items: [null as any], net_total: 5 } }
    expect(judgeInvoice(mappedOf(d), broken)).toEqual(unchecked)
    expect(judgeStockNote(broken)).toEqual(unchecked)
    expect(judgeStored({ mapped: mappedOf(d), validation: { status: 'needs_review', checks: [null as any] } })).toEqual(unchecked)
  })

  it('a figure that is a word is not checked; the one beside it is', () => {
    const words = draftOf([{ description: 'Болт', quantity: 'две' as any, unit_price: 5, total: 10 }, { description: 'Гайка', quantity: 2, unit_price: 5, total: 90 }])
    expect(judgeInvoice({ ...mappedOf(d), lines: [] }, words).map(m => [m.figure, m.line])).toEqual([['line', 2], ['unchecked', undefined]])
  })
})

describe('what the sum of the lines may miss by (#1530)', () => {
  it('a line without a name is no line: it is neither judged nor counted', () => {
    expect(judge([{ description: ' ', quantity: 2, unit_price: 5, total: 90 }, { description: 'Гайка', quantity: 2, unit_price: 5, total: 70 }]).map(m => [m.figure, m.line])).toEqual([['line', 1]])
  })

  it('five cents and half a cent a line; a value the document does not print carries its rounded price', () => {
    const one = (net_total: number) => judge([{ description: 'Болт', quantity: 12, unit_price: 3.5, total: 42 }], { net_total }).map(m => m.figure)
    expect([one(42.05), one(42.06)]).toEqual([[], ['net']])
    const totals = { net_total: 64, vat_total: 12.8, gross_total: 76.8 }
    const figures = (total: number | undefined, engine: string) => {
      const d = { ...draftOf([{ description: 'Гайка', quantity: 3000, unit_price: 0.0213, total }], totals), engine }
      return judgeInvoice(mappedOf(d), d).map(m => m.figure)
    }
    expect([figures(63.9, 'deterministic'), figures(undefined, 'test'), figures(63.9, 'test')]).toEqual([[], [], ['net']])
  })

  it('two VAT rates under one discount: spread over both, or on one alone', () => {
    const items = [{ description: 'Болт', quantity: 1, unit_price: 100, total: 100, vat_rate: 20 }, { description: 'Книга', quantity: 1, unit_price: 100, total: 100, vat_rate: 9 }]
    const vat = (vat_total: number) => judge(items, { net_total: 180, vat_total, gross_total: r2(180 + vat_total) }, 'Отстъпка 10% 20.00').map(m => m.figure)
    expect([vat(26.1), vat(25), vat(20.1)]).toEqual([[], [], ['vat']])
  })

  it('a stock note: a discount its text states, and one the layout parser took', () => {
    const d = draftOf([{ description: 'Болт', quantity: 12, unit_price: 3.5, total: 42 }], { net_total: 37.8 })
    expect(judgeStockNote(d).map(m => m.figure)).toEqual(['net'])
    expect(judgeStockNote(d, 'Отстъпка 10%')).toEqual([])
    expect(judgeStockNote({ ...d, engine: 'deterministic' })).toEqual([])
  })
})

describe('a document that charges no VAT, and one read before #918', () => {
  const lines = [{ description: 'Болт', quantity: 10, unit_price: 10, total: 100 }]
  const noVat = [{ figure: 'noVat', expected: 20, stated: 0, rate: 20 }]

  it('keeps the flag, in its own words: the lines would be stored with VAT', () => {
    expect(judge(lines, { net_total: 100, vat_total: 0, gross_total: 100 })).toEqual(noVat as any)
    expect(judge(lines, { net_total: 100, gross_total: 100 })).toEqual(noVat as any)
    expect(judge([{ ...lines[0], vat_rate: 0 }], { net_total: 100, vat_total: 0, gross_total: 100 })).toEqual([])
    // A VAT that is printed, or that the total holds, is charged: a figure is misread.
    expect(judge(lines, { net_total: 100, vat_total: 0, gross_total: 120 }).map(m => m.figure)).toEqual(['vat', 'total'])
    expect(judge(lines, { net_total: 100, vat_total: 20, gross_total: 100 }).map(m => m.figure)).toEqual(['total'])
  })

  it('a stored mapping whose lineTotal is the net is judged by its net, and one that is neither by nothing', () => {
    const m = mappedOf(draftOf([...lines, { description: 'Гайка', quantity: 1, unit_price: 50, total: 50, vat_rate: 9 }], { net_total: 150, vat_total: 24.5, gross_total: 174.5 }))
    const before918 = { ...m, lines: m.lines.map(l => ({ ...l, lineTotal: r2(l.lineTotal - l.taxAmount) })) }
    expect(judgeStored({ mapped: m })).toEqual([])
    expect(judgeStored({ mapped: before918 })).toEqual([])
    expect(judgeStored({ mapped: { ...before918, subtotal: 190 } }).map(x => x.figure)).toContain('net')
    expect(judgeStored({ mapped: { ...m, subtotal: 190, lines: [m.lines[0], before918.lines[1]] } })).toEqual([])
  })

  it('a credit note with a line of the other sign stays flagged: its lines would be stored without their signs', () => {
    const note = [{ description: 'Болт', quantity: -10, unit_price: 10, total: -100 }, { description: 'Гайка', quantity: 1, unit_price: 20, total: 20 }]
    expect(judge(note, { net_total: -80, vat_total: -16, gross_total: -96 }, '', 'credit_note').map(m => m.figure)).toEqual(['net'])
  })
})

describe('a discount the mapper guessed (#1535)', () => {
  it('is named with what the lines came to before it, and nothing else is', () => {
    const d = draftOf([{ description: 'Болт', quantity: 10, unit_price: 10, total: 100 }], { net_total: 95, vat_total: 19, gross_total: 114 })
    const mapped = { ...mappedOf(d), guessedDiscount: { percent: 5, amount: 5 } }
    // As the mapper leaves the line: reduced to the net.
    Object.assign(mapped.lines[0], { unitPrice: 9.5, taxAmount: 19, lineTotal: 114 })
    expect(judgeInvoice(mapped, d, '')).toEqual([{ figure: 'guessedDiscount', expected: 100, stated: 95, rate: 5 }])
    expect(judgeInvoice({ ...mapped, guessedDiscount: undefined } as any, d, '')).toEqual([])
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
