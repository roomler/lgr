/**
 * A document's print takes the line grid's columns, in their order: the server side of the contract.
 *
 * `lineColumns` names the grid's own keys (`useInvoiceLineColumns.ts`, and on a bill `gr:` + a `useGRColumns.ts` key).
 * No server code may import `ui-shared`, so the list lives in `config/print-line-columns`.
 */
import { describe, expect, test } from 'bun:test'
import type { CapabilityId, Grant } from 'config/access'
import {
  LINE_COLUMN_KEYS,
  ORDER_SHEET_LINE_COLUMN_KEYS,
  PRICE_TIER_COLUMN_PREFIX,
  PRINT_LINE_COLUMN_KEYS,
  UnknownLineColumnsError,
  isPrintLineColumnKey,
  parseLineColumns,
  tierOfLineColumn,
  visibleLineColumns,
} from 'config/print-line-columns'
import { INVOICE_LINE_COLUMNS, PRODUCT_UPDATE_COLUMNS } from 'ui-shared/composables/useInvoiceLineColumns'
import { PRODUCT_CODE_KEYS } from 'ui-shared/composables/line-product-codes'

const grant = (...caps: string[]): Grant => ({ caps: new Set(caps as CapabilityId[]) })

function thrownBy(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

describe('lineColumns: which keys, in what order', () => {
  test('absent: undefined, so the print is the legacy one', () => {
    expect(parseLineColumns(undefined)).toBeUndefined()
    expect(parseLineColumns(null)).toBeUndefined()
  })

  test('GET sends a comma-separated string; its order is kept', () => {
    expect(parseLineColumns('tariffCode,description,qty,code')).toEqual(['tariffCode', 'description', 'qty', 'code'])
  })

  test('POST sends an array of strings; its order is kept', () => {
    expect(parseLineColumns(['lineTotal', 'qty', 'gr:purchasePrice'])).toEqual(['lineTotal', 'qty', 'gr:purchasePrice'])
  })

  test('blanks are dropped and a repeated key counts once, where it first stands', () => {
    expect(parseLineColumns(' qty , code,,qty ')).toEqual(['qty', 'code'])
  })

  test('an empty list is a choice: the description alone', () => {
    expect(parseLineColumns('')).toEqual([])
    expect(parseLineColumns([])).toEqual([])
  })

  test("every key of the grid's catalog is one", () => {
    const lineKeys = ['description', 'code', 'tariffCode', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate',
      'warehouse', 'lineSubtotal', 'lineTotal']
    for (const key of lineKeys) expect(isPrintLineColumnKey(key)).toBe(true)
    const grKeys = ['type', 'categoryId', 'unit', 'purchasePrice', 'sellingPrice', 'taxRate', `${PRICE_TIER_COLUMN_PREFIX}1`]
    for (const key of grKeys) expect(isPrintLineColumnKey(`gr:${key}`)).toBe(true)
  })

  test('an unknown key is refused, and the refusal names every one', () => {
    const err = thrownBy(() => parseLineColumns('qty,gr:bogus,code,nope'))
    expect(err).toBeInstanceOf(UnknownLineColumnsError)
    expect((err as UnknownLineColumnsError).unknown).toEqual(['gr:bogus', 'nope'])
  })

  test("the legacy `columns` keys are not the grid's: quantity, lineNo and total are unknown here", () => {
    const err = thrownBy(() => parseLineColumns(['quantity', 'lineNo', 'total']))
    expect(err).toBeInstanceOf(UnknownLineColumnsError)
    expect((err as UnknownLineColumnsError).unknown).toEqual(['quantity', 'lineNo', 'total'])
  })

  test('a gr: key is only a product-update column, and a tier column needs its number', () => {
    expect(isPrintLineColumnKey('gr:description')).toBe(false)
    expect(isPrintLineColumnKey('gr:code')).toBe(false)
    expect(isPrintLineColumnKey(`gr:${PRICE_TIER_COLUMN_PREFIX}`)).toBe(false)
    expect(isPrintLineColumnKey(`gr:${PRICE_TIER_COLUMN_PREFIX}x`)).toBe(false)
    expect(isPrintLineColumnKey('purchasePrice')).toBe(false)
  })

  test('anything but a string or a list of strings is refused', () => {
    expect(thrownBy(() => parseLineColumns(5))).toBeInstanceOf(UnknownLineColumnsError)
    expect(thrownBy(() => parseLineColumns(['qty', 3]))).toBeInstanceOf(UnknownLineColumnsError)
    expect(thrownBy(() => parseLineColumns({ qty: true }))).toBeInstanceOf(UnknownLineColumnsError)
  })
})

describe("the server's list is the grid's", () => {
  test("a line's own columns: the grid's catalog, in its order", () => {
    expect([...LINE_COLUMN_KEYS]).toEqual(INVOICE_LINE_COLUMNS.map((c) => c.key))
  })

  test("a bill's product columns: the grid's, gr: and all, in its order", () => {
    expect(PRINT_LINE_COLUMN_KEYS.filter((k) => k.startsWith('gr:'))).toEqual(PRODUCT_UPDATE_COLUMNS.map((c) => c.key))
  })

  test("an order sheet's: the article's two codes, the grids' code columns", () => {
    expect([...ORDER_SHEET_LINE_COLUMN_KEYS]).toEqual([...PRODUCT_CODE_KEYS])
  })

  test('an order sheet refuses every other key', () => {
    expect(parseLineColumns('tariffCode,code', ORDER_SHEET_LINE_COLUMN_KEYS)).toEqual(['tariffCode', 'code'])
    const err = thrownBy(() => parseLineColumns(['code', 'unitPrice', 'lineTotal'], ORDER_SHEET_LINE_COLUMN_KEYS))
    expect((err as UnknownLineColumnsError).unknown).toEqual(['unitPrice', 'lineTotal'])
  })

  test('a tier column names its slot by the stored name', () => {
    expect(tierOfLineColumn('gr:tier_1')).toBe('Цена 1')
    expect(tierOfLineColumn('gr:tier_delivery')).toBe('Доставна цена')
    expect(tierOfLineColumn('gr:tier_wholesale')).toBe('Цена на едро')
    expect(tierOfLineColumn('gr:purchasePrice')).toBeNull()
    expect(tierOfLineColumn('unitPrice')).toBeNull()
  })
})

describe('FR-27: a gr: column whose figure the role does not see is dropped', () => {
  const asked = ['qty', 'gr:purchasePrice', 'gr:tier_delivery', 'gr:sellingPrice', 'gr:tier_1', 'gr:tier_wholesale',
    'gr:type', 'gr:categoryId', 'gr:unit', 'gr:taxRate', 'unitPrice', 'lineTotal']

  test('a role that sees every figure prints every column it asked for', () => {
    expect(visibleLineColumns({ all: true, caps: new Set() } as Grant, asked)).toEqual(asked)
  })

  test('without the cost figures: no buying price and no delivery price, the rest in their order', () => {
    const seller = grant('products.view', 'products.price:selling', 'products.price:1', 'products.price:wholesale')
    expect(visibleLineColumns(seller, asked)).toEqual(['qty', 'gr:sellingPrice', 'gr:tier_1', 'gr:tier_wholesale',
      'gr:type', 'gr:categoryId', 'gr:unit', 'gr:taxRate', 'unitPrice', 'lineTotal'])
  })

  test('a level the role was not given goes; the costs alone show the cost columns only', () => {
    const costsOnly = grant('products.view', 'products.costs')
    expect(visibleLineColumns(costsOnly, asked)).toEqual(['qty', 'gr:purchasePrice', 'gr:tier_delivery',
      'gr:type', 'gr:categoryId', 'gr:unit', 'gr:taxRate', 'unitPrice', 'lineTotal'])
  })

  test("a line's own columns print the document, which nobody's role trims", () => {
    expect(visibleLineColumns(grant('sales-docs.view'), ['unitPrice', 'lineSubtotal', 'lineTotal', 'code'])).toEqual(
      ['unitPrice', 'lineSubtotal', 'lineTotal', 'code'])
  })
})
