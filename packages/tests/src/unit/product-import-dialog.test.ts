import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PRODUCT_IMPORT_COLUMNS, PRODUCT_IMPORT_FIELDS, PRODUCT_IMPORT_LIMITS, type ProductImportSummary } from 'config/product-import'
import type { SheetRow } from 'reporting/excel/read-sheet.excel'
import { findHeadingRow, headingDictionary, headerValue } from 'services/biz/product-import-parse'
import { exportHeadings, fileHeadings } from 'ui-shared/components/product-list/product-export-dialog'
import {
  IMPORT_LANGUAGES,
  KNOWN_FAILURES,
  UNTICKED_FIELDS,
  canApply,
  catalogueTranslator,
  fieldLabel,
  fileRefusal,
  headingsIn,
  importFailure,
  importHeadings,
  importOptions,
  initialTicks,
  keptTicks,
  limitParams,
  problemText,
  refusalText,
  rowReports,
  toggleTick,
  warehouseLabelsOf,
} from 'ui-shared/components/product-list/product-import-dialog'

/**
 * The Products page's Import (#1225), as its dialog decides it: the heading words it sends in the four languages (and
 * that the server's reader finds the Export's own headings by them), the fields it ticks, the request each step makes,
 * and the answer in words, every code the server emits included.
 */

const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
const catalogue = (l: string): Record<string, unknown> => JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8'))
const CATALOGUES = Object.fromEntries(IMPORT_LANGUAGES.map((l) => [l, catalogue(l)]))
const translators = Object.fromEntries(IMPORT_LANGUAGES.map((l) => [l, catalogueTranslator(CATALOGUES[l])]))
const en = translators.en
const valueAt = (obj: Record<string, unknown>, key: string): unknown =>
  key.split('.').reduce<unknown>((o, part) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[part] : undefined), obj)

const field = (key: string, allowed = true, changes = 1): ProductImportSummary['fields'][number] =>
  ({ key, headings: [key], allowed, changes, ...(allowed ? {} : { refusal: 'costs' as const }) })
const fields = [field('code'), field('purchasePrice', false, 0), field('tier_1'), field('quantity', true, 3), field('unit', true, 0)]

function summary(over: Partial<ProductImportSummary> = {}): ProductImportSummary {
  return {
    dryRun: true, rows: 4, headingRow: 5, language: 'bg', columns: [], unknownColumns: [], matched: 3, changedArticles: 2,
    notFound: [], notFoundCount: 0, ambiguous: [], ambiguousCount: 0, repeated: [], repeatedCount: 0, fields,
    tiersFollowPurchase: 0, newCategories: [], mayCreateCategories: true,
    stock: { columns: [], warehouseId: null, suggestedWarehouseId: null, warehouses: [], changes: [] },
    problems: [], problemCount: 0,
    ...over,
  }
}

describe('the catalogue translator', () => {
  it('reads a key of a catalogue as it is loaded, fills its parameters, and gives back a key it lacks', () => {
    const t = catalogueTranslator({ a: { b: 'Row {row}: {sku}', c: { d: 1 } } })
    expect(t('a.b', { row: 7, sku: 'EX-1' })).toBe('Row 7: EX-1')
    expect(t('a.b')).toBe('Row {row}: {sku}')
    expect(t('a.b', { row: 7 })).toBe('Row 7: {sku}')
    expect(t('a.c')).toBe('a.c')
    expect(t('a.c.d')).toBe('a.c.d')
    expect(t('x.y')).toBe('x.y')
  })
})

describe('the headings it sends', () => {
  const headings = importHeadings(translators)

  it('are in all four languages, and name every column the import reads in each', () => {
    expect(Object.keys(headings).sort()).toEqual([...IMPORT_LANGUAGES].sort())
    for (const l of IMPORT_LANGUAGES) {
      for (const key of PRODUCT_IMPORT_COLUMNS) expect({ l, key, words: headings[l][key] }).toEqual({ l, key, words: expect.anything() })
    }
  })

  it('carry the word the Export writes in each language, and the list\'s own where it differs (the unit)', () => {
    for (const l of IMPORT_LANGUAGES) {
      const t = translators[l]
      const file = fileHeadings(t, exportHeadings(t, l))
      for (const key of PRODUCT_IMPORT_COLUMNS) expect([headings[l][key]].flat()).toContain(file[key])
    }
    expect(headings.bg.unit).toEqual(['Мяр.', 'Мярка'])
    expect(headings.en.sku).toBe('SKU')
    expect(headings.mk.sku).toBe('Шифра')
    expect(headingsIn(translators.de, 'de').stockByWarehouse).toBe('Bestand je Lager')
  })

  it('are what the server finds the Export\'s heading row by, in each language', () => {
    const dict = headingDictionary(headings)
    for (const l of IMPORT_LANGUAGES) {
      const t = translators[l]
      const file = fileHeadings(t, exportHeadings(t, l))
      // The Export's columns in an order of its own, one column the import does not take among them.
      const keys = ['name', ...[...PRODUCT_IMPORT_COLUMNS].reverse()]
      const rows: SheetRow[] = [{ number: 1, cells: ['Products'] }, { number: 4, cells: keys.map((k) => file[k]) }]
      const found = findHeadingRow(rows, dict, { prefer: l })!
      expect({ l, number: found.number, unknown: found.unknown }).toEqual({ l, number: 4, unknown: [] })
      for (const key of PRODUCT_IMPORT_COLUMNS) expect({ l, key, col: found.columns.get(key)?.col }).toEqual({ l, key, col: keys.indexOf(key) })
    }
  })

  it('name the warehouse of the header block in each language, as the Export writes the line', () => {
    const labels = warehouseLabelsOf(translators)
    expect(labels).toEqual(['Warehouse', 'Склад', 'Lager', 'Магацин'])
    const rows: SheetRow[] = [{ number: 2, cells: ['Склад: Главен склад'] }, { number: 4, cells: ['SKU', 'Наличност'] }]
    expect(headerValue(rows, 1, labels)).toBe('Главен склад')
  })
})

describe('the file', () => {
  it('goes when it is an .xlsx within the size, and says why not otherwise', () => {
    expect(fileRefusal(null)).toBe('')
    expect(fileRefusal({ name: 'Products.XLSX', size: 1000 })).toBe('')
    expect(fileRefusal({ name: 'products.xls', size: 1000 })).toBe('productImport.error.notXlsx')
    expect(fileRefusal({ name: 'products.csv', size: 1000 })).toBe('productImport.error.notXlsx')
    expect(fileRefusal({ name: 'products.xlsx', size: PRODUCT_IMPORT_LIMITS.bytes })).toBe('')
    expect(fileRefusal({ name: 'products.xlsx', size: PRODUCT_IMPORT_LIMITS.bytes + 1 })).toBe('productImport.error.too_large')
  })
})

describe('the ticks', () => {
  it('start on every field the role may change, but the quantity, which the person asks for', () => {
    expect(UNTICKED_FIELDS).toEqual(['quantity'])
    expect(initialTicks(summary())).toEqual(['code', 'tier_1', 'unit'])
  })

  it('move on a click, and never onto a field the role may not change', () => {
    const s = summary()
    expect(toggleTick(['code'], 'quantity', s)).toEqual(['code', 'quantity'])
    expect(toggleTick(['code', 'quantity'], 'code', s)).toEqual(['quantity'])
    expect(toggleTick(['code'], 'purchasePrice', s)).toEqual(['code'])
    expect(toggleTick(['code'], 'sellingPrice', s)).toEqual(['code'])
  })

  it('stay as the person left them when the preview runs again, but what is no longer offered', () => {
    const again = summary({ fields: [field('code'), field('quantity', false, 0)] })
    expect(keptTicks(['code', 'quantity', 'tier_1'], again)).toEqual(['code'])
  })

  it('let Apply go only when a ticked field changes something', () => {
    const s = summary()
    expect(canApply(null, ['code'])).toBe(false)
    expect(canApply(s, [])).toBe(false)
    expect(canApply(s, ['unit'])).toBe(false)
    expect(canApply(s, ['purchasePrice'])).toBe(false)
    expect(canApply(s, ['unit', 'quantity'])).toBe(true)
    expect(canApply(s, ['code'])).toBe(true)
  })
})

describe('the request', () => {
  const words = { headings: { bg: { sku: 'SKU' } }, warehouseLabels: ['Склад'] }

  it('asks a preview about every field, and names no warehouse until the person has seen the suggestion', () => {
    const o = importOptions({ dryRun: true, ticked: ['code'], ...words, language: 'bg' })
    expect(o).toEqual({ dryRun: true, headings: words.headings, warehouseLabels: ['Склад'], language: 'bg' })
    expect('fields' in o).toBe(false)
    expect('stockWarehouseId' in o).toBe(false)
  })

  it('names the ticked fields in an apply, and the warehouse the select holds, none included', () => {
    expect(importOptions({ dryRun: false, ticked: ['code', 'quantity'], stockWarehouseId: 'w1', ...words })).toEqual({
      dryRun: false, headings: words.headings, warehouseLabels: ['Склад'], fields: ['code', 'quantity'], stockWarehouseId: 'w1',
    })
    expect(importOptions({ dryRun: false, stockWarehouseId: null, ...words })).toMatchObject({ fields: [], stockWarehouseId: null })
  })

  it('is every field of the contract: what the dialog may tick is what the server takes', () => {
    const keys = PRODUCT_IMPORT_FIELDS.map((f) => f.key)
    expect(keys).toContain('quantity')
    expect(keys).toContain('tier_1')
    for (const k of initialTicks(summary())) expect(keys).toContain(k)
  })
})

describe('the answer in words', () => {
  const service = readFileSync(join(PACKAGES, 'services', 'src', 'biz', 'product-import.service.ts'), 'utf8')
  const problemCodes = [...new Set([
    ...[...service.matchAll(/problem\(\s*(?:'[^']*'|[\w.]+)\s*,\s*'([a-z_]+)'/g)].map((m) => m[1]),
    ...[...service.matchAll(/\bcode: '([a-z_]+)'/g)].map((m) => m[1]),
  ])].sort()
  const refusals = [...new Set([...service.matchAll(/refuse\(\d+, '([a-z_]+)'/g)].map((m) => m[1]))].sort()

  it('reads the codes out of the service (a positive control)', () => {
    expect(problemCodes).toContain('no_sku')
    expect(problemCodes).toContain('quantity_conflict')
    expect(problemCodes.length).toBeGreaterThanOrEqual(12)
    expect(refusals).toContain('no_headings')
  })

  it('has every problem the service reports, and every refusal it answers, in all four languages', () => {
    const keys = [
      ...problemCodes.map((c) => `productImport.problem.${c}`),
      ...KNOWN_FAILURES.map((c) => `productImport.error.${c}`),
      ...['costs', 'level', 'counts'].map((r) => `productImport.refusal.${r}`),
      ...['notFound', 'ambiguous', 'repeated', 'problems', 'more'].map((k) => `productImport.report.${k}`),
      'productImport.error.notXlsx', 'productImport.error.failed', 'productImport.field.quantity',
    ]
    for (const l of IMPORT_LANGUAGES) {
      const missing = keys.filter((k) => typeof valueAt(CATALOGUES[l], k) !== 'string')
      expect({ l, missing }).toEqual({ l, missing: [] })
    }
    // A refusal the service answers and the dialog does not say in words would show the server's English.
    expect(refusals.filter((c) => !KNOWN_FAILURES.includes(c))).toEqual([])
  })

  it('says a row\'s problem with its row, SKU, field and value', () => {
    const headings = exportHeadings(en, 'en')
    expect(problemText({ row: 9, sku: 'EX-1', field: 'purchasePrice', code: 'bad_number', value: 'abc' }, en, headings))
      .toBe('Row 9, EX-1: Purchase Price: “abc” is not a number')
    expect(problemText({ row: 3, code: 'no_sku' }, en, headings)).toBe('Row 3: no SKU, so the row is skipped')
    expect(fieldLabel('quantity', headings, en)).toBe('Quantity per warehouse')
    expect(fieldLabel('tier_1', headings, en)).toBe('Цена 1')
    expect(fieldLabel('nothing', headings, en)).toBe('nothing')
  })

  it('lists the rows it skips and cannot read, each list with its whole count, and no empty list', () => {
    const s = summary({
      notFound: [{ row: 6, sku: 'NOPE' }], notFoundCount: 900,
      repeated: [{ row: 8, sku: 'EX-1', firstRow: 6 }], repeatedCount: 1,
      problems: [{ row: 7, sku: 'EX-2', field: 'type', code: 'unknown_type', value: 'Thing' }], problemCount: 1,
    })
    const reports = rowReports(s, en, exportHeadings(en, 'en'))
    expect(reports.map((r) => [r.key, r.count])).toEqual([['notFound', 900], ['repeated', 1], ['problems', 1]])
    expect(reports[0].lines).toEqual(['Row 6: SKU NOPE is not found'])
    expect(reports[1].lines).toEqual(['Row 8: SKU EX-1 is repeated; row 6 is taken'])
    expect(reports[2].lines).toEqual(['Row 7, EX-2: “Thing” is not a type of article'])
  })

  it('says why a field is not offered', () => {
    expect(refusalText(field('purchasePrice', false), en)).toBe('Your role does not see purchase prices')
    expect(refusalText({ ...field('tier_1', false), refusal: 'level' }, translators.bg)).toBe('Вашата роля не вижда това ценово ниво')
    expect(refusalText(field('code'), en)).toBe('')
  })

  it('says a refusal of the server in the person\'s words, with the limits, else the server\'s message, else its own', () => {
    const fmt = (n: number) => n.toLocaleString('en-US')
    const fail = (data: unknown) => ({ response: { data } })
    expect(limitParams(fmt)).toEqual({ rows: '50,000', mb: '30' })
    expect(importFailure(fail({ code: 'too_many_rows', message: 'x' }), en, fmt)).toBe('The file has more rows than an import takes (50,000).')
    expect(importFailure(fail({ code: 'too_large' }), en, fmt)).toBe('The file is larger than an import takes (30 MB).')
    expect(importFailure(fail({ code: 'no_headings' }), translators.bg)).toContain('SKU')
    expect(importFailure(fail({ code: 'permission_required', message: 'Not part of your role: products.edit' }), en)).toBe('Not part of your role: products.edit')
    expect(importFailure(new Error('Network Error'), en)).toBe('The import failed. Try again.')
    expect(importFailure(undefined, en)).toBe('The import failed. Try again.')
  })
})
