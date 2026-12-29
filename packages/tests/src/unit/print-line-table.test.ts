/**
 * The line table a document prints when the request names the grid's columns (`lineColumns`, 2026-12-10): the same
 * columns, in the same order, on the detailed PDF and on the detailed Excel sheet. The line number prints first, the
 * description right after it wherever the list puts it, then every other key in the order given.
 *
 * Without `lineColumns` nothing changes: `print-party-identity.test.ts` pins the legacy forms byte for byte.
 */
import { describe, expect, test } from 'bun:test'
import { printLineColumns, type PrintArticle, type PrintLineSpec } from 'reporting/print-line-columns'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { generateInvoicingSingleXLSX } from 'reporting/excel/invoicing-single.excel'

const ARTICLE = 'a1'
const OTHER = 'a2'
const WH = 'w1'

const articles = new Map<string, PrintArticle>([
  [ARTICLE, {
    code: '0001234567890',
    tariffCode: '7318159095',
    type: 'goods',
    category: 'Болтове',
    unit: 'kg',
    purchasePrice: 1.25,
    sellingPrice: 2.5,
    taxRate: 20,
    // A slot found by NAME, spaces ignored: „Цена1" is „Цена 1"; a zero slot is no price.
    priceTiers: [{ name: 'Цена на едро', finalPrice: 2.1 }, { name: 'Цена1', finalPrice: 2.3456 }, { name: 'Цена 2', finalPrice: 0 },
      { name: 'Доставна цена', finalPrice: 1.1 }],
  }],
  [OTHER, { code: '', tariffCode: '  ' }],
])
const warehouses = new Map([[WH, 'Основен склад']])

const LINE = {
  productId: ARTICLE, warehouseId: WH, description: 'Болт М10х40', unit: 'pcs', quantity: 2.5, unitPrice: 41,
  discount: 12.5, taxRate: 20, taxAmount: 17.94, lineTotal: 107.64,
}
/** A line without an article (a fee), and one whose article has no codes. */
const FEE = { description: 'Транспорт', unit: 'pcs', quantity: 1, unitPrice: 10, taxRate: 20, taxAmount: 2, lineTotal: 12 }
const BARE = { productId: OTHER, description: 'Без код', unit: 'pcs', quantity: 3, unitPrice: 1, taxRate: 9, taxAmount: 0.27, lineTotal: 3.27 }

const spec = (keys: string[]): PrintLineSpec => ({ keys, articles, warehouses })
const keysOf = (keys: string[]) => printLineColumns(spec(keys), 'bg').map((c) => c.key)
const cell = (key: string, line: any = LINE, locale = 'bg') =>
  printLineColumns(spec([key]), locale).find((c) => c.key === key)!.text(line, 0)

describe('which columns, in what order', () => {
  test('the line number first, then the description, then the keys in the order given', () => {
    expect(keysOf(['qty', 'tariffCode', 'description', 'code'])).toEqual(['lineNo', 'description', 'qty', 'tariffCode', 'code'])
  })

  test('the description prints even when the list leaves it out', () => {
    expect(keysOf(['lineTotal', 'qty'])).toEqual(['lineNo', 'description', 'lineTotal', 'qty'])
    expect(keysOf([])).toEqual(['lineNo', 'description'])
  })

  test('the headings, in Bulgarian: the grid words, NET as „Стойност", GROSS as „Общо", the quantity and the unit short', () => {
    const heads = printLineColumns(spec(['code', 'tariffCode', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse',
      'lineSubtotal', 'lineTotal']), 'bg').map((c) => c.heading)
    // „Кол." / „Мяр.": the short words of every export (owner, 2026-12-10).
    expect(heads).toEqual(['No', 'Име', 'Код', 'Тарифен код', 'Кол.', 'Мяр.', 'Цена', 'ТО', 'ДДС %', 'Склад', 'Стойност', 'Общо'])
  })

  // #1351: the NET column takes the word the column dialog ticks; „Amount" read as the total.
  test('in every print language: NET as the column dialog names it', () => {
    for (const [locale, words] of [['en', ['Tariff code', 'Subtotal', 'Total']], ['de', ['Zolltarifnummer', 'Zwischensumme', 'Gesamt']],
      ['mk', ['Тарифен код', 'Меѓузбир', 'Вкупно']]] as const) {
      const heads = printLineColumns(spec(['tariffCode', 'lineSubtotal', 'lineTotal']), locale).map((c) => c.heading)
      expect(heads.slice(2)).toEqual([...words])
    }
  })
})

describe("each key's cell", () => {
  test('qty: the quantity, as the legacy column prints it', () => {
    expect(cell('qty')).toBe('2.5')
  })

  // Owner, 2026-12-12: the figures the document's page shows, from the line's own terms to the cent: 2.5 × 41 less
  // 12.5 % is 89.6875, VAT 17.9375. Never the stored gross less the stored VAT (107.64 − 17.94 = 89.70).
  test('lineSubtotal: the NET value, as the page shows it', () => {
    expect(cell('lineSubtotal')).toBe('89.69')
  })

  test('lineTotal: the GROSS value, as the page shows it', () => {
    expect(cell('lineTotal')).toBe('107.63')
  })

  test('unit price to four decimals, the unit as the locale abbreviates it, discount and VAT', () => {
    expect(cell('unitPrice')).toBe('41.0000')
    expect(cell('unit')).toBe('БР.')
    expect(cell('discount')).toBe('12.50')
    expect(cell('taxRate')).toBe('20%')
  })

  test("code and tariff code: the article's current ones, blank without an article or without a code", () => {
    expect(cell('code')).toBe('0001234567890')
    expect(cell('tariffCode')).toBe('7318159095')
    expect(cell('code', FEE)).toBe('')
    expect(cell('tariffCode', BARE)).toBe('')
    expect(cell('code', { ...LINE, productId: 'gone' })).toBe('')
  })

  test("warehouse: the line's warehouse by name", () => {
    expect(cell('warehouse')).toBe('Основен склад')
    expect(cell('warehouse', FEE)).toBe('')
  })
})

describe("a bill's product columns: the article's current fields", () => {
  test('type, category and unit as the forms label them', () => {
    expect(cell('gr:type')).toBe('Стока')
    expect(cell('gr:type', LINE, 'en')).toBe('Goods')
    expect(cell('gr:categoryId')).toBe('Болтове')
    expect(cell('gr:unit')).toBe('КГ.')
  })

  test('the buying and selling price to four decimals, and the VAT rate', () => {
    expect(cell('gr:purchasePrice')).toBe('1.2500')
    expect(cell('gr:sellingPrice')).toBe('2.5000')
    expect(cell('gr:taxRate')).toBe('20%')
  })

  test('a tier by NAME: spaces ignored, none for a zero slot or a missing one', () => {
    expect(cell('gr:tier_1')).toBe('2.3456')
    expect(cell('gr:tier_wholesale')).toBe('2.1000')
    expect(cell('gr:tier_2')).toBe('')
    expect(cell('gr:tier_5')).toBe('')
    expect(cell('gr:tier_1', FEE)).toBe('')
  })

  test('a tier column is headed by its label: „Доставна цена" reads „Цена с ТО"', () => {
    const heads = printLineColumns(spec(['gr:tier_delivery', 'gr:tier_1', 'gr:purchasePrice']), 'bg').map((c) => c.heading)
    expect(heads.slice(2)).toEqual(['Цена с ТО', 'Цена 1', 'Покупна цена'])
  })
})

const INVOICE = {
  invoiceNumber: 'BILL-2026-00007', type: 'invoice', direction: 'incoming', status: 'received',
  issueDate: new Date('2026-12-01'), currency: 'EUR', subtotal: 101.7, taxTotal: 20.21, total: 121.91,
  lines: [LINE, FEE, BARE],
}

/** The line table's headings and rows as the PDF prints them. */
function pdfTable(html: string): { heads: string[]; rows: string[][] } {
  // The table carries its type size's class beside `lines` (`print-line-table.ts`).
  const start = html.search(/<table class="lines[ "]/)
  const table = html.slice(start, html.indexOf('</table>', start))
  const strip = (s: string) => s.replace(/<[^>]+>/g, '').trim()
  const heads = [...table.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map((m) => strip(m[1]))
  const rows = [...table.matchAll(/<tr>(.*?)<\/tr>/gs)].slice(1)
    .map((m) => [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((c) => strip(c[1])))
  return { heads, rows }
}

// A bill's form takes a line's discount since #1784 (`config/line-amounts#lineHasDiscount`): its page, and so its print,
// shows the first line at 2.5 × 41 less 12.5 % = 89.69 net, 107.63 gross.
describe('the detailed PDF', () => {
  test('with lineColumns, it alone decides the line table: the legacy columns are not read', () => {
    const { html } = buildInvoiceHtml(INVOICE as any, { name: 'ОРГ' } as any, { companyName: 'ДОСТАВЧИК' } as any,
      ['lineNo', 'description', 'quantity', 'lineTotal'], { locale: 'bg', lineColumns: spec(['tariffCode', 'qty', 'lineTotal', 'code']) })
    const { heads, rows } = pdfTable(html)
    expect(heads).toEqual(['No', 'Име', 'Тарифен код', 'Кол.', 'Общо', 'Код'])
    expect(rows[0]).toEqual(['1', 'Болт М10х40', '7318159095', '2.5', '107.63', '0001234567890'])
    expect(rows[1]).toEqual(['2', 'Транспорт', '', '1', '12.00', ''])
  })

  test('without lineColumns, the legacy table: `lineTotal` there is still the NET „Стойност"', () => {
    const { html } = buildInvoiceHtml(INVOICE as any, { name: 'ОРГ' } as any, { companyName: 'ДОСТАВЧИК' } as any,
      ['lineNo', 'description', 'quantity', 'lineTotal'], { locale: 'bg' })
    const { heads, rows } = pdfTable(html)
    expect(heads).toEqual(['No', 'Име', 'Кол.', 'Стойност'])
    expect(rows[0]).toEqual(['1', 'Болт М10х40', '2.5', '89.69'])
  })

  test('the totals box is the same with and without lineColumns', () => {
    const totals = (html: string) => html.slice(html.indexOf('<table class="totals">'))
    const legacy = buildInvoiceHtml(INVOICE as any, { name: 'ОРГ' } as any, {} as any, undefined, { locale: 'bg' })
    const grid = buildInvoiceHtml(INVOICE as any, { name: 'ОРГ' } as any, {} as any, undefined, { locale: 'bg', lineColumns: spec(['qty']) })
    expect(totals(grid.html)).toBe(totals(legacy.html))
  })
})

async function sheetRows(buf: Buffer): Promise<any[][]> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as any)
  const rows: any[][] = []
  wb.worksheets[0].eachRow((r) => { rows.push((r.values as any[]).slice(1)) })
  return rows
}

describe('the detailed Excel sheet', () => {
  const row = { ...INVOICE, contactName: 'ДОСТАВЧИК', amountPaid: 0, amountDue: 121.91 }

  test('with lineColumns: the same columns and order as the PDF, figures as numbers', async () => {
    const buf = await generateInvoicingSingleXLSX(row as any, 'detailed', ['number', 'quantity'], 'bg',
      spec(['tariffCode', 'qty', 'lineSubtotal', 'lineTotal']))
    const rows = await sheetRows(buf)
    const head = rows.findIndex((r) => r[0] === 'No')
    expect(rows[head]).toEqual(['No', 'Име', 'Тарифен код', 'Кол.', 'Стойност', 'Общо'])
    expect(rows[head + 1]).toEqual([1, 'Болт М10х40', '7318159095', 2.5, 89.69, 107.63])
    // The legacy `columns` still decides the field block above the table: the number, and nothing else of it.
    expect(rows.some((r) => String(r[0]).startsWith('Номер'))).toBe(true)
    expect(rows.some((r) => String(r[0]).startsWith('Контрагент'))).toBe(false)
  })

  test('without lineColumns, the legacy sheet', async () => {
    const buf = await generateInvoicingSingleXLSX(row as any, 'detailed', ['description', 'quantity', 'lineTotal'], 'bg')
    const rows = await sheetRows(buf)
    const head = rows.findIndex((r) => r[0] === 'Описание')
    expect(rows[head]).toEqual(['Описание', 'Кол.', 'Сума на ред'])
  })
})
