import { describe, it, expect } from 'bun:test'
import ExcelJS from 'exceljs'
import { evaluateRenderedPage } from 'reporting/pdf/base.pdf'
import { LINE_GRID_CSS, LINE_SEPARATOR, SHEET_LINE_SEPARATOR_CSS } from 'reporting/pdf/line-grid'
import { HOUSE_CSS } from 'reporting/pdf/house-style'
import { buildInvoiceHtml } from 'reporting/pdf/invoice.pdf'
import { buildCompanionHtml, type CompanionDocData } from 'reporting/pdf/companion-doc.pdf'
import { buildStockMovementsHtml, type StockMovementData } from 'reporting/pdf/stock-movement.pdf'
import { buildOrderSheetMarkdown, ORDER_SHEET_CSS } from 'reporting/pdf/order-sheet.pdf'
import { buildCustomerOrderMarkdown, CUSTOMER_ORDER_CSS } from 'reporting/pdf/customer-order.pdf'
import type { OrderSheetCtx } from 'reporting/order-sheet.i18n'
import type { CustomerOrderCtx } from 'reporting/customer-order.i18n'
import { GRID_BORDER, LINE_RULE, styleDataCells } from 'reporting/excel/base.excel'
import { generateInvoicingSingleXLSX } from 'reporting/excel/invoicing-single.excel'
import { generateCompanionDocXLSX } from 'reporting/excel/companion-doc.excel'
import { generateOrderSheetXLSX } from 'reporting/excel/order-sheet.excel'

/**
 * Every printed document's line items are ruled apart by a dotted line (owner, 2026-12-14, #1226), in the PDF and in
 * the document's Excel sheet: between two lines only, never above the first (the heading's rule is there) or under the
 * last (the solid rule that closes the table is), one rule under all the rows a line takes. One value for every form
 * (`pdf/line-grid.ts`, `LINE_SEPARATOR`) and one for every sheet (`excel/base.excel.ts`, `LINE_RULE`), in one grey.
 *
 * The forms are asserted as Chrome lays them out for printing, every stylesheet applied: a rule in the CSS proves nothing
 * if another outranks it, and on the markdown sheets the renderer's own solid rules would (`SHEET_LINE_SEPARATOR_CSS`).
 * The list and report exports are not documents: they keep their own look.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const RENDER_TIMEOUT = 120_000

/** The rule as Chrome computes it, and the grey both media draw it in. */
const DOTTED = 'dotted 1px rgb(119, 119, 119)'
const SOLID_BLACK = 'solid 1px rgb(0, 0, 0)'
const NONE = 'none'

// ── Fixtures: fake data only ──

const LINES = [
  { description: 'Болт тестов М8', quantity: 10, unit: 'pcs', unitPrice: 1.5, taxRate: 20, lineTotal: 18 },
  // Long enough to wrap over several rows of text in every form: it still gets ONE rule, under all of it.
  { description: `Шайба проба ${'с много дълго име, което се пренася '.repeat(4)}`, quantity: 2.5, unit: 'kg', unitPrice: 4, taxRate: 20, lineTotal: 12 },
  { description: 'Гайка М8 - DIN 934', quantity: 100, unit: 'pcs', unitPrice: 0.12, taxRate: 20, lineTotal: 14.4 },
]

const ORG = { name: 'ПРИМЕР ТЕСТ ООД', taxNumber: '000000017', addresses: [{ street: 'ул. Тестова 1', city: 'Тестоград', isDefault: true }] }
const CONTACT = { companyName: 'КЛИЕНТ ПРОБА ЕООД', taxNumber: '000000025' }

const INVOICE = {
  type: 'invoice', direction: 'outgoing', status: 'sent', invoiceNumber: 'INV-2026-00001', issueDate: new Date('2026-12-14T10:00:00Z'),
  currency: 'EUR', subtotal: 37, taxTotal: 7.4, total: 44.4, lines: LINES, paymentMethod: 'bank_transfer',
}

/** The invoice form with the grid's columns, printed in two bands: each band is a line table of its own. */
const GRID_COLUMNS = { keys: ['description', 'qty', 'unit', 'unitPrice', 'taxRate', 'lineSubtotal', 'lineTotal'] }
const BANDS = { landscape: true, fontPt: 6, bands: [['qty', 'unit', 'unitPrice'], ['taxRate', 'lineSubtotal', 'lineTotal']] }

function companion(kind: CompanionDocData['kind'], lines = LINES): CompanionDocData {
  return {
    kind,
    number: kind === 'certificate' ? 'CERT-2026-00007' : 'PPP-2026-00011',
    date: new Date('2026-12-14T10:00:00Z'),
    recipient: { name: 'КЛИЕНТ ПРОБА ЕООД', city: 'Пробоград', address: 'бул. Пробен 2', taxId: '000000025' },
    supplier: { name: 'ПРИМЕР ТЕСТ ООД', city: 'Тестоград', address: 'ул. Тестова 1', taxId: '000000017' },
    lines: lines.map((l) => ({ name: l.description, unit: l.unit, quantity: l.quantity })),
    sourceDocs: [{ label: 'Фактура', number: 'INV-2026-00001', date: new Date('2026-12-14T10:00:00Z') }],
    additionalInfo: '',
    preparedBy: 'Оператор Тест',
    locale: 'bg',
  }
}

function movement(over: Partial<StockMovementData> = {}): StockMovementData {
  return {
    number: 'SM-2026-00041', date: new Date('2026-12-14T10:00:00Z'), type: 'receipt', to: { name: 'Склад Център' },
    lines: LINES.map((l) => ({ name: l.description, unit: l.unit, quantity: l.quantity, unitPrices: [l.unitPrice, l.unitPrice * 2] })),
    locale: 'bg',
    ...over,
  }
}

const invoiceForm = (over: Record<string, unknown>, options: Record<string, unknown> = {}) =>
  buildInvoiceHtml({ ...INVOICE, ...over } as any, ORG as any, CONTACT as any, undefined, { locale: 'bg', ...options })

/** Every document a line-grid form prints, each as its builder hands it to the renderer. */
const DOCUMENTS: Record<string, () => { html: string; css: string }> = {
  ...Object.fromEntries(['invoice', 'proforma', 'offer', 'credit_note', 'debit_note', 'cash_sale', 'cash_storno', 'payment_receipt', 'payment_storno']
    .map((type) => [type, () => invoiceForm({ type })])),
  'bill': () => invoiceForm({ direction: 'incoming' }),
  'draft': () => invoiceForm({ type: 'proforma', status: 'draft' }, { locale: 'en' }),
  'the grid\'s columns, in two bands': () => invoiceForm({}, { copyMark: 'original', lineColumns: GRID_COLUMNS, linePlan: BANDS }),
  'certificate': () => buildCompanionHtml(companion('certificate')),
  'handover protocol': () => buildCompanionHtml(companion('ppprotocol')),
  'stock movement': () => buildStockMovementsHtml([movement()]),
  'stock movement, one price': () => buildStockMovementsHtml([movement({ prices: [{ kind: 'selling' }] })]),
  'stock movement, a price list': () => buildStockMovementsHtml([movement({ prices: [{ kind: 'selling' }, { kind: 'booked' }] })]),
  'a bill\'s two receipts, a page each': () => buildStockMovementsHtml([movement(), movement({ number: 'SM-2026-00042' })]),
}

/**
 * The ones Chrome draws: one per stylesheet the forms put together (every invoicing kind prints with the invoice's, both
 * companions with theirs), and how many line tables each holds.
 */
const DRAWN: Record<string, number> = {
  'invoice': 2, // the original and its copy
  'the grid\'s columns, in two bands': 2,
  'handover protocol': 1,
  'stock movement': 1,
  'stock movement, a price list': 1,
  'a bill\'s two receipts, a page each': 2,
}

const ORDER_CTX: OrderSheetCtx = {
  order: { orderNumber: 'ORDO-2026-00001', issueDate: new Date('2026-07-26'), notes: 'бележка' },
  group: {
    _id: 'g1', supplierId: 'sup1',
    lines: [
      // Four rows: two reservations of one allocation, another allocation, the remainder nobody was given.
      { productId: 'p1', description: 'ВИНТ М4Х70 - DIN 963', quantity: 1200, unit: 'pcs', allocations: [
        { _id: 'a1', warehouseId: 'wh1', quantity: 700, receivedQuantity: 100 },
        { _id: 'a2', warehouseId: 'wh2', quantity: 300, receivedQuantity: 0 },
      ] },
      // One row: no allocation.
      { productId: 'p2', description: '', quantity: 50, unit: 'kg', allocations: [] },
      // Two rows: one allocation and its remainder.
      { description: 'Транспорт', quantity: 10, unit: 'pcs', allocations: [{ _id: 'a3', warehouseId: 'wh1', quantity: 4, receivedQuantity: 0 }] },
    ],
  },
  org: { name: 'ПРОБА ООД', taxNumber: '123456786' },
  supplierName: 'Beispiel Schrauben GmbH',
  productInfo: { p1: { name: 'каталожно име', sku: 'TST-00001', unit: 'pcs' }, p2: { name: 'ГАЙКА М8 - DIN 934', sku: 'TST-00002', unit: 'kg' } },
  warehouseNames: { wh1: 'Склад Тестоград', wh2: 'Склад София' },
  contactNames: { c1: 'Клиент Едно', c2: 'Клиент Две' },
  reservations: { a1: [{ contactId: 'c1', quantity: 300 }, { contactId: 'c2', quantity: 200 }] },
  locale: 'bg',
} as any

/** The internal sheet's rows, line by line: 4, 1 and 2. The rule falls under the 4th and the 5th row only. */
const INTERNAL_RULED = [
  { above: false, below: false }, { above: false, below: false }, { above: false, below: false }, { above: false, below: true },
  { above: true, below: true },
  { above: true, below: false }, { above: false, below: false },
]

const CUSTOMER_CTX: CustomerOrderCtx = {
  order: {
    orderNumber: 'ORDI-2026-00042', status: 'confirmed', issueDate: new Date('2026-11-16T00:00:00Z'),
    lines: LINES.map((l) => ({ description: l.description, quantity: l.quantity, unit: l.unit })),
  },
  org: { name: 'ПРОБА ООД', taxId: '123456786' },
  customer: { name: 'Клиент Едно ЕООД', taxId: '987654321' },
  productInfo: {},
  locale: 'bg',
  generatedAt: new Date('2026-11-16T09:00:00Z'),
} as any

// ── In Chrome ──

interface RowEdges { above: string[]; below: string[] }
interface TableEdges { head: string[]; rows: RowEdges[] }

/**
 * Every line table's heading rule and, per body row, the distinct borders its cells (and the row itself, above it)
 * draw: one entry when they all agree. `none` for no border. `tables` is the selector of the tables to read.
 */
const edgesOf = (tables: string) => `(() => {
  const border = (el, side) => {
    const s = getComputedStyle(el)
    const style = s['border' + side + 'Style']
    return style === 'none' || style === 'hidden' ? 'none' : style + ' ' + s['border' + side + 'Width'] + ' ' + s['border' + side + 'Color']
  }
  const distinct = (els, side) => [...new Set(els.map((el) => border(el, side)))]
  return [...document.querySelectorAll(${JSON.stringify(tables)})].map((table) => ({
    head: table.tHead ? distinct([...table.tHead.rows[0].cells], 'Bottom') : [],
    rows: [...table.tBodies[0].rows].map((row) => ({ above: distinct([row, ...row.cells], 'Top'), below: distinct([...row.cells], 'Bottom') })),
  }))
})()`

/** Whether an edge is the dotted rule, on every cell of the row: true, false, or the borders found when they disagree. */
const ruled = (edge: string[]) => edge.length === 1 && edge[0] === DOTTED ? true : edge.includes(DOTTED) ? edge : false

describe('the PDF forms: a dotted rule between two lines', () => {
  it('is one value, lighter than the solid rules: dotted, in a mid grey', () => {
    expect(LINE_SEPARATOR).toBe('1px dotted #777')
    expect(LINE_GRID_CSS).toContain(`table.lines tbody tr:not(:last-child) td { border-bottom: ${LINE_SEPARATOR}; }`)
  })

  it('every document a form prints carries it in its stylesheet', () => {
    for (const [name, build] of Object.entries(DOCUMENTS)) expect({ name, ruled: build().css.includes(LINE_GRID_CSS) }).toEqual({ name, ruled: true })
  })

  for (const [name, count] of Object.entries(DRAWN)) {
    it(`${name}: drawn between every two lines of each line table, none above the first, solid under the last`, async () => {
      const { html, css } = DOCUMENTS[name]!()
      const tables = await evaluateRenderedPage<TableEdges[]>(html, { css }, edgesOf('table.lines'))
      expect(tables.length).toBe(count)
      for (const table of tables) {
        expect(table.head).toEqual([SOLID_BLACK])
        expect(table.rows.length).toBe(LINES.length)
        table.rows.forEach((row, i) => {
          expect({ i, above: row.above }).toEqual({ i, above: [NONE] })
          expect({ i, below: row.below }).toEqual({ i, below: [i < LINES.length - 1 ? DOTTED : SOLID_BLACK] })
        })
      }
    }, RENDER_TIMEOUT)
  }

  it('a document of one line prints no dotted rule: the line closes the table', async () => {
    const { html, css } = buildCompanionHtml(companion('ppprotocol', LINES.slice(0, 1)))
    const [table] = await evaluateRenderedPage<TableEdges[]>(html, { css }, edgesOf('table.lines'))
    expect(table!.rows).toEqual([{ above: [NONE], below: [SOLID_BLACK] }])
  }, RENDER_TIMEOUT)
})

describe('the sheets printed from markdown: the same rule, on their line table only', () => {
  it('each sheet prints with it', () => {
    expect(ORDER_SHEET_CSS).toContain(SHEET_LINE_SEPARATOR_CSS)
    expect(CUSTOMER_ORDER_CSS).toContain(SHEET_LINE_SEPARATOR_CSS)
    expect(SHEET_LINE_SEPARATOR_CSS).toContain(LINE_SEPARATOR)
  })

  /** The page's tables: the parties' first, then the lines'. */
  async function sheetTables(markdown: string, css: string): Promise<TableEdges[]> {
    const tables = await evaluateRenderedPage<TableEdges[]>(markdown, { css }, edgesOf('body > table'))
    expect(tables.length).toBe(2)
    // The parties' table keeps the sheet's own rules: no dotted one anywhere.
    expect(JSON.stringify(tables[0])).not.toContain('dotted')
    // Nor does the heading of the lines.
    expect(tables[1]!.head).not.toContain(DOTTED)
    return tables
  }

  /** Per body row of the line table: whether the dotted rule is drawn above it and under it, on both sides of the edge. */
  const placement = (table: TableEdges) => table.rows.map((row) => ({ above: ruled(row.above), below: ruled(row.below) }))

  it('the supplier order\'s sheet for the supplier', async () => {
    const [, lines] = await sheetTables(buildOrderSheetMarkdown(ORDER_CTX, 'supplier'), ORDER_SHEET_CSS)
    expect(placement(lines!)).toEqual([{ above: false, below: true }, { above: true, below: true }, { above: true, below: false }])
  }, RENDER_TIMEOUT)

  it('the internal sheet: one rule under all the rows a line takes; between them, the sheet\'s own solid rules', async () => {
    const [, lines] = await sheetTables(buildOrderSheetMarkdown(ORDER_CTX, 'internal'), ORDER_SHEET_CSS)
    expect(placement(lines!)).toEqual(INTERNAL_RULED)
    // The first line's four rows: three edges inside it, each the renderer's solid grey.
    for (const row of lines!.rows.slice(1, 4)) {
      expect(row.above.length).toBe(1)
      expect(row.above[0]).toMatch(/^solid 1px /)
    }
  }, RENDER_TIMEOUT)

  it('the customer order\'s sheet', async () => {
    const [, lines] = await sheetTables(buildCustomerOrderMarkdown(CUSTOMER_CTX), CUSTOMER_ORDER_CSS)
    expect(placement(lines!)).toEqual([{ above: false, below: true }, { above: true, below: true }, { above: true, below: false }])
  }, RENDER_TIMEOUT)
})

describe('the list and report exports keep their own look', () => {
  it('their stylesheet carries no line rule', () => {
    expect(HOUSE_CSS).not.toContain(LINE_SEPARATOR)
    expect(HOUSE_CSS).not.toContain('dotted')
  })

  it('a data row of a list sheet is boxed in the grid on every side, as before', () => {
    const row = new ExcelJS.Workbook().addWorksheet('list').addRow(['A', 1])
    styleDataCells(row, ['text', 'money'], false)
    expect(row.getCell(1).border).toEqual(GRID_BORDER)
    expect(row.getCell(2).border).toEqual(GRID_BORDER)
  })
})

// ── The Excel sheets ──

/** A border side as `<style> <argb>`, `-` for none. */
const side = (b: Partial<ExcelJS.Border> | undefined) => (b?.style ? `${b.style} ${b.color?.argb ?? ''}` : '-')
const DOTTED_X = side(LINE_RULE)
const GRID_X = side(GRID_BORDER.top)

async function firstSheet(buffer: Buffer): Promise<ExcelJS.Worksheet> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as any)
  return wb.worksheets[0]!
}

/** The distinct borders of one side over the first `width` cells of a row: one entry when they all agree. */
function rowSide(row: ExcelJS.Row, width: number, which: 'top' | 'bottom' | 'left' | 'right'): string[] {
  const out = new Set<string>()
  for (let c = 1; c <= width; c++) out.add(side(row.getCell(c).border?.[which]))
  return [...out]
}

/** The rows whose first cell is a line's number, in order. */
function numberedRows(ws: ExcelJS.Worksheet): ExcelJS.Row[] {
  const rows: ExcelJS.Row[] = []
  ws.eachRow((row) => { if (typeof row.getCell(1).value === 'number') rows.push(row) })
  return rows
}

describe('the Excel sheets: a dotted border between two line rows', () => {
  it('is one value: dotted, in the grey the PDF draws it in', () => {
    expect(LINE_RULE).toEqual({ style: 'dotted', color: { argb: 'FF777777' } })
    expect(LINE_SEPARATOR.endsWith('#777')).toBe(true)
  })

  /** A boxed line table (the invoicing document's, the companions'): its frame and the grid's sides stay. */
  function expectRuledGrid(rows: ExcelJS.Row[], width: number) {
    expect(rows.length).toBe(LINES.length)
    rows.forEach((row, i) => {
      const at = { i, top: rowSide(row, width, 'top'), bottom: rowSide(row, width, 'bottom') }
      expect(at).toEqual({ i, top: [i === 0 ? GRID_X : DOTTED_X], bottom: [i === rows.length - 1 ? GRID_X : DOTTED_X] })
      expect(rowSide(row, width, 'left')).toEqual([GRID_X])
      expect(rowSide(row, width, 'right')).toEqual([GRID_X])
    })
  }

  it('the invoicing document, the legacy columns and the grid\'s', async () => {
    const row = { ...INVOICE, contactName: 'КЛИЕНТ ПРОБА ЕООД' } as any
    const legacy = await firstSheet(await generateInvoicingSingleXLSX(row, 'detailed', undefined, 'bg'))
    // #1251: an issued invoice prints as the ОРИГИНАЛ and a copy, and each copy's table is ruled alike.
    const copies = (rows: ExcelJS.Row[]) => [rows.slice(0, LINES.length), rows.slice(LINES.length)]
    for (const copy of copies(numberedRows(legacy))) expectRuledGrid(copy, 8)
    const grid = await firstSheet(await generateInvoicingSingleXLSX(row, 'detailed', undefined, 'bg', GRID_COLUMNS))
    for (const copy of copies(numberedRows(grid))) expectRuledGrid(copy, 8)
    // The totals under the table keep the grid.
    const totals = legacy.getRow(numberedRows(legacy).at(-1)!.number + 1)
    expect(rowSide(totals, 8, 'top').filter((s) => s !== '-')).toEqual([GRID_X])
  })

  it('the certificate and the handover protocol', async () => {
    for (const kind of ['certificate', 'ppprotocol'] as const) {
      const ws = await firstSheet(await generateCompanionDocXLSX(companion(kind)))
      expectRuledGrid(numberedRows(ws), 5)
    }
  })

  it('a document of one line has no dotted border: its row is boxed as before', async () => {
    const ws = await firstSheet(await generateCompanionDocXLSX(companion('ppprotocol', LINES.slice(0, 1))))
    const [only] = numberedRows(ws)
    expect([rowSide(only!, 5, 'top'), rowSide(only!, 5, 'bottom')]).toEqual([[GRID_X], [GRID_X]])
  })

  it('the supplier order\'s sheet for the supplier, which draws no grid: the dotted edges alone', async () => {
    const ws = await firstSheet(await generateOrderSheetXLSX(ORDER_CTX, 'supplier'))
    const rows = numberedRows(ws)
    expect(rows.map((row) => [rowSide(row, 8, 'top'), rowSide(row, 8, 'bottom')])).toEqual([
      [['-'], [DOTTED_X]],
      [[DOTTED_X], [DOTTED_X]],
      [[DOTTED_X], ['-']],
    ])
  })

  it('the internal sheet: one rule under all the rows a line takes', async () => {
    const ws = await firstSheet(await generateOrderSheetXLSX(ORDER_CTX, 'internal'))
    let header = 0
    ws.eachRow((row, r) => { if (row.getCell(1).value === '№') header = r })
    const rows = INTERNAL_RULED.map((_, k) => ws.getRow(header + 1 + k))
    const at = (edge: string[]) => (edge.length === 1 && edge[0] === DOTTED_X ? true : edge.includes(DOTTED_X) ? edge : false)
    expect(rows.map((row) => ({ above: at(rowSide(row, 12, 'top')), below: at(rowSide(row, 12, 'bottom')) }))).toEqual(INTERNAL_RULED)
    // The rows of the next block (the notes) are the sheet's own again.
    expect(rowSide(ws.getRow(header + 1 + INTERNAL_RULED.length), 12, 'top')).toEqual(['-'])
  })
})
