/**
 * Where a document's `lineColumns` table prints (2026-12-10): the grid's columns can be far wider than an upright A4
 * page (a bill with its article columns and every price level is thirty-one), and nothing may be wider than the page:
 * Chrome prints such a page shrunk, all of it. `print-line-fit.ts` measures each step (upright 8.5pt, landscape 8.5pt,
 * 7pt, 6pt) and, when none holds, splits the columns into bands, a table each.
 *
 * The Chrome cases measure with the fonts of the machine that runs them (CI and the server: DejaVu Sans), and assert
 * only what must hold whatever the font: every table within the page, the description keeping its minimum, every
 * column printed once and in order. Which step a selection lands on is the font's.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { describe, expect, test } from 'bun:test'
import { PRINT_LINE_COLUMN_KEYS, LINE_COLUMN_KEYS } from 'config/print-line-columns'
import { evaluateRenderedPage } from 'reporting/pdf/base.pdf'
import { buildInvoiceHtml, generateInvoicePDF } from 'reporting/pdf/invoice.pdf'
import { DESCRIPTION_MIN_MM, fitPrintLinePlan, printableWidthMm, tableFits } from 'reporting/pdf/print-line-fit'
import { PRINT_LINE_STEPS, bandableKeys, packBands, printLineTableHtml, type PrintLinePlan } from 'reporting/pdf/print-line-table'
import type { PrintArticle, PrintLineSpec } from 'reporting/print-line-columns'

const RENDER_TIMEOUT = 180_000
const LOCALES = ['bg', 'en', 'de', 'mk']

const LONG = 'АНКЕРЕН БОЛТ С ГАЙКА И ШАЙБА ЗА БЕТОН М16Х250 - DIN 529 - 5.8 - ГОРЕЩО ПОЦИНКОВАН (HDG) С ДЪЛГО ОПИСАНИЕ'
/** Sixty characters and nothing a line may break at. */
const CODE60 = 'DIN933M16X250ZN88HDGKODNADOSTAVCHIKA00012345678901234567890W'
const TIERS = ['Доставна цена', 'Цена на едро', ...Array.from({ length: 11 }, (_, n) => `Цена ${n}`)]

/** Every figure as wide as a document's figures get: a seven-digit amount, a five-digit price. */
const articles = new Map<string, PrintArticle>([
  ['a1', {
    code: CODE60, tariffCode: '7318158100', type: 'finished_product', category: 'Анкерни болтове и шпилки за бетон и зидария',
    unit: 'kg', purchasePrice: 12345.6789, sellingPrice: 12345.6789, taxRate: 20,
    priceTiers: TIERS.map((name) => ({ name, finalPrice: 12345.6789 })),
  }],
])
const warehouses = new Map([['w1', 'Основен склад Тестоград Промишлена зона Север']])
const wideLine = (description: string) => ({
  productId: 'a1', warehouseId: 'w1', description, unit: 'pcs', quantity: 12345.678, unitPrice: 12345.6789, discount: 12.5,
  taxRate: 20, taxAmount: 246913.58, lineTotal: 1481481.47,
})
const usualLine = { productId: 'a1', description: 'Болт М10х40 - DIN 931 - 8.8 - ZN', unit: 'pcs', quantity: 100, unitPrice: 0.4123, taxRate: 20, taxAmount: 8.25, lineTotal: 49.48 }

/** A sales invoice prints two copies, a bill one: both kinds are measured. */
function pageOf(keys: readonly string[], locale: string, lines: any[], direction: 'outgoing' | 'incoming' = 'outgoing') {
  const spec: PrintLineSpec = { keys, articles, warehouses }
  const build = (plan?: PrintLinePlan) => buildInvoiceHtml({
    invoiceNumber: 'INV-2026-00001', type: 'invoice', direction, status: direction === 'incoming' ? 'received' : 'sent',
    issueDate: new Date('2026-05-04'), currency: 'EUR', subtotal: 1, taxTotal: 1, total: 1, lines,
  } as any, { name: 'ПРОБА ООД' } as any, { companyName: 'ТЕСТ ТЕХНИК АД' } as any, undefined, { locale, lineColumns: spec, linePlan: plan })
  return { spec, build, keys: bandableKeys(spec, locale) }
}

const MEASURE = `(() => ({
  body: document.body.getBoundingClientRect().width,
  tables: [...document.querySelectorAll('table.lines')].map((t) => ({
    width: t.getBoundingClientRect().width,
    cols: [...t.querySelectorAll('thead th')].map((th) => th.getBoundingClientRect().width),
    heads: [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim()),
  })),
}))()`

interface Measured { body: number; tables: { width: number; cols: number[]; heads: string[] }[] }

async function printed(build: (plan?: PrintLinePlan) => { html: string; css: string }, plan: PrintLinePlan): Promise<Measured> {
  const { html, css } = build(plan)
  return evaluateRenderedPage<Measured>(html, { css: `${css}\nbody { width: ${printableWidthMm(plan.landscape)}mm !important; }` }, MEASURE)
}

describe('bands, as built (no Chrome)', () => {
  test('packed in order, as many as the width holds; a column wider than that gets a band of its own', () => {
    expect(packBands(['a', 'b', 'c', 'd', 'e'], [40, 40, 40, 40, 40], 100)).toEqual([['a', 'b'], ['c', 'd'], ['e']])
    expect(packBands(['a', 'b', 'c'], [30, 150, 30], 100)).toEqual([['a'], ['b'], ['c']])
    expect(packBands(['a', 'b'], [50, 50], 100)).toEqual([['a', 'b']])
    expect(packBands([], [], 100)).toEqual([])
  })

  test('each band repeats the line number and the description, then its columns in the order given', () => {
    const spec: PrintLineSpec = { keys: ['qty', 'unitPrice', 'code', 'lineTotal'], articles, warehouses }
    const html = printLineTableHtml([usualLine], spec, 'en', { landscape: true, fontPt: 6, bands: [['qty', 'unitPrice'], ['code', 'lineTotal']] })
    const heads = [...html.matchAll(/<thead><tr>([\s\S]*?)<\/tr><\/thead>/g)].map((m) => [...m[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
      .map((c) => c[1].replace(/<[^>]+>/g, '')))
    expect(heads).toEqual([['No', 'Description', 'Qty', 'Price'], ['No', 'Description', 'Code', 'Total']])
    expect(html.match(/<table class="lines pt-6">/g)?.length).toBe(2)
  })

  test('without bands, one table in the step\'s type; unplanned, the form\'s own 8.5pt', () => {
    const spec: PrintLineSpec = { keys: ['qty'], articles, warehouses }
    expect(printLineTableHtml([usualLine], spec, 'bg', { landscape: true, fontPt: 7 }).match(/<table class="[^"]*"/g)).toEqual(['<table class="lines pt-7"'])
    expect(printLineTableHtml([usualLine], spec, 'bg').match(/<table class="[^"]*"/g)).toEqual(['<table class="lines pt-8-5"'])
  })

  test('the steps: upright at the form\'s size first, then landscape, then smaller type', () => {
    expect(PRINT_LINE_STEPS).toEqual([
      { landscape: false, fontPt: 8.5 }, { landscape: true, fontPt: 8.5 }, { landscape: true, fontPt: 7 }, { landscape: true, fontPt: 6 },
    ])
    expect(printableWidthMm(false)).toBe(174)
    expect(printableWidthMm(true)).toBe(261)
  })
})

describe('the grid columns as Chrome prints them', () => {
  test('a usual selection prints upright, in the form\'s own type', async () => {
    for (const locale of LOCALES) {
      const { build, keys } = pageOf(['code', 'qty', 'unit', 'unitPrice', 'lineSubtotal', 'lineTotal'], locale, [usualLine])
      expect({ locale, plan: await fitPrintLinePlan(build, keys) }).toEqual({ locale, plan: PRINT_LINE_STEPS[0] })
    }
  }, RENDER_TIMEOUT)

  test('every line key and a 60-character unbroken code: never wider than the page, the description keeps its minimum', async () => {
    for (const locale of LOCALES) {
      const { build, keys } = pageOf(LINE_COLUMN_KEYS, locale, [wideLine(LONG), wideLine(CODE60)])
      const plan = await fitPrintLinePlan(build, keys)
      const m = await printed(build, plan)
      // Two copies of a sales invoice, every column in each.
      expect(m.tables.length).toBe(2)
      for (const t of m.tables) {
        expect({ locale, fits: tableFits(t, m.body), width: t.width <= m.body + 0.5 }).toEqual({ locale, fits: true, width: true })
        expect(t.cols.length).toBe(LINE_COLUMN_KEYS.length + 1)
        expect(t.cols[1]).toBeGreaterThanOrEqual(DESCRIPTION_MIN_MM * 96 / 25.4 - 0.5)
      }
    }
  }, RENDER_TIMEOUT)

  test('a bill with every article column and every price level: bands, each within the page, every column once and in order', async () => {
    for (const locale of LOCALES) {
      const { build, keys } = pageOf(PRINT_LINE_COLUMN_KEYS, locale, [wideLine(LONG), wideLine(CODE60)], 'incoming')
      const plan = await fitPrintLinePlan(build, keys)
      expect(plan.landscape).toBe(true)
      expect(plan.bands?.length).toBeGreaterThan(1)
      // The bands, read one after the other, are the columns as asked.
      expect(plan.bands!.flat()).toEqual(keys)
      const m = await printed(build, plan)
      expect(m.tables.length).toBe(plan.bands!.length)
      m.tables.forEach((t, b) => {
        expect({ locale, band: b, fits: tableFits(t, m.body) }).toEqual({ locale, band: b, fits: true })
        expect(t.cols.length).toBe(plan.bands![b].length + 2)
      })
    }
  }, RENDER_TIMEOUT)

  test('the PDF prints on the page the plan measured: landscape for the wide selection, upright for the usual one', async () => {
    const pageSize = (pdf: Buffer) => {
      const box = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(pdf.toString('latin1'))!
      return Number(box[1]) > Number(box[2]) ? 'landscape' : 'upright'
    }
    const invoice = (lines: any[]) => ({
      invoiceNumber: 'INV-2026-00001', type: 'invoice', direction: 'outgoing', status: 'sent', issueDate: new Date('2026-05-04'),
      currency: 'EUR', subtotal: 1, taxTotal: 1, total: 1, lines,
    }) as any
    const print = (keys: readonly string[], lines: any[]) => generateInvoicePDF(invoice(lines), { name: 'ПРОБА ООД' } as any,
      { companyName: 'ТЕСТ ТЕХНИК АД' } as any, undefined, { locale: 'bg', lineColumns: { keys, articles, warehouses } })
    expect(pageSize((await print(LINE_COLUMN_KEYS, [wideLine(LONG)]))!)).toBe('landscape')
    expect(pageSize((await print(['qty', 'lineTotal'], [usualLine]))!)).toBe('upright')
    // No `lineColumns`: the legacy form, upright as always.
    const legacy = await generateInvoicePDF(invoice([usualLine]), { name: 'ПРОБА ООД' } as any, { companyName: 'ТЕСТ ТЕХНИК АД' } as any,
      undefined, { locale: 'bg' })
    expect(pageSize(legacy!)).toBe('upright')
  }, RENDER_TIMEOUT)
})
