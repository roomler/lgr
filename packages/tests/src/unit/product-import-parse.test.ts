import { describe, expect, it } from 'bun:test'
import type { SheetRow } from 'reporting/excel/read-sheet.excel'
import {
  chooseQuantity, findHeadingRow, headerValue, headingDictionary, headingKey, isBlank, parseNumber, parseStockByWarehouse, typeWords,
} from 'services/biz/product-import-parse'

/**
 * The Products import's reading of a sheet (#1225, `services/biz/product-import-parse.ts`): the heading row and its
 * language, numbers as people and the Export write them, the stock-by-warehouse cell, the type words.
 */

const HEADINGS = {
  bg: { sku: 'Код', name: 'Наименование', code: 'Стар код', unit: ['Мярка', 'Мяр.'], stock: 'Наличност', stockByWarehouse: 'По складове', tier_1: 'Цена 1', type: 'Тип' },
  en: { sku: 'SKU', name: 'Name', code: 'Code', unit: ['Unit', 'UoM'], stock: 'Stock', stockByWarehouse: 'Stock by warehouse', tier_1: 'Price 1', type: 'Type' },
  de: { sku: 'Artikelnr.', name: 'Name', code: 'Code', unit: ['Einheit', 'ME'], stock: 'Bestand', stockByWarehouse: 'Bestand je Lager', tier_1: 'Preis 1', type: 'Typ' },
  mk: { sku: 'Шифра', name: 'Назив', code: 'Стара шифра', unit: ['Мерка', 'Мер.'], stock: 'Залиха', stockByWarehouse: 'По магацини', tier_1: 'Цена 1', type: 'Тип' },
}
const dict = headingDictionary(HEADINGS)
const row = (number: number, ...cells: SheetRow['cells']): SheetRow => ({ number, cells })

describe('the heading row', () => {
  it('is the first row with the SKU heading and one more, below the title block, in any language', () => {
    for (const [language, h] of Object.entries(HEADINGS)) {
      const rows = [
        row(1, 'Артикули'), row(2, 'Org'), row(3, `${h.stock}: Склад А`),
        row(5, h.name, h.sku, h.unit[1], 'Something else', h.stockByWarehouse),
        row(6, 'Болт', 'EX-1', 'бр', 'x', 'Склад А: 3'),
      ]
      const found = findHeadingRow(rows, dict)!
      expect(found.number).toBe(5)
      expect(found.language).toBe(language)
      expect(found.columns.get('sku')!.col).toBe(1)
      expect(found.columns.get('unit')!.col).toBe(2)
      expect(found.columns.get('stockByWarehouse')!.col).toBe(4)
      // The name is a column of the Export the import does not take: passed over, not listed.
      expect(found.columns.has('name')).toBe(false)
      expect(found.unknown).toEqual(['Something else'])
    }
  })

  it('ignores case and spaces, and knows a slot by its stored name in any language', () => {
    const found = findHeadingRow([row(1, '  код ', 'ЦЕНА1', 'Доставна цена', 'Цена с ТО')], dict)!
    expect([...found.columns.keys()]).toEqual(['sku', 'tier_1', 'tier_delivery'])
  })

  it('needs the SKU and one more known heading, in the first rows only', () => {
    expect(findHeadingRow([row(1, 'Код')], dict)).toBeNull()
    expect(findHeadingRow([row(1, 'Name', 'Unit')], dict)).toBeNull()
    const late = [...Array.from({ length: 30 }, (_, i) => row(i + 1, 'x')), row(31, 'SKU', 'Unit')]
    expect(findHeadingRow(late, dict)).toBeNull()
  })

  it('reads a word two languages give two meanings in the language of the rest', () => {
    // „Цена 1" heads tier_1 in Bulgarian and in Macedonian; „Тип" is the type in both too. The SKU word decides.
    expect(findHeadingRow([row(1, 'Шифра', 'Тип', 'Цена 1')], dict)!.language).toBe('mk')
    expect(findHeadingRow([row(1, 'Код', 'Тип', 'Цена 1')], dict)!.language).toBe('bg')
  })
})

describe('the header block', () => {
  it('gives the value of the line a label starts', () => {
    const rows = [row(1, 'Артикули'), row(2, 'Org'), row(3, 'Търсене: болт'), row(4, 'Склад: Склад Б'), row(6, 'Код', 'Мярка')]
    expect(headerValue(rows, 4, ['склад', 'Наличност'])).toBe('Склад Б')
    expect(headerValue(rows, 4, ['Warehouse'])).toBeNull()
  })
})

describe('numbers', () => {
  it('takes a number as it is, and text with a comma or a dot decimal and spaces between thousands', () => {
    expect(parseNumber(12.5)).toBe(12.5)
    expect(parseNumber('12,5')).toBe(12.5)
    expect(parseNumber('12.5')).toBe(12.5)
    expect(parseNumber('1 234,56')).toBe(1234.56)
    expect(parseNumber('1 234,5')).toBe(1234.5)
    expect(parseNumber('1.234,56')).toBe(1234.56)
    expect(parseNumber('1,234.56')).toBe(1234.56)
    expect(parseNumber('1.234.567')).toBe(1234567)
    expect(parseNumber('-3')).toBe(-3)
    expect(parseNumber(' 0 ')).toBe(0)
  })

  it('reads one thousands mark of the file\'s language as the Export wrote it', () => {
    expect(parseNumber('1,234', 'en')).toBe(1234)
    expect(parseNumber('1.234', 'de')).toBe(1234)
    expect(parseNumber('1,234', 'bg')).toBe(1.234)
    expect(parseNumber('1,5', 'en')).toBe(1.5)
    expect(parseNumber('1.5', 'de')).toBe(1.5)
  })

  it('is none for what is no number', () => {
    for (const v of ['abc', '12a', '1,2,3.4.5x', '', null, true]) expect(parseNumber(v as any)).toBeNull()
  })

  it('takes an empty cell, blank text and a dash as nothing', () => {
    for (const v of [null, '', '  ', '-', '—', '–']) expect(isBlank(v as any)).toBe(true)
    for (const v of [0, '0', 'x']) expect(isBlank(v as any)).toBe(false)
  })
})

describe('the stock by warehouse', () => {
  it('reads „<warehouse>: <qty>; …" in the file\'s language', () => {
    expect(parseStockByWarehouse('Склад А: 1 234,5; Склад Б: 3', 'bg')).toEqual({ entries: [{ name: 'Склад А', quantity: 1234.5 }, { name: 'Склад Б', quantity: 3 }], bad: [] })
    expect(parseStockByWarehouse('Main: 1,234.5; Shop: 0', 'en').entries).toEqual([{ name: 'Main', quantity: 1234.5 }, { name: 'Shop', quantity: 0 }])
    expect(parseStockByWarehouse('Lager: 1.234', 'de').entries).toEqual([{ name: 'Lager', quantity: 1234 }])
  })

  it('takes the last colon as the separator, and lists a part it cannot read', () => {
    expect(parseStockByWarehouse('Склад: Център: 2; ; Склад Б; : 4; Склад В: много', 'bg')).toEqual({
      entries: [{ name: 'Склад: Център', quantity: 2 }],
      bad: ['Склад Б', ': 4', 'Склад В: много'],
    })
  })
})

describe('the type', () => {
  it('is the word of any language, or the stored value', () => {
    const words = typeWords()
    expect(words.get(headingKey('goods'))).toBe('goods')
    expect(words.get(headingKey('service'))).toBe('service')
    expect(words.size).toBeGreaterThan(8)
  })
})

describe('a quantity both stock columns name', () => {
  it('is the value they agree on, the edited one when the other restates the stock, else a conflict', () => {
    expect(chooseQuantity(5, [7])).toEqual({ quantity: 7 })
    expect(chooseQuantity(5, [7, 7])).toEqual({ quantity: 7 })
    expect(chooseQuantity(5, [5, 8])).toEqual({ quantity: 8 })
    expect(chooseQuantity(5, [6, 8])).toEqual({ conflict: [6, 8] })
  })
})
