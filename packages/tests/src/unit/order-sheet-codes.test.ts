import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import ExcelJS from 'exceljs'
import { buildOrderSheetMarkdown } from 'reporting/pdf/order-sheet.pdf'
import { generateOrderSheetXLSX } from 'reporting/excel/order-sheet.excel'
import { buildCustomerOrderMarkdown } from 'reporting/pdf/customer-order.pdf'
import type { OrderSheetCtx } from 'reporting/order-sheet.i18n'
import type { CustomerOrderCtx } from 'reporting/customer-order.i18n'

/**
 * The order sheets with the order tree's code columns (`lineColumns` ⊆ code, tariffCode, 2026-12-10): the supplier
 * order's two sheets (ORDO: the supplier's and the internal one, as the PDF's markdown and as the workbook) and the
 * customer order's (ORDI). The codes print right after the article, in the order asked, and every row keeps the
 * header's number of cells: a continuation row or the unallocated remainder never moves a figure under another heading.
 *
 * ⚠ Without `lineColumns` every sheet prints exactly as before, byte for byte. The hashes in `BEFORE` were taken from
 * the builders as they were before the code columns (master a6165d33), over the fixtures below, in all four languages.
 * A deliberate change to one of these sheets updates its hash here, in the same commit: the failure prints the new one.
 *
 * Fake data only.
 */

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const LOCALES = ['bg', 'en', 'de', 'mk']

function orderCtx(over: Partial<OrderSheetCtx> = {}): OrderSheetCtx {
  return {
    generated: '2026-12-15',
    order: {
      orderNumber: 'ORDO-2026-00001', issueDate: new Date('2026-07-26'), expectedDate: new Date('2026-08-10'),
      notes: 'бележка', terms: 'Плащане до 30 дни',
    },
    group: {
      _id: 'g1',
      supplierId: 'sup1',
      reference: 'REF-77',
      lines: [
        {
          productId: 'p1', description: 'ВИНТ М4Х70 - DIN 963', sku: 'TST-00001', quantity: 1200, unit: 'pcs', expectedUnitPrice: 0.05,
          allocations: [
            // Two reservations, then one without any, then 200 nobody was given: every kind of continuation row.
            { _id: 'a1', warehouseId: 'wh1', quantity: 700, receivedQuantity: 100 },
            { _id: 'a2', warehouseId: 'wh2', quantity: 300, receivedQuantity: 0 },
          ],
        },
        // Nothing of its own: the article's name, SKU and unit; no allocation.
        { productId: 'p2', description: '', quantity: 50, unit: '', allocations: [] },
        // No article at all: its codes are blank.
        { description: 'Транспорт | доставка', quantity: 1, unit: 'pcs' },
      ],
    },
    org: { name: 'ПРОБА ООД', taxNumber: '123456786', vatNumber: 'BG123456786', email: 'office@proba.test', phone: '+359 2 000 0000' },
    supplierName: 'Beispiel Schrauben GmbH',
    supplierTaxId: 'DE123456',
    productInfo: {
      p1: { name: 'каталожно име', sku: 'CAT-1', unit: 'pcs', code: 'OLD-0001', tariffCode: '7318158100' },
      p2: { name: 'ГАЙКА М8 - DIN 934', sku: 'TST-00002', unit: 'kg', code: 'A|B*x*', tariffCode: '' },
    },
    warehouseNames: { wh1: 'Склад Тестоград', wh2: 'Склад София' },
    contactNames: { sup1: 'Beispiel Schrauben GmbH', c1: 'Клиент Едно', c2: 'Клиент Две' },
    reservations: { a1: [{ contactId: 'c1', quantity: 300 }, { contactId: 'c2', quantity: 200 }] },
    locale: 'bg',
    ...over,
  }
}

function customerCtx(over: Partial<CustomerOrderCtx> = {}, order: Record<string, unknown> = {}): CustomerOrderCtx {
  return {
    order: {
      orderNumber: 'ORDI-2026-00042', status: 'confirmed', issueDate: new Date('2026-11-16T00:00:00Z'),
      requestedDeliveryDate: '2026-11-20T00:00:00.000Z', currency: 'EUR', exchangeRate: 1.95583, notes: 'Бележка', terms: 'Условие',
      lines: [
        { productId: 'p1', description: 'ВИНТ М8Х25 - DIN 933', sku: 'TST-00001', quantity: 1000, unit: 'pcs', expectedUnitPrice: 7.31, pricePinned: true, taxRate: 19 },
        { productId: 'p2', description: '', quantity: 2.5, unit: '', expectedUnitPrice: 61.07 },
        { description: 'Без артикул', quantity: 1, unit: 'pcs' },
      ],
      ...order,
    },
    org: { name: 'ПРОБА ООД', taxId: '123456786', vatId: 'BG123456786' },
    customer: { name: 'Клиент Едно ЕООД', taxId: '987654321' },
    productInfo: {
      p1: { name: 'каталожно име', sku: 'CAT-1', unit: 'kg', code: '3800123456789', tariffCode: '7318158100' },
      // 25 characters: longer than a code kept on one line.
      p2: { name: 'ГАЙКА М8 - DIN 934', sku: 'TST-00002', unit: 'kg', code: 'ABCDEFGH-0123456789-XYZWV', tariffCode: '' },
    },
    locale: 'bg',
    generatedAt: new Date('2026-11-16T09:00:00Z'),
    ...over,
  }
}

/** The supplier order's sheet names the day it was made: today. */
const undated = (md: string) => md.replace(/\d{4}-\d{2}-\d{2}\*\n$/, 'TODAY*\n')

/** The rows of the markdown's tables, as cells. A pipe written `\|` belongs to its cell. */
const tableRows = (text: string) => text.split('\n').filter((l) => l.startsWith('|'))
  .map((l) => l.replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim()))
/** The lines table: its header, then its rows (the rule under the header left out). */
function linesTable(text: string): { header: string[]; rows: string[][] } {
  const rows = tableRows(text)
  const at = rows.findIndex((r) => r[0] === '№')
  return { header: rows[at], rows: rows.slice(at + 2) }
}

/** Every cell of the workbook with what it looks like, and every column's width: what "as before" means for a sheet. */
async function workbookDump(buffer: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as any)
  const out: unknown[] = []
  wb.eachSheet((ws) => {
    out.push(ws.name, (ws.columns ?? []).map((c) => c.width ?? null))
    ws.eachRow({ includeEmpty: true }, (row, r) => {
      row.eachCell({ includeEmpty: true }, (cell, c) => {
        out.push([r, c, cell.value ?? null, cell.numFmt ?? null, cell.font ?? null, cell.alignment ?? null])
      })
    })
  })
  return JSON.stringify(out)
}

async function workbookRows(buffer: Buffer): Promise<ExcelJS.Worksheet> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as any)
  return wb.worksheets[0]
}

/**
 * Re-taken on 2026-12-10, when every export's unit and quantity columns took the short words (owner: „Мяр." / „Кол.",
 * „UoM" / „Qty", „ME" / „Mge.", „Мер." / „Кол."; the internal sheet's „Res. Menge" became „Res. Mge."). With the old
 * words put back in `orderSheetI18n` and `customerOrderI18n`, every sheet hashed to its value from a6165d33 again. The
 * internal ORDO sheet as markdown heads no unit column, and its quantity was already „Кол." / „Qty": bg, en and mk kept
 * their hashes. The old ones of the 21 that changed, in this table's order: 9dfc81c8…, 01feb040…, 6738d3f0…, b8cc9ead…,
 * a126cf72…, a237a547…, bf1fc58e…, ecd5ac2b…, c16e929c…, 96d9f425…, 2c1660fe…, ca5b51da…, 7003ebb8…, 6d0c552c…,
 * dccce71d…, dd906e58…, c475fd6d…, a71c7919…, 571bbb71…, eff1bb50…, 65aa6ba9….
 *
 * The eight workbooks were re-taken on 2026-12-14, when a dotted rule began to fall between two lines (owner, #1226:
 * `LINE_RULE`, across every column of the line table, one rule under all the rows a line takes). A cell that carries a
 * border reads back with the workbook's default font (Calibri 11, which an unstyled cell is drawn in anyway), and this
 * dump reads the font: no value, number format or alignment moved. With the rule taken out, every workbook hashed to its
 * value before again: 47176cc0…, 32ed2556…, 0b44dfda…, 9f98fb7c…, fa853171…, 12d4f5b6…, b05229a5…, 0a03ac40…. The
 * markdown is the same: the PDF takes the rule in its stylesheet (`ORDER_SHEET_CSS`, `CUSTOMER_ORDER_CSS`).
 *
 * The eight internal ORDO sheets were re-taken on 2026-12-15, when the internal sheet began to print the order's terms
 * as the supplier's does (owner, #1253: a text prints whenever it holds one). The fixture's „Плащане до 30 дни" is one
 * line more under the notes, and nothing else moved: with that line taken out, the markdown hashed to its value before
 * again, and the old workbook's dump was the new one's less its last cell, in all four languages. The old ones, in this
 * table's order: 42194b47…, 8641122f…, 9d15789a…, 42c4eb31…, 4f059292…, 03a269de…, 753d2c8b…, f4962623….
 * The four internal workbooks were re-taken again on 2026-12-15 (#1254), when a unit price's number format became four
 * decimals at least and eight at most (`NUM_FMT.price`, `#,##0.0000####`): no value moved, and the supplier's sheet
 * prints no price. With `#,##0.0000` put back, every one hashed to its value after #1253 again: b51942aa…, 4f8b9e32…,
 * 9f666746…, 9094150e….
 */
const BEFORE: Record<string, string> = {
  'ordo-md:supplier:bg': '2e7dec6840fef5b62b66f8e4a104963a00ccffe9a83ceda80ab20f8b623dde41',
  'ordo-md:supplier:en': '8543f9dad440b01f84a7889a341a73e584bb171775540c7c436ee603df983ace',
  'ordo-md:supplier:de': '573757726ec832e02e63b678b620ed6fb042a5fb2f384b77e9f5f7cbd0074a6f',
  'ordo-md:supplier:mk': '341bce867658258139cf55fad6722a4c374831050360f0fbb18e3135be68fe09',
  'ordo-md:internal:bg': '413eaa8347cb966d20470c7001259b9e57b395882383e8829cb742b8b1a8bb8f',
  'ordo-md:internal:en': 'fc50a060fbc19fe81520831a9f47f5aaab05612cc2c94dbfa7f019ef3c788807',
  'ordo-md:internal:de': '63c12493b82ba4e51537d6e4edc1564a049d984c4e4e6c76df67bfbeb3535280',
  'ordo-md:internal:mk': '8a078ac4419fc133ed13e0fd249f26af728607d535cb7a348ea1fb764e9f40e0',
  'ordo-xlsx:supplier:bg': 'c04327d01a9a6566b76c8794d5a898f2ecff3cfc7bb47f30337991be636dcca5',
  'ordo-xlsx:supplier:en': '3219d0ba03da946d7dab52039366e50a5d3074a36b5a56d9ac15ea034d2e1483',
  'ordo-xlsx:supplier:de': '8b3ecb454bf0f6860c49e686df75b4490da7b388850911d1b2c00064892ea8bb',
  'ordo-xlsx:supplier:mk': '6be393498cb724e2d6744f8039b705859cec0cae1496243a95523c5b82abaed1',
  'ordo-xlsx:internal:bg': '15726fb87c07f3e839d64337fd55fcc266cd5f6c070bfd8ea50da414862d6e30',
  'ordo-xlsx:internal:en': '8430c2011e5f4f3109bc49d99e00747b94771b2028a217bea7dc65217443eadc',
  'ordo-xlsx:internal:de': '71c9959d5ba4ddd37e7b59955892c40bc70fb45410d39835408d3ff3b1f9d058',
  'ordo-xlsx:internal:mk': '6df839cdd509f29e1cf842114814c208c32485e9e857c1212dcb17b337768a4e',
  'ordi-md:confirmed:bg': 'ca8fcef81cd2059c001b4c8a80efe47cf0f0037f1b270ebcb5c0c91a173192d4',
  'ordi-md:confirmed:en': '84d1915e8147b7f5fb8213bc1ba680361e7b72c6ce0cf0b19ffd6625c251cd52',
  'ordi-md:confirmed:de': '91f398f63f1ce73ae40b067c42e65cd16f414686637799db00379597273eb408',
  'ordi-md:confirmed:mk': 'b1247146c5586f33195901e5c082a8df1c4680ad69fec53e5695694fd030a780',
  'ordi-md:draft:bg': '297a683f274e9584e391a216257111cf2ad934631d94450378b0ddbb91a7653d',
  'ordi-md:draft:en': '291b71f9b168f9fd84b5cd5f7946b6b97ee751c740f491a8e989a28cb0b54551',
  'ordi-md:draft:de': '9e37c58a055af56841470011ac9893a2ead9827020c0e07ec925f9933784e60c',
  'ordi-md:draft:mk': 'fd2f339f5e5d6f9d8a7f8eb372b71a9990606bf53e4ca3043d5df182cd164e90',
}

describe('without lineColumns, every order sheet prints as it always did', () => {
  it('the supplier order\'s two sheets as markdown, in every language', () => {
    for (const variant of ['supplier', 'internal'] as const) {
      for (const locale of LOCALES) {
        const key = `ordo-md:${variant}:${locale}`
        const md = undated(buildOrderSheetMarkdown(orderCtx({ locale }), variant))
        expect({ key, hash: sha(md) }).toEqual({ key, hash: BEFORE[key] })
        // No code column asked is none at all.
        expect(undated(buildOrderSheetMarkdown(orderCtx({ locale, lineColumns: [] }), variant))).toBe(md)
      }
    }
  })

  it('the supplier order\'s two workbooks, in every language', async () => {
    for (const variant of ['supplier', 'internal'] as const) {
      for (const locale of LOCALES) {
        const key = `ordo-xlsx:${variant}:${locale}`
        const dump = await workbookDump(await generateOrderSheetXLSX(orderCtx({ locale }), variant))
        expect({ key, hash: sha(dump) }).toEqual({ key, hash: BEFORE[key] })
        expect(await workbookDump(await generateOrderSheetXLSX(orderCtx({ locale, lineColumns: [] }), variant))).toBe(dump)
      }
    }
  })

  it('the customer order\'s sheet, confirmed and draft, in every language', () => {
    for (const status of ['confirmed', 'draft']) {
      for (const locale of LOCALES) {
        const key = `ordi-md:${status}:${locale}`
        const md = buildCustomerOrderMarkdown(customerCtx({ locale }, { status }))
        expect({ key, hash: sha(md) }).toEqual({ key, hash: BEFORE[key] })
        expect(buildCustomerOrderMarkdown(customerCtx({ locale, lineColumns: [] }, { status }))).toBe(md)
      }
    }
  })
})

describe('the supplier order\'s sheet with codes', () => {
  it('the supplier\'s: the codes right after the article, in the order asked; a line without an article prints none', () => {
    const { header, rows } = linesTable(buildOrderSheetMarkdown(orderCtx({ locale: 'en', lineColumns: ['tariffCode', 'code'] }), 'supplier'))
    expect(header).toEqual(['№', 'Product', 'Tariff code', 'Code', 'SKU', 'Qty', 'UoM', 'Unit price (offer)', 'Total (offer)', 'Delivery time'])
    expect(rows).toEqual([
      ['1', 'ВИНТ М4Х70 - DIN 963', '7318158100', 'OLD-0001', 'TST-00001', '1200', 'pcs', '', '', ''],
      // A code is text: its pipe and its asterisks are printed, not read.
      ['2', 'ГАЙКА М8 - DIN 934', '', 'A\\|B\\*x\\*', 'TST-00002', '50', 'kg', '', '', ''],
      ['3', 'Транспорт \\| доставка', '', '', '', '1', 'pcs', '', '', ''],
    ])
  })

  it('the internal one: every row as wide as its header, the codes only on a line\'s first row', () => {
    const md = buildOrderSheetMarkdown(orderCtx({ lineColumns: ['code', 'tariffCode'] }), 'internal')
    const { header, rows } = linesTable(md)
    expect(header).toEqual(['№', 'Продукт', 'Код', 'Тарифен код', 'Кол.', 'Склад', 'Разпределено', 'Получено', 'Резервирано за', 'Рез. кол.', 'Свободно'])
    expect(rows).toEqual([
      ['1', '**ВИНТ М4Х70 - DIN 963**', 'OLD-0001', '7318158100', '1200', 'Склад Тестоград', '700', '100', 'Клиент Едно', '300', '200'],
      ['', '', '', '', '', '', '', '', 'Клиент Две', '200', ''],
      ['', '', '', '', '', 'Склад София', '300', '0', '', '', '300'],
      // The remainder nobody was given: under the warehouse and the allocated quantity, as without codes.
      ['', '', '', '', '', '*Неразпределено*', '200', '', '', '', ''],
      ['2', '**ГАЙКА М8 - DIN 934**', 'A\\|B\\*x\\*', '', '50', '', '', '', '', '', ''],
      ['3', '**Транспорт \\| доставка**', '', '', '1', '', '', '', '', '', ''],
    ])
  })

  it('one code column is one column; and the supplier\'s sheet still names no warehouse and no client', () => {
    const md = buildOrderSheetMarkdown(orderCtx({ locale: 'de', lineColumns: ['code'] }), 'supplier')
    expect(linesTable(md).header).toEqual(['№', 'Produkt', 'Code', 'Art.-Nr.', 'Mge.', 'ME', 'Einzelpreis (Angebot)', 'Summe (Angebot)', 'Lieferzeit'])
    for (const internal of ['Склад Тестоград', 'Склад София', 'Клиент Едно', 'Клиент Две']) expect(md).not.toContain(internal)
  })

  it('a key that is not a code prints nothing: the sheet is what it was', () => {
    // The route refuses such a key (422); the sheet alone does not print what it does not know.
    for (const variant of ['supplier', 'internal'] as const) {
      expect(undated(buildOrderSheetMarkdown(orderCtx({ lineColumns: ['qty', 'gr:purchasePrice'] }), variant)))
        .toBe(undated(buildOrderSheetMarkdown(orderCtx(), variant)))
    }
  })
})

describe('the supplier order\'s workbook with codes', () => {
  // No widths are asserted: this streaming sheet commits its first rows before it sets `ws.columns`, so no column
  // width has ever reached the file (master's dump is the same: `BEFORE` covers it).
  it('the supplier\'s: the codes after the article, the quantity still right-aligned', async () => {
    const ws = await workbookRows(await generateOrderSheetXLSX(orderCtx({ locale: 'en', lineColumns: ['code'] }), 'supplier'))
    const header = ws.getRow(9)
    expect([1, 2, 3, 4, 5].map((c) => header.getCell(c).value)).toEqual(['№', 'Product', 'Code', 'SKU', 'Qty'])
    const first = ws.getRow(10)
    expect([1, 2, 3, 4, 5, 6].map((c) => first.getCell(c).value)).toEqual([1, 'ВИНТ М4Х70 - DIN 963', 'OLD-0001', 'TST-00001', 1200, 'pcs'])
    expect(first.getCell(5).alignment).toEqual({ horizontal: 'right' })
  })

  it('the internal one: the expected price keeps its four decimals and the remainder its italics, two columns along', async () => {
    const ws = await workbookRows(await generateOrderSheetXLSX(orderCtx({ lineColumns: ['code', 'tariffCode'] }), 'internal'))
    const header = ws.getRow(9)
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => header.getCell(c).value))
      .toEqual(['№', 'Продукт', 'Код', 'Тарифен код', 'Код', 'Кол.', 'Мяр.', 'Очаквана цена', 'Склад'])
    const first = ws.getRow(10)
    expect([3, 4, 8].map((c) => first.getCell(c).value)).toEqual(['OLD-0001', '7318158100', 0.05])
    expect(first.getCell(8).numFmt).toBe('#,##0.0000####')
    // The rows that continue the line leave its codes blank; the remainder nobody was given sits under the warehouse.
    let remainder: ExcelJS.Row | undefined
    ws.eachRow((row) => { if (row.getCell(9).value === 'Неразпределено') remainder = row })
    expect([3, 4, 10].map((c) => remainder!.getCell(c).value ?? '')).toEqual(['', '', 200])
    expect(remainder!.getCell(9).font?.italic).toBe(true)
  })
})

describe('the customer order\'s sheet with codes', () => {
  /** A code as its cell holds it: kept on one line. */
  const oneLine = (text: string) => `<span class="one-line">${text}</span>`

  it('the codes right after the article, in the order asked; a code too long for one line wraps as text', () => {
    const { header, rows } = linesTable(buildCustomerOrderMarkdown(customerCtx({ lineColumns: ['tariffCode', 'code'] })))
    // The article's code („Код") beside its SKU, which this sheet has always headed „Код" in Bulgarian.
    expect(header).toEqual(['№', 'Артикул', 'Тарифен код', 'Код', 'Код', 'Кол.', 'Мяр.'])
    expect(rows).toEqual([
      ['1', 'ВИНТ М8Х25 - DIN 933', oneLine('7318158100'), oneLine('3800123456789'), oneLine('TST-00001'), '1000', 'БР.'],
      ['2', 'ГАЙКА М8 - DIN 934', '', 'ABCDEFGH-0123456789-XYZWV', oneLine('TST-00002'), '2.5', 'КГ.'],
      ['3', 'Без артикул', '', '', '', '1', 'БР.'],
    ])
  })

  it('still no price, amount or total, in any language, with the codes on', () => {
    for (const locale of LOCALES) {
      const text = buildCustomerOrderMarkdown(customerCtx({ locale, lineColumns: ['code', 'tariffCode'] }))
      for (const figure of ['7.31', '7,31', '61.07', '61,07', 'EUR', '€', '1.95583']) {
        expect({ locale, figure, printed: text.includes(figure) }).toEqual({ locale, figure, printed: false })
      }
      // The five columns and the two codes: nothing else.
      expect(linesTable(text).rows.map((r) => r.length)).toEqual([7, 7, 7])
    }
  })
})
