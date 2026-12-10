import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { buildStockReceiptHtml, type StockReceiptData, type StockReceiptPrice } from 'reporting/pdf/stock-receipt.pdf'

/**
 * „Складова разписка" with several prices (owner, 2026-12-10: "should have option to add and sort multiple prices via
 * DDLs"). The print asks for one or more price levels, in an order; the sheet prints one price column per level, in that
 * order, each headed by the level's name.
 *
 * With ONE level it is the sheet it always was, byte for byte: price and value columns, and the „Цена:" row. With
 * several it is a price list for the shelf: one column per level and no value column, since a value per price would
 * double the money columns and push the line past the width of the page.
 */

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/** Just the text, for assertions about what the page says rather than its markup. */
function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
}

/** The texts of the line grid's heading cells, in order. */
function headings(html: string): string[] {
  const head = html.slice(html.indexOf('<thead>'), html.indexOf('</thead>'))
  return [...head.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map(m => m[1]!)
}

/** The texts of each body row's cells, in order. */
function rows(html: string): string[][] {
  const body = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'))
  return body.split('</tr>').filter(r => r.includes('<td')).map(r => [...r.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map(m => m[1]!))
}

/** The info row that names the prices: its key and its value. */
function priceRow(html: string): string {
  const info = html.slice(html.indexOf('<table class="info">'), html.indexOf('</table>', html.indexOf('<table class="info">')))
  const row = info.split('</tr>').find(r => /Цен[аи]:|Prices?:|Preise?:/.test(r)) ?? ''
  return text(row).trim()
}

const WHOLESALE: StockReceiptPrice = { kind: 'tier', tier: 'Цена на едро' }
const SELLING: StockReceiptPrice = { kind: 'selling' }
const BOOKED: StockReceiptPrice = { kind: 'booked' }

/** A bill's receipt at `prices`, each line priced at every level in that order. */
function sheet(prices: StockReceiptPrice[], perLine: Array<Array<number | null>>, over: Partial<StockReceiptData> = {}): StockReceiptData {
  const names: Array<[string, string, number]> = [
    ['БОЛТ М8Х30 - DIN 933', 'pcs', 100],
    ['ГАЙКА М8 - DIN 934', 'kg', 2.5],
    ['ШАЙБА М8 - DIN 125', 'pcs', 40],
  ]
  return {
    sections: [{
      number: 'SM-2026-00041',
      date: new Date('2026-10-30T10:00:00Z'),
      warehouse: 'Склад Център',
      lines: perLine.map((unitPrices, i) => ({ name: names[i]![0], unit: names[i]![1], quantity: names[i]![2], unitPrices })),
    }],
    bill: { number: 'BILL-2026-00017', date: new Date('2026-10-29T12:00:00Z') },
    prices,
    currencies: prices.map(() => 'EUR'),
    footerText: 'тел.: 000 000 000',
    locale: 'bg',
    ...over,
  }
}

describe('a stock receipt with several prices', () => {
  it('prints one price column per level, in the order chosen, each headed by the level\'s name', () => {
    const { html } = buildStockReceiptHtml(sheet([WHOLESALE, SELLING], [[0.0472, 0.09], [12.5, 15.2]]))
    expect(headings(html)).toEqual(['№', 'Наименование', 'Мярка', 'Количество', 'Цена на едро', 'Продажна цена'])
    expect(rows(html)).toEqual([
      ['1', 'БОЛТ М8Х30 - DIN 933', 'БР.', '100', '0.0472', '0.0900'],
      ['2', 'ГАЙКА М8 - DIN 934', 'КГ.', '2.5', '12.5000', '15.2000'],
    ])
  })

  it('follows the order it is given: the same two levels the other way round swap their columns', () => {
    const { html } = buildStockReceiptHtml(sheet([SELLING, WHOLESALE], [[0.09, 0.0472], [15.2, 12.5]]))
    expect(headings(html).slice(4)).toEqual(['Продажна цена', 'Цена на едро'])
    expect(rows(html).map(r => r.slice(4))).toEqual([['0.0900', '0.0472'], ['15.2000', '12.5000']])
  })

  it('prints no value column: it is a price list for the shelf, and carries no total', () => {
    const { html } = buildStockReceiptHtml(sheet([WHOLESALE, SELLING, BOOKED], [[0.0472, 0.09, 0.04], [12.5, 15.2, 11]]))
    expect(headings(html)).not.toContain('Стойност')
    expect(html).not.toContain('c-amount')
    // 100 × 0.0472: the value a one-level sheet prints.
    expect(text(html)).not.toContain('4.72')
    for (const r of rows(html)) expect(r).toHaveLength(4 + 3)
  })

  it('names the levels in the info row, in order, with the currency once', () => {
    const { html } = buildStockReceiptHtml(sheet([WHOLESALE, SELLING, BOOKED], [[1, 2, 3]]))
    expect(priceRow(html)).toBe('Цени: Цена на едро, Продажна цена, Цена на заприходяване (€)')
  })

  it('marks each level\'s currency when they differ: a bill in another currency, booked at its own prices', () => {
    const { html } = buildStockReceiptHtml(sheet([WHOLESALE, BOOKED], [[1, 2]], { currencies: ['EUR', 'USD'] }))
    expect(priceRow(html)).toBe('Цени: Цена на едро (€), Цена на заприходяване ($)')
  })

  it('prints a dash where a line has no price at a level, and only there', () => {
    const { html } = buildStockReceiptHtml(sheet([WHOLESALE, SELLING], [[0.0472, null], [null, 15.2], [3, 4]]))
    expect(rows(html)).toEqual([
      ['1', 'БОЛТ М8Х30 - DIN 933', 'БР.', '100', '0.0472', '—'],
      ['2', 'ГАЙКА М8 - DIN 934', 'КГ.', '2.5', '—', '15.2000'],
      ['3', 'ШАЙБА М8 - DIN 125', 'БР.', '40', '3.0000', '4.0000'],
    ])
  })

  it('heads a slot by its label, never by the name it is stored under', () => {
    const { html } = buildStockReceiptHtml(sheet([{ kind: 'tier', tier: 'Доставна цена' }, WHOLESALE], [[1, 2]]))
    expect(headings(html).slice(4)).toEqual(['Цена с ТО', 'Цена на едро'])
    expect(html).not.toContain('Доставна цена')
  })

  it('speaks the other three languages', () => {
    const en = buildStockReceiptHtml(sheet([SELLING, { kind: 'tier', tier: 'Доставна цена' }], [[1, 2]], { locale: 'en' })).html
    expect(headings(en)).toEqual(['No', 'Name', 'Unit', 'Quantity', 'Selling price', 'Trade-discount price'])
    expect(priceRow(en)).toBe('Prices: Selling price, Trade-discount price (€)')
    expect(priceRow(buildStockReceiptHtml(sheet([SELLING, BOOKED], [[1, 2]], { locale: 'de' })).html)).toBe('Preise: Verkaufspreis, Gebuchter Preis (€)')
    expect(priceRow(buildStockReceiptHtml(sheet([SELLING, BOOKED], [[1, 2]], { locale: 'mk' })).html)).toBe('Цени: Продажна цена, Цена при прием (€)')
  })

  it('prints the same columns on every receipt of the bill', () => {
    const data = sheet([WHOLESALE, SELLING], [[0.0472, 0.09]])
    data.sections.push({ number: 'SM-2026-00042', date: new Date('2026-10-30T10:00:01Z'), warehouse: 'Склад Изток', lines: [{ name: 'ШАЙБА М8', unit: 'pcs', quantity: 40, unitPrices: [0.02, null] }] })
    const { html } = buildStockReceiptHtml(data)
    const second = html.slice(html.indexOf('section-break'))
    expect(headings(second).slice(4)).toEqual(['Цена на едро', 'Продажна цена'])
    expect(rows(second)).toEqual([['1', 'ШАЙБА М8', 'БР.', '40', '0.0200', '—']])
    expect(text(html).match(/Цени: Цена на едро, Продажна цена \(€\)/g)).toHaveLength(2)
  })
})

// ── One level: the sheet it always was, byte for byte ─────────────────────────────────────────────────────────────

/** The sheet as it was written before it took several prices: one `price`, one `currency`, a `unitPrice` per line. */
interface OneLevel {
  sections: Array<{ number: string; date: Date | string; warehouse: string; lines: Array<{ name: string; unit?: string; quantity: number; unitPrice: number | null }> }>
  bill?: StockReceiptData['bill']
  from?: StockReceiptData['from']
  receivedBy?: string
  price: StockReceiptPrice
  currency: string
  logo?: string
  footerText?: string
  locale?: string
}

/** A one-level sheet in the shape the builder takes now. */
function single(old: OneLevel): StockReceiptData {
  const { price, currency, sections, ...rest } = old
  return {
    ...rest,
    sections: sections.map(s => ({ ...s, lines: s.lines.map(({ unitPrice, ...l }) => ({ ...l, unitPrices: [unitPrice] })) })),
    prices: [price],
    currencies: [currency],
  }
}

const EVERY_PRICE: StockReceiptPrice[] = [
  SELLING,
  BOOKED,
  WHOLESALE,
  { kind: 'tier', tier: 'Доставна цена' },
  { kind: 'tier', tier: 'Цена 3' },
]

/** A bill's receipt with all it can hold: two receipts, a line with no price, a zero, a draft bill, who received it. */
const billReceipt = (price: StockReceiptPrice, locale: string): OneLevel => ({
  sections: [
    {
      number: 'SM-2026-00041',
      date: new Date('2026-10-30T10:00:00Z'),
      warehouse: 'Склад Център',
      lines: [
        { name: 'БОЛТ М8Х30 - DIN 933', unit: 'pcs', quantity: 100, unitPrice: 0.0472 },
        { name: 'ГАЙКА М8 - DIN 934', unit: 'kg', quantity: 2.5, unitPrice: 12.5 },
        { name: 'ШАЙБА М8 - DIN 125', unit: 'pcs', quantity: 40, unitPrice: null },
        { name: 'МОСТРА', unit: 'pcs', quantity: 3, unitPrice: 0 },
      ],
    },
    { number: 'SM-2026-00042', date: '2026-10-30T10:00:01Z', warehouse: 'Склад Изток', lines: [{ name: 'ШАЙБА М8', unit: 'pcs', quantity: 40, unitPrice: 0.02 }] },
  ],
  bill: { number: 'DRF-BILL-2026-00003', date: '2026-10-29T12:00:00Z', draft: true },
  receivedBy: 'Елена Петрова',
  price,
  currency: 'EUR',
  footerText: 'тел.: 000 000 000',
  locale,
})

/** A movement's own receipt: no bill, the warehouse the goods came from, a letterhead, prices in leva. */
const movementReceipt = (price: StockReceiptPrice, locale: string): OneLevel => ({
  sections: [{ number: 'SM-2026-00050', date: new Date('2026-12-07T08:00:00Z'), warehouse: 'Склад Север', lines: [{ name: 'Кутия <5 & 6>', unit: 'set', quantity: 1.25, unitPrice: 1234.5678 }] }],
  from: { name: 'Склад Юг', external: true },
  price,
  currency: 'BGN',
  logo: 'data:image/png;base64,AAAA',
  locale,
})

/** No currency at all: the price's name stands without a mark. */
const bareReceipt = (price: StockReceiptPrice, locale: string): OneLevel => ({
  sections: [{ number: 'SM-2026-00051', date: '2026-12-08T08:00:00Z', warehouse: 'Склад', lines: [{ name: 'ВИНТ', quantity: 7, unitPrice: 3 }] }],
  bill: { number: 'BILL-2026-00020', date: '2026-12-08T08:00:00Z' },
  price,
  currency: '',
  locale,
})

/**
 * Taken from the builder before it took several prices (2026-12-10), over every price, both kinds of receipt and a
 * bare one, per language: the page and its stylesheet. A deliberate change to the one-level sheet updates them here.
 */
const ONE_LEVEL_SHEET: Record<string, string> = {
  bg: '181e463462077d00726debe326af94166f64d52cd8e481f7745c707b54f1e985',
  en: 'fec51e667dd2331e3bf603e246ef85f86486169f67335035ed64fd7e3626f6e5',
  de: '74831608bbc8eebbfd8e4e6b84228077875c1efcff37bd83fe776e305428c2da',
  mk: 'cb16d6da9eea4bbdfff000a5c4606ed0c0d2dac9de3f4d896043cd5f3fe18d41',
}

describe('a stock receipt with one price', () => {
  for (const locale of Object.keys(ONE_LEVEL_SHEET)) {
    it(`prints exactly what it printed before it took several (${locale})`, () => {
      const pages = EVERY_PRICE.flatMap(price => [billReceipt, movementReceipt, bareReceipt].map(make => {
        const { html, css } = buildStockReceiptHtml(single(make(price, locale)))
        return `${html}\n${css}`
      }))
      expect(sha(pages.join('\n'))).toBe(ONE_LEVEL_SHEET[locale]!)
    })
  }

  it('keeps its price and value columns and its „Цена:" row', () => {
    const { html } = buildStockReceiptHtml(single(billReceipt(WHOLESALE, 'bg')))
    expect(headings(html).slice(4)).toEqual(['Цена', 'Стойност'])
    expect(priceRow(html)).toBe('Цена: Цена на едро (€)')
  })
})
