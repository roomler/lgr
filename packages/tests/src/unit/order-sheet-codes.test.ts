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

const BEFORE: Record<string, string> = {
  'ordo-md:supplier:bg': '9dfc81c83642e65fd77baaaed95dbb63264ff77585883381a975bd53769a8406',
  'ordo-md:supplier:en': '01feb0407b988b77a18f26775bc64d186ed36453f70cce058927336b84dd6d02',
  'ordo-md:supplier:de': '6738d3f0e60de3032fc34f35a76fd1d6156a67076e94b66fe95bd574b5fab87f',
  'ordo-md:supplier:mk': 'b8cc9ead3553dd56f960b66114aef6bd739da2c14cd63a15fe8ebe75ed41a76b',
  'ordo-md:internal:bg': '42194b47060bad4a8b19d8a2fd6627f9be4fdff9d557a7081d0ba81a945c46bd',
  'ordo-md:internal:en': '8641122fe958f44665c0fc3c6c482c373dc7f3b5697820e9e1df39e2c98d5d1c',
  'ordo-md:internal:de': 'a126cf7225241595da3684c29ce10bfb88c3dc9874593f4f309f48bdd194cb00',
  'ordo-md:internal:mk': '42c4eb31d83a643e11d1ea8467691ce248e4d30ce39cca915fd0cfef6f9574ec',
  'ordo-xlsx:supplier:bg': 'a237a5472707f1834fad983a7f6078708d9d541c23038806b1d7099087f45fc2',
  'ordo-xlsx:supplier:en': 'bf1fc58e89f26619ce2bcc90947cc090fc9dda5aa94f689ef7fc87b8a8fce5ee',
  'ordo-xlsx:supplier:de': 'ecd5ac2bc2620278844e5d81bb4ce54f45ce47cafdd577132c286a227de3b94f',
  'ordo-xlsx:supplier:mk': 'c16e929c61340cbb0e82913729f80a5f24aa4e80731cc4e0b76025f4180b249a',
  'ordo-xlsx:internal:bg': '96d9f425594723a526a36ff7f0a43bdf1b5cc23327225521293be7f6d4181c59',
  'ordo-xlsx:internal:en': '2c1660fe7199172bc666e5deb49bbc8f0eca6ccb9046cfc45500ff247700f828',
  'ordo-xlsx:internal:de': 'ca5b51da4e34d5b3e2075867f0ccb1ef0fa50b10f830eba6be8c137d373b5cc2',
  'ordo-xlsx:internal:mk': '7003ebb8d6d662513a1b57f56979b8fd73d0c8a96253028d3a8fee99b01d1ef7',
  'ordi-md:confirmed:bg': '6d0c552c7214e5eb4d4ba09eef062ca8c5bc0e06ee06c2fee650f4dec059c0d9',
  'ordi-md:confirmed:en': 'dccce71d1b60916df3359a9c48a4aa7f232bd99f4f8b57023d2d1c65233d3d16',
  'ordi-md:confirmed:de': 'dd906e5878c67cd9e9c6b60468c16ac3ec752aaaeafd2dccbfb000378d513fc1',
  'ordi-md:confirmed:mk': 'c475fd6d685bc2bec6172ebf038efd1551e989df26e50593b4df6b996b95d811',
  'ordi-md:draft:bg': 'a71c7919ba24daa9b7ace507e44e07491bac742d55240561e2aa5c43e65f14d0',
  'ordi-md:draft:en': '571bbb71c8352aa213d56ae3515396d0ff30a1d9a11968800df05354ae0ae71f',
  'ordi-md:draft:de': 'eff1bb50e80948f635fb1d3efc019a1a5f43160e192bb1f369522794b03326a5',
  'ordi-md:draft:mk': '65aa6ba9826d14154eed53f04dc09d3605768dc754a4d7207cda8f30686084fa',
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
    expect(header).toEqual(['№', 'Product', 'Tariff code', 'Code', 'SKU', 'Qty', 'Unit', 'Unit price (offer)', 'Total (offer)', 'Delivery time'])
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
    expect(linesTable(md).header).toEqual(['№', 'Produkt', 'Code', 'Art.-Nr.', 'Menge', 'Einheit', 'Einzelpreis (Angebot)', 'Summe (Angebot)', 'Lieferzeit'])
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
      .toEqual(['№', 'Продукт', 'Код', 'Тарифен код', 'Код', 'Кол.', 'Мярка', 'Очаквана цена', 'Склад'])
    const first = ws.getRow(10)
    expect([3, 4, 8].map((c) => first.getCell(c).value)).toEqual(['OLD-0001', '7318158100', 0.05])
    expect(first.getCell(8).numFmt).toBe('#,##0.0000')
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
    expect(header).toEqual(['№', 'Артикул', 'Тарифен код', 'Код', 'Код', 'Количество', 'Мярка'])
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
