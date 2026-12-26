import { describe, it, expect } from 'bun:test'
import {
  buildStockMovementHtml, buildStockMovementsHtml, priceListPage, PRICE_LIST_STEPS, type StockMovementData, type StockMovementPrice,
} from 'reporting/pdf/stock-movement.pdf'
import { stockMovementDocumentKind, stockMovementI18n } from 'reporting/stock-movement.i18n'
import { MOVEMENT_MARKER } from 'services/biz/receipt-bill.service'
import { DISPATCH_MARKER } from 'services/biz/dispatch-invoice.service'
import { CLAIM_MARKERS, claimsMovements, linePrices, movementKeepsPrices, priceAtLevel, sheetPricesOf, stockReceiptCurrency } from 'services/biz/stock-movement-prices'
import {
  capOfStockReceiptLevel, STOCK_RECEIPT_PRICE_LEVELS, stockReceiptLevelOf, stockReceiptLevelsFor, type StockReceiptPriceLevel,
} from 'config/stock-receipt-price'
import { ALL, capOfMovementPrice, PRICE_LEVEL_CAPS, redactMovementLine, type CapabilityId, type Grant } from 'config/access'
import { MOVEMENT_PRICE_SELLING } from 'config/movement-prices'
import { PRICE_TIER_NAMES } from 'config/constants'

/**
 * „Print Stock Movement" with prices (owner, 2026-12-10): the one stock document, a movement's and each receipt a bill
 * booked, with the price levels the person printing chose, none or several in an order, each at the value it had when
 * the movement happened (`config/movement-prices`). Read off the page's HTML: nothing here launches Chromium.
 *
 *   - ONE level: a price column and a value column, the level named above the lines with its currency, no total (the
 *     „Складова разписка" it took over had one, which the owner had removed as not needed);
 *   - SEVERAL: a price list for the shelf, one column per level in the order chosen, each headed by its name, and no
 *     value column;
 *   - none is the sheet it always was (`stock-movement-sheet-pin.test.ts`).
 */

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

/** The info table's rows, as text. */
function infoRows(html: string): string[] {
  const at = html.indexOf('<table class="info">')
  if (at < 0) return []
  return html.slice(at, html.indexOf('</table>', at)).split('</tr>').map(r => text(r).trim()).filter(Boolean)
}

/** The info row that names the prices, as text. */
function priceRow(html: string): string {
  return infoRows(html).find(r => /^(Цен[аи]|Prices?|Preise?):/.test(r)) ?? ''
}

const WHOLESALE: StockMovementPrice = { kind: 'tier', tier: 'Цена на едро' }
const SELLING: StockMovementPrice = { kind: 'selling' }
const BOOKED: StockMovementPrice = { kind: 'booked', word: 'in' }
const DISCHARGED: StockMovementPrice = { kind: 'booked', word: 'out' }

const LINES: Array<[string, string, number]> = [
  ['БОЛТ М8Х30 - DIN 933', 'pcs', 100],
  ['ГАЙКА М8 - DIN 934', 'kg', 2.5],
  ['ШАЙБА М8 - DIN 125', 'pcs', 40],
]

/** A receipt a bill booked, at `prices`, each line priced at every level in that order. */
function sheet(prices: StockMovementPrice[], perLine: Array<Array<number | null>>, over: Partial<StockMovementData> = {}): StockMovementData {
  return {
    number: 'SM-2026-00041',
    date: new Date('2026-10-30T10:00:00Z'),
    type: 'receipt',
    to: { name: 'Склад Център' },
    partner: 'Доставчик АД',
    document: { kind: 'bill', number: 'BILL-2026-00017', date: new Date('2026-10-29T12:00:00Z') },
    lines: perLine.map((unitPrices, i) => ({ name: LINES[i]![0], unit: LINES[i]![1], quantity: LINES[i]![2], unitPrices })),
    prices,
    currencies: prices.map(() => 'EUR'),
    pricesTaken: { at: new Date('2026-10-30T10:00:05Z') },
    footerText: 'тел.: 000 000 000',
    locale: 'bg',
    ...over,
  }
}

describe('one price: a price column and a value column', () => {
  const one = (price: StockMovementPrice = WHOLESALE, over: Partial<StockMovementData> = {}) => sheet([price], [[0.0472], [12.5]], over)

  it('heads the page as the movement does, its number, date and warehouse, and the document that booked it', () => {
    const { html } = buildStockMovementHtml(one())
    const t = text(html)
    // The title is the movement's own (2026-12-10): a receipt is a „Стокова разписка", whatever printed it.
    expect(html).toContain('<h1 class="doc-title">СТОКОВА РАЗПИСКА</h1>')
    expect(t).toContain('Номер: SM-2026-00041')
    expect(t).toContain('Дата: 30.10.2026')
    expect(infoRows(html)).toEqual([
      'Към склад: Склад Център',
      'Контрагент: Доставчик АД',
      'Входяща фактура: № BILL-2026-00017 от 29.10.2026',
      'Цена: Цена на едро (€)',
    ])
  })

  it('lists the lines: №, name, the unit as printed, quantity, price to four decimals and value to two', () => {
    const { html } = buildStockMovementHtml(one())
    expect(headings(html)).toEqual(['№', 'Наименование', 'Мяр.', 'Кол.', 'Цена', 'Стойност'])
    // 100 × 0.0472 = 4.72; 2.5 × 12.50 = 31.25.
    expect(rows(html)).toEqual([
      ['1', 'БОЛТ М8Х30 - DIN 933', 'БР.', '100', '0.0472', '4.72'],
      ['2', 'ГАЙКА М8 - DIN 934', 'КГ.', '2.5', '12.5000', '31.25'],
    ])
  })

  it('names the price it shows, with what it is in: a slot by its label, the selling price, and the line\'s own by its direction', () => {
    expect(priceRow(buildStockMovementHtml(one({ kind: 'tier', tier: 'Цена 3' })).html)).toBe('Цена: Цена 3 (€)')
    expect(priceRow(buildStockMovementHtml(one(SELLING)).html)).toBe('Цена: Продажна цена (€)')
    expect(priceRow(buildStockMovementHtml(one(BOOKED)).html)).toBe('Цена: Цена на заприходяване (€)')
    // Goods that left a warehouse left at it: the movement form's word for a dispatch's or a transfer's price.
    expect(priceRow(buildStockMovementHtml(one(DISCHARGED, { type: 'dispatch' })).html)).toBe('Цена: Цена на изписване (€)')
    // A booked price with no word given came in.
    expect(priceRow(buildStockMovementHtml(one({ kind: 'booked' })).html)).toBe('Цена: Цена на заприходяване (€)')
    const delivered = buildStockMovementHtml(one({ kind: 'tier', tier: 'Доставна цена' })).html
    expect(priceRow(delivered)).toBe('Цена: Цена с ТО (€)')
    expect(delivered).not.toContain('Доставна цена')
    expect(priceRow(buildStockMovementHtml(one({ kind: 'tier', tier: 'Доставна цена' }, { locale: 'en' })).html)).toBe('Price: Trade-discount price (€)')
  })

  it('in the currency it was given, and without a mark when it has none', () => {
    expect(priceRow(buildStockMovementHtml(one(WHOLESALE, { currencies: ['BGN'] })).html)).toBe('Цена: Цена на едро (лв.)')
    expect(priceRow(buildStockMovementHtml(one(WHOLESALE, { currencies: [''] })).html)).toBe('Цена: Цена на едро')
    expect(priceRow(buildStockMovementHtml(one(WHOLESALE, { currencies: undefined })).html)).toBe('Цена: Цена на едро')
  })

  it('prints a dash, in the price and in the value, for a line with no price at that level, and a zero as the figure it is', () => {
    const data = one()
    data.lines.push({ name: 'ШАЙБА М8 - DIN 125', unit: 'pcs', quantity: 40, unitPrices: [null] })
    data.lines.push({ name: 'МОСТРА', unit: 'pcs', quantity: 3, unitPrices: [0] })
    expect(rows(buildStockMovementHtml(data).html).slice(2)).toEqual([
      ['3', 'ШАЙБА М8 - DIN 125', 'БР.', '40', '—', '—'],
      ['4', 'МОСТРА', 'БР.', '3', '0.0000', '0.00'],
    ])
    // A line handed no prices at all prints dashes, never a figure borrowed from another line.
    const bare = one()
    bare.lines = [{ name: 'ВИНТ', unit: 'pcs', quantity: 7 }]
    expect(rows(buildStockMovementHtml(bare).html)).toEqual([['1', 'ВИНТ', 'БР.', '7', '—', '—']])
  })

  it('carries no total, whichever price it shows and in whichever language', () => {
    for (const locale of ['bg', 'en', 'de', 'mk']) {
      for (const price of [SELLING, BOOKED, DISCHARGED, WHOLESALE, { kind: 'tier', tier: 'Цена 3' } as StockMovementPrice]) {
        const { html, css } = buildStockMovementHtml(one(price, { locale }))
        // 4.72 + 31.25: the figure a total would hold.
        expect(text(html)).not.toContain('35.97')
        expect(text(html)).not.toMatch(/Общо|Total|Gesamt|Summe|Вкупно|ДДС|VAT|MwSt/i)
        expect(css).not.toContain('totals')
        expect(html.match(/class="c-amount fit">[\d.]+</g)).toHaveLength(2)
      }
    }
  })

  it('names who received the goods under the signature, and leaves the line blank without one', () => {
    const named = text(buildStockMovementHtml(one(WHOLESALE, { receivedBy: '  Елена Петрова ' })).html)
    expect(named).toContain('Приел: Елена Петрова')
    expect(buildStockMovementHtml(one()).html).toContain('<td>Приел:</td>')
  })

  it('marks the number of a document not issued yet: a draft\'s, which issuing replaces', () => {
    const draft = one(WHOLESALE, { document: { kind: 'bill', number: 'DRF-BILL-2026-00003', date: '2026-10-29T12:00:00Z', draft: true } })
    expect(text(buildStockMovementHtml(draft).html)).toContain('Входяща фактура: № DRF-BILL-2026-00003 от 29.10.2026 (чернова)')
  })

  it('escapes what the catalogue holds, on one line', () => {
    const data = one()
    data.lines = [{ name: 'Кутия <5 &\n6>', unit: 'pcs', quantity: 1, unitPrices: [1] }]
    expect(buildStockMovementHtml(data).html).toContain('<td>Кутия &lt;5 &amp; 6&gt;</td>')
  })

  it('speaks the other three languages', () => {
    for (const locale of ['en', 'de', 'mk']) {
      const i18n = stockMovementI18n(locale)
      const t = text(buildStockMovementHtml(one(SELLING, { locale })).html)
      expect(t).toContain(i18n.title.receipt)
      expect(t).toContain(`${i18n.document.bill}: № BILL-2026-00017 ${i18n.label.of} 29.10.2026`)
      expect(t).toContain(`${i18n.label.price}: ${i18n.price.selling} (€)`)
      expect(t).not.toContain('СТОКОВА РАЗПИСКА')
      expect(priceRow(buildStockMovementHtml(one(BOOKED, { locale })).html)).toBe(`${i18n.label.price}: ${i18n.price.booked} (€)`)
      expect(priceRow(buildStockMovementHtml(one(DISCHARGED, { locale })).html)).toBe(`${i18n.label.price}: ${i18n.price.discharged} (€)`)
    }
  })
})

describe('several prices: a price list for the shelf', () => {
  it('prints one price column per level, in the order chosen, each headed by the level\'s name', () => {
    const { html } = buildStockMovementHtml(sheet([WHOLESALE, SELLING], [[0.0472, 0.09], [12.5, 15.2]]))
    expect(headings(html)).toEqual(['№', 'Наименование', 'Мяр.', 'Кол.', 'Цена на едро', 'Продажна цена'])
    expect(rows(html)).toEqual([
      ['1', 'БОЛТ М8Х30 - DIN 933', 'БР.', '100', '0.0472', '0.0900'],
      ['2', 'ГАЙКА М8 - DIN 934', 'КГ.', '2.5', '12.5000', '15.2000'],
    ])
  })

  it('follows the order it is given: the same two levels the other way round swap their columns', () => {
    const { html } = buildStockMovementHtml(sheet([SELLING, WHOLESALE], [[0.09, 0.0472], [15.2, 12.5]]))
    expect(headings(html).slice(4)).toEqual(['Продажна цена', 'Цена на едро'])
    expect(rows(html).map(r => r.slice(4))).toEqual([['0.0900', '0.0472'], ['15.2000', '12.5000']])
  })

  it('prints no value column and no total', () => {
    const { html } = buildStockMovementHtml(sheet([WHOLESALE, SELLING, BOOKED], [[0.0472, 0.09, 0.04], [12.5, 15.2, 11]]))
    expect(headings(html)).not.toContain('Стойност')
    expect(html).not.toContain('c-amount')
    expect(text(html)).not.toContain('4.72')
    for (const r of rows(html)) expect(r).toHaveLength(4 + 3)
  })

  it('names the levels in the info row, in order, with the currency once, or each level\'s when they differ', () => {
    expect(priceRow(buildStockMovementHtml(sheet([WHOLESALE, SELLING, BOOKED], [[1, 2, 3]])).html))
      .toBe('Цени: Цена на едро, Продажна цена, Цена на заприходяване (€)')
    // A bill in another currency booked its goods at its own prices.
    expect(priceRow(buildStockMovementHtml(sheet([WHOLESALE, BOOKED], [[1, 2]], { currencies: ['EUR', 'USD'] })).html))
      .toBe('Цени: Цена на едро (€), Цена на заприходяване ($)')
  })

  it('prints a dash where a line has no price at a level, and only there', () => {
    const { html } = buildStockMovementHtml(sheet([WHOLESALE, SELLING], [[0.0472, null], [null, 15.2], [3, 4]]))
    expect(rows(html)).toEqual([
      ['1', 'БОЛТ М8Х30 - DIN 933', 'БР.', '100', '0.0472', '—'],
      ['2', 'ГАЙКА М8 - DIN 934', 'КГ.', '2.5', '—', '15.2000'],
      ['3', 'ШАЙБА М8 - DIN 125', 'БР.', '40', '3.0000', '4.0000'],
    ])
  })

  it('heads a slot by its label, in every language', () => {
    const { html } = buildStockMovementHtml(sheet([{ kind: 'tier', tier: 'Доставна цена' }, WHOLESALE], [[1, 2]]))
    expect(headings(html).slice(4)).toEqual(['Цена с ТО', 'Цена на едро'])
    expect(html).not.toContain('Доставна цена')
    const en = buildStockMovementHtml(sheet([SELLING, { kind: 'tier', tier: 'Доставна цена' }], [[1, 2]], { locale: 'en' })).html
    expect(headings(en)).toEqual(['No', 'Name', 'UoM', 'Qty', 'Selling price', 'Trade-discount price'])
    expect(priceRow(en)).toBe('Prices: Selling price, Trade-discount price (€)')
    expect(priceRow(buildStockMovementHtml(sheet([SELLING, BOOKED], [[1, 2]], { locale: 'de' })).html)).toBe('Preise: Verkaufs­preis, Gebuchter Preis (€)')
    expect(priceRow(buildStockMovementHtml(sheet([SELLING, DISCHARGED], [[1, 2]], { locale: 'mk' })).html)).toBe('Цени: Продажна цена, Цена на излез (€)')
  })

  it('a German compound breaks only where a soft hyphen says, and reads as the screens\' word where it does not', () => {
    const de = buildStockMovementHtml(sheet([DISCHARGED, SELLING], [[1, 2]], { locale: 'de' })).html
    expect(headings(de).slice(4)).toEqual(['Ausbuchungs­preis', 'Verkaufs­preis'])
    // The movement form's discharge price is „Ausbuchungspreis" (`ui-shared` `dischargePrice`): the same word, unbroken.
    expect(headings(de).slice(4).map((h) => h.replaceAll('­', ''))).toEqual(['Ausbuchungspreis', 'Verkaufspreis'])
    for (const locale of ['bg', 'en', 'mk']) {
      const html = buildStockMovementHtml(sheet([DISCHARGED, SELLING], [[1, 2]], { locale })).html
      expect({ locale, soft: html.includes('­') }).toEqual({ locale, soft: false })
    }
  })

  it('takes the page its number of columns needs: upright to five, then on its side, then in smaller type', () => {
    const levels = (n: number) => Array.from({ length: n }, (_, i): StockMovementPrice => ({ kind: 'tier', tier: `Цена ${i + 1}` }))
    for (const n of [2, 5, 6, 9, 10, 12, 13, 15]) {
      const built = buildStockMovementHtml(sheet(levels(n), [Array(n).fill(1)]))
      const page = priceListPage(n)
      expect({ n, landscape: built.landscape }).toEqual({ n, landscape: page.landscape })
      expect(built.css).toContain(`table.lines.prices { font-size: ${page.typePt}pt; }`)
      expect(built.html).toContain('<table class="lines prices">')
    }
    expect(PRICE_LIST_STEPS.map(s => [s.upTo, s.landscape, s.typePt])).toEqual([[5, false, 9], [9, true, 9], [12, true, 7], [Infinity, true, 6]])
    // One price, or none, is the upright sheet in its own type.
    for (const prices of [[WHOLESALE], []]) {
      const built = buildStockMovementHtml(sheet(prices, [prices.map(() => 1)]))
      expect(built.landscape).toBe(false)
      expect(built.css).not.toContain('table.lines.prices')
      expect(built.html).toContain('<table class="lines">')
    }
  })
})

describe('„Цени към": the day the selling and slot prices are of, when it is not the movement\'s', () => {
  const asOf = (html: string) => infoRows(html).find(r => r.startsWith('Цени към:')) ?? null

  it('kept when the movement happened: no row, the prices are the movement\'s own day\'s', () => {
    expect(asOf(buildStockMovementHtml(sheet([WHOLESALE], [[1]])).html)).toBeNull()
  })

  it('taken again on another day (an edit, the document saved later, or filled in for a movement of before): the row says which', () => {
    const later = buildStockMovementHtml(sheet([WHOLESALE, SELLING], [[1, 2]], { pricesTaken: { at: new Date('2026-12-10T09:00:00Z') } })).html
    expect(asOf(later)).toBe('Цени към: 10.12.2026')
    // It sits under the prices it speaks of.
    const rowsOf = infoRows(later)
    expect(rowsOf.indexOf('Цени към: 10.12.2026')).toBe(rowsOf.findIndex(r => r.startsWith('Цени:')) + 1)
  })

  it('read from the catalogue at print time (a draft, or a movement that keeps none): always, even on the movement\'s own day', () => {
    const live = { at: new Date('2026-10-30T11:00:00Z'), live: true }
    expect(asOf(buildStockMovementHtml(sheet([WHOLESALE], [[1]], { draft: true, pricesTaken: live })).html)).toBe('Цени към: 30.10.2026')
  })

  it('never for the line\'s own price alone: that is the movement\'s figure, of its own day', () => {
    const live = { at: new Date('2026-12-10T09:00:00Z'), live: true }
    expect(asOf(buildStockMovementHtml(sheet([BOOKED], [[1]], { pricesTaken: live })).html)).toBeNull()
    expect(asOf(buildStockMovementHtml(sheet([BOOKED, SELLING], [[1, 2]], { pricesTaken: live })).html)).toBe('Цени към: 10.12.2026')
  })

  it('in every language', () => {
    for (const locale of ['en', 'de', 'mk']) {
      const html = buildStockMovementHtml(sheet([WHOLESALE], [[1]], { locale, pricesTaken: { at: '2026-12-10T09:00:00Z' } })).html
      expect(infoRows(html)).toContain(`${stockMovementI18n(locale).label.pricesAsOf}: 10.12.2026`)
    }
  })
})

describe('several movements, one document: a bill that booked its goods into two warehouses', () => {
  const two = () => {
    const first = sheet([WHOLESALE], [[0.0472]])
    const second = sheet([WHOLESALE], [[0.02]], { number: 'SM-2026-00042', to: { name: 'Склад Изток' } })
    second.lines = [{ name: 'ШАЙБА М8', unit: 'pcs', quantity: 40, unitPrices: [0.02] }]
    return [first, second]
  }

  it('prints each movement as its own document, on its own page, with the same prices', () => {
    const { html, css, foot } = buildStockMovementsHtml(two())
    expect(html.match(/class="section-break"/g)).toHaveLength(1)
    expect(css).toContain('.section-break { page-break-before: always; break-before: page; }')
    expect(html.match(/СТОКОВА РАЗПИСКА/g)).toHaveLength(2)
    const second = html.slice(html.indexOf('section-break'))
    expect(second).toContain('SM-2026-00042')
    expect(second).toContain('Склад Изток')
    expect(second).not.toContain('БОЛТ')
    // Each values its own lines: 40 × 0.02.
    expect(rows(second)).toEqual([['1', 'ШАЙБА М8', 'БР.', '40', '0.0200', '0.80']])
    expect(text(html).match(/Цена: Цена на едро \(€\)/g)).toHaveLength(2)
    // One page foot for the document, the first movement's: Chrome prints it in the bottom margin
    // of every page (#1256), so it is not in the body.
    expect(html).not.toContain('page-foot')
    expect(foot).toContain('LGR')
  })

  it('one movement needs no page break', () => {
    const { html, css } = buildStockMovementsHtml(two().slice(0, 1))
    expect(html).not.toContain('section-break')
    expect(css).not.toContain('section-break')
    expect(() => buildStockMovementsHtml([])).toThrow()
  })
})

describe('the document that booked a movement, by its name on the sheet', () => {
  it('a supplier\'s invoice is our „Входяща фактура"; every other type the screens name, by that name; anything else „Документ"', () => {
    expect(stockMovementDocumentKind({ type: 'invoice', direction: 'incoming' })).toBe('bill')
    expect(stockMovementDocumentKind({ type: 'invoice', direction: 'outgoing' })).toBe('invoice')
    for (const type of ['credit_note', 'debit_note', 'cash_sale']) expect(stockMovementDocumentKind({ type, direction: 'outgoing' })).toBe(type)
    expect(stockMovementDocumentKind({ type: 'credit_note', direction: 'incoming' })).toBe('credit_note')
    for (const type of ['cash_storno', 'proforma', undefined]) expect(stockMovementDocumentKind({ type, direction: 'outgoing' })).toBe('other')
    expect(stockMovementDocumentKind(null)).toBe('other')
    for (const locale of ['bg', 'en', 'de', 'mk']) {
      const words = stockMovementI18n(locale).document
      expect(Object.keys(words).sort()).toEqual(['bill', 'cash_sale', 'credit_note', 'debit_note', 'invoice', 'other'])
      for (const word of Object.values(words)) expect(word.trim()).not.toBe('')
    }
  })

  it('prints under that name, in front of the price row', () => {
    const html = buildStockMovementHtml(sheet([SELLING], [[1]], {
      type: 'dispatch', from: { name: 'Склад Център' }, to: null, partner: 'Клиент ООД', reference: 'INV-0000000041',
      document: { kind: 'invoice', number: 'INV-2026-00041', date: new Date('2026-10-30T09:00:00Z') },
    })).html
    expect(infoRows(html)).toEqual([
      'Вид: Експедиция',
      'От склад: Склад Център',
      'Контрагент: Клиент ООД',
      'Фактура: № INV-2026-00041 от 30.10.2026',
      'Основание: INV-0000000041',
      'Цена: Продажна цена (€)',
    ])
  })
})

// ── What the prices are: the snapshot, the catalogue, the line's own, and their currency ──────────────────────────

const level = (key: string): StockReceiptPriceLevel => stockReceiptLevelOf(key)!

describe('what each price is', () => {
  const product = { sellingPrice: 9.5, priceTiers: [{ name: 'Цена на едро', finalPrice: 7.25 }, { name: 'Цена 1', finalPrice: 0 }] }
  const line = { unitCost: 4.4, prices: [{ level: 'selling', price: 8 }, { level: 'Цена на едро', price: 6 }] }

  it('a movement that keeps its prices prints them, whatever the catalogue says now', () => {
    expect(linePrices(line, product, [level('selling'), level('Цена на едро'), level('Цена 1'), level('booked')], true)).toEqual([8, 6, null, 4.4])
  })

  it('one that keeps none prints the catalogue\'s figure now, a dash where it has none; the line\'s own price either way', () => {
    expect(linePrices(line, product, [level('selling'), level('Цена на едро'), level('Цена 1'), level('booked')], false)).toEqual([9.5, 7.25, null, 4.4])
    expect(linePrices({ unitCost: 'x' }, null, [level('selling'), level('booked')], false)).toEqual([null, 0])
    expect(priceAtLevel(product, level('booked'))).toBeNull()
  })

  it('a draft never keeps prices: nothing has happened yet', () => {
    expect(movementKeepsPrices({ status: 'completed', pricesAt: new Date('2026-12-01') })).toBe(true)
    expect(movementKeepsPrices({ status: 'completed', pricesAt: '2026-12-01T10:00:00Z' })).toBe(true)
    expect(movementKeepsPrices({ status: 'draft', pricesAt: new Date('2026-12-01') })).toBe(false)
    expect(movementKeepsPrices({ status: 'completed' })).toBe(false)
    expect(movementKeepsPrices({ status: 'completed', pricesAt: 'not a day' })).toBe(false)
  })

  it('names `booked` by the movement\'s direction', () => {
    expect(sheetPricesOf([level('booked'), level('selling'), level('Цена 2')], { type: 'dispatch', fromWarehouseId: 'a' }))
      .toEqual([{ kind: 'booked', word: 'out' }, { kind: 'selling' }, { kind: 'tier', tier: 'Цена 2' }])
    expect(sheetPricesOf([level('booked')], { type: 'receipt', toWarehouseId: 'a' })).toEqual([{ kind: 'booked', word: 'in' }])
  })
})

describe('the currency each price prints in', () => {
  const BOOKED_LEVEL = level('booked')

  it('a price level is the catalogue\'s, in the org\'s currency, whatever the document was written in', () => {
    for (const key of ['selling', 'Цена на едро']) {
      expect(stockReceiptCurrency({ currency: 'USD' }, 'EUR', level(key))).toBe('EUR')
      expect(stockReceiptCurrency(null, 'EUR', level(key))).toBe('EUR')
      expect(stockReceiptCurrency({ currency: 'USD' }, undefined, level(key))).toBe('USD')
      expect(stockReceiptCurrency(null, undefined, level(key))).toBe('')
    }
  })

  it('`booked` on a document\'s own movement is the document\'s price, in its currency', () => {
    expect(stockReceiptCurrency({ currency: 'USD' }, 'EUR', BOOKED_LEVEL)).toBe('USD')
    expect(stockReceiptCurrency({ currency: 'USD', stockSource: { marker: 'cash_sale:CS-1' } }, 'EUR', BOOKED_LEVEL)).toBe('USD')
  })

  it('on a movement a document claimed, or one no document booked, the movement\'s own figure, in the org\'s', () => {
    expect(stockReceiptCurrency({ currency: 'USD', stockSource: { marker: 'movement:6ae61ec7' } }, 'EUR', BOOKED_LEVEL)).toBe('EUR')
    expect(stockReceiptCurrency({ currency: 'USD', stockSource: { marker: 'dispatch:6ae61ec7' } }, 'EUR', BOOKED_LEVEL)).toBe('EUR')
    expect(stockReceiptCurrency(null, 'EUR', BOOKED_LEVEL)).toBe('EUR')
    // An org with no currency set falls back to the document's.
    expect(stockReceiptCurrency({ currency: 'USD', stockSource: { marker: 'movement:6ae61ec7' } }, undefined, BOOKED_LEVEL)).toBe('USD')
  })

  it('knows a claim by the markers the claiming services write', () => {
    expect([...CLAIM_MARKERS].sort()).toEqual([DISPATCH_MARKER, MOVEMENT_MARKER].sort())
    expect(claimsMovements({ stockSource: { marker: `${MOVEMENT_MARKER}a,b` } })).toBe(true)
    expect(claimsMovements({ stockSource: { marker: `${DISPATCH_MARKER}a` } })).toBe(true)
    expect(claimsMovements({ stockSource: { marker: 'salesAnalysis:2026-12-01' } })).toBe(false)
    expect(claimsMovements(null)).toBe(false)
  })
})

describe('a print never shows a level the movement\'s own answer withholds from the role (FR-27.11)', () => {
  const nonBooked = STOCK_RECEIPT_PRICE_LEVELS.filter((l) => l.kind !== 'booked')
  /** A line that kept a price at every level it can keep: the selling price and every slot. */
  const line = { unitCost: 4.2, prices: [MOVEMENT_PRICE_SELLING, ...PRICE_TIER_NAMES].map((level, i) => ({ level, price: i + 1 })) }
  /** Every role there can be as far as prices go: all, none, and each price capability alone. */
  const grants: Grant[] = [ALL, { caps: new Set() }, ...[...PRICE_LEVEL_CAPS, 'products.costs' as CapabilityId].map((c): Grant => ({ caps: new Set([c]) }))]

  it('the selling price and each slot ask what a kept price at that key asks, from a bill and from a movement', () => {
    for (const level of nonBooked) {
      for (const source of ['bill', 'movement'] as const) {
        expect({ key: level.key, source, cap: capOfStockReceiptLevel(level, source) }).toEqual({ key: level.key, source, cap: capOfMovementPrice(level.key) })
      }
    }
  })

  it('a level the role may print is the kept price its redacted line still holds; one it may not, the line holds no more', () => {
    for (const grant of grants) {
      const redacted = redactMovementLine(grant, line)
      for (const level of nonBooked) {
        const answer = stockReceiptLevelsFor(grant, { priceLevels: level.key }, 'movement', 'none')
        const holds = (redacted.prices ?? []).some((p: { level: string }) => p.level === level.key)
        const who = 'all' in grant ? 'all' : [...grant.caps].join(',') || 'none'
        expect({ who, key: level.key, prints: 'levels' in answer }).toEqual({ who, key: level.key, prints: holds })
        if ('levels' in answer) {
          const printed = linePrices(line, null, answer.levels, true)
          expect({ who, key: level.key, printed }).toEqual({ who, key: level.key, printed: linePrices(redacted, null, answer.levels, true) })
          expect(printed[0]).not.toBeNull()
        }
      }
    }
  })
})
