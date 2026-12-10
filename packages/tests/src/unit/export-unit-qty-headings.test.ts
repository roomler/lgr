import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { exportI18n } from 'reporting/i18n'
import { invoiceDocI18n } from 'reporting/invoice-doc.i18n'
import { companionDocI18n } from 'reporting/companion-doc.i18n'
import { customerOrderI18n } from 'reporting/customer-order.i18n'
import { orderSheetI18n } from 'reporting/order-sheet.i18n'
import { stockMovementI18n } from 'reporting/stock-movement.i18n'
import { EXPORT_HEADING_KEYS, exportHeadingKey } from '../../../web/src/modules/reports/export-headings'

/**
 * Owner, 2026-12-10: every PDF and Excel export heads its unit column and its quantity column with the short word, in
 * every language: „Мяр." / „Кол.", „UoM" / „Qty", „ME" / „Mge.", „Мер." / „Кол.". #127 had spelled them out; the
 * owner asked for the short words in all exports instead. The screens keep their own words.
 *
 * Pinned here: every server-side dictionary a file is headed from, in every language; that none of their column
 * headings spells either word out (a heading that says it beside another word takes the short word too, „Res. Mge.");
 * and the words the SPA sends with an export whose headings it chooses (the report runner, the Products export, the
 * analytics grid), which are the catalogue's `export.heading.*`.
 */

const ABBR = {
  bg: { unit: 'Мяр.', quantity: 'Кол.' },
  en: { unit: 'UoM', quantity: 'Qty' },
  de: { unit: 'ME', quantity: 'Mge.' },
  mk: { unit: 'Мер.', quantity: 'Кол.' },
} as const
type Locale = keyof typeof ABBR
const LOCALES = Object.keys(ABBR) as Locale[]

/** What heads a file's unit and quantity columns, per dictionary: the documents, sheets and lists it heads in brackets. */
const DICTIONARIES: Record<string, (l: Locale) => { unit: string; quantity: string }> = {
  'i18n (the list exports, the cash aggregate, a document\'s sheet)': (l) => exportI18n(l).header,
  'invoice-doc.i18n (the document forms, the grid\'s print table)': (l) => invoiceDocI18n(l).header,
  'companion-doc.i18n (declaration, handover protocol)': (l) => companionDocI18n(l).header,
  'customer-order.i18n (the ORDI sheet)': (l) => ({ unit: customerOrderI18n(l).unit, quantity: customerOrderI18n(l).qty }),
  'order-sheet.i18n (the ORDO sheets)': (l) => ({ unit: orderSheetI18n(l).unit, quantity: orderSheetI18n(l).qty }),
  'stock-movement.i18n (the stock movement sheet)': (l) => stockMovementI18n(l).header,
}

/** Every column heading of every dictionary: what a file heads a column with. */
function columnHeadings(l: Locale): Record<string, string> {
  const co = customerOrderI18n(l)
  const os = orderSheetI18n(l)
  const { types: _types, ...article } = invoiceDocI18n(l).article
  const groups: Record<string, Record<string, string>> = {
    'i18n.header': { ...exportI18n(l).header },
    'invoice-doc.header': { ...invoiceDocI18n(l).header },
    'invoice-doc.article': article,
    'companion-doc.header': { ...companionDocI18n(l).header },
    'customer-order': { product: co.product, sku: co.sku, qty: co.qty, unit: co.unit },
    'order-sheet': {
      product: os.product, sku: os.sku, qty: os.qty, unit: os.unit, offerPrice: os.offerPrice, offerTotal: os.offerTotal,
      deliveryTime: os.deliveryTime, expectedPrice: os.expectedPrice, warehouse: os.warehouse, allocated: os.allocated,
      received: os.received, reservedFor: os.reservedFor, reservedQty: os.reservedQty, free: os.free,
    },
    'stock-movement.header': { ...stockMovementI18n(l).header },
  }
  return Object.fromEntries(Object.entries(groups).flatMap(([g, h]) => Object.entries(h).map(([k, v]) => [`${g}.${k}`, v])))
}

/**
 * The two words spelled out, as a word of their own, in the four languages. A German compound that only ends in
 * „menge" („Anfangsmenge", „Fehlmenge") is not one: it has no word to shorten. Nor is „Unit price": a price.
 */
const SPELLED_OUT = [
  /Количеств/i, /Количин/i, /\bQuantit/i, /\bMenge\b/,
  /Мярк/i, /Мерк/i, /Единиц/i, /\bUnits?\b(?! ?(price|cost))/i, /Einheit/, /\bEinh\./,
]
const spellsOut = (text: string) => SPELLED_OUT.some((re) => re.test(text))

describe('every export heads its unit and quantity columns with the short word (owner, 2026-12-10)', () => {
  for (const [name, read] of Object.entries(DICTIONARIES)) {
    for (const locale of LOCALES) {
      it(`${name}, ${locale}`, () => {
        const { unit, quantity } = read(locale)
        expect({ name, locale, unit, quantity }).toEqual({ name, locale, ...ABBR[locale] })
      })
    }
  }

  it('the bill\'s article-unit column (gr:unit) too, in every language', () => {
    for (const locale of LOCALES) {
      expect({ locale, unit: invoiceDocI18n(locale).article.unit }).toEqual({ locale, unit: ABBR[locale].unit })
    }
  })

  it('no column heading of any dictionary spells either word out, alone or beside another word', () => {
    for (const locale of LOCALES) {
      const spelled = Object.entries(columnHeadings(locale)).filter(([, v]) => spellsOut(v)).map(([k, v]) => `${k}: ${v}`)
      expect({ locale, spelled }).toEqual({ locale, spelled: [] })
    }
  })

  it('the words the checks look for are the ones the old headings used (the scan sees what it must refuse)', () => {
    for (const old of ['Количество', 'Мярка', 'Количина', 'Мерка', 'Единица', 'Quantity', 'Unit', 'Menge', 'Einheit', 'Einh.', 'Res. Menge', 'Total Quantity']) {
      expect({ old, caught: spellsOut(old) }).toEqual({ old, caught: true })
    }
    for (const fine of ['Unit Price', 'Unit price (offer)', 'Anfangsmenge', 'Fehlmenge', 'Mge.', 'Res. Mge.', 'Кол.', 'Рез. кол.', 'UoM', 'ME']) {
      expect({ fine, caught: spellsOut(fine) }).toEqual({ fine, caught: false })
    }
  })
})

// ── the words the SPA sends ──

const LOCALES_DIR = join(import.meta.dir, '..', '..', '..', 'ui-shared', 'src', 'locales')
const catalogue = Object.fromEntries(LOCALES.map((l) => [l, JSON.parse(readFileSync(join(LOCALES_DIR, `${l}.json`), 'utf8'))])) as Record<Locale, any>
const word = (l: Locale, key: string): unknown => key.split('.').reduce<any>((o, k) => o?.[k], catalogue[l])

/** Every leaf key under `prefix`, e.g. `reports.columns.unit`. */
function keysUnder(obj: any, prefix: string): string[] {
  const node = prefix.split('.').reduce<any>((o, k) => o?.[k], obj)
  return Object.entries(node ?? {}).flatMap(([k, v]) => (v && typeof v === 'object' ? keysUnder(obj, `${prefix}.${k}`) : [`${prefix}.${k}`]))
}

describe('the headings the SPA sends with an export are the short words too', () => {
  it('export.heading.unit and export.heading.quantity, in every language', () => {
    for (const locale of LOCALES) {
      expect({ locale, unit: word(locale, 'export.heading.unit'), quantity: word(locale, 'export.heading.quantity') })
        .toEqual({ locale, ...ABBR[locale] })
    }
  })

  it('the report runner heads the file\'s unit and quantity columns with them, and the screen keeps its own', () => {
    expect(exportHeadingKey('reports.columns.unit')).toBe('export.heading.unit')
    expect(exportHeadingKey('reports.columns.quantity')).toBe('export.heading.quantity')
    // A column the rule does not reach is headed in the file as on screen.
    expect(exportHeadingKey('reports.columns.price')).toBe('reports.columns.price')
    expect(exportHeadingKey('constructor')).toBe('constructor')
    // The screen's words are untouched: the table on screen still reads them.
    expect(word('bg', 'reports.columns.quantity')).toBe('Количество')
    expect(word('en', 'reports.columns.unit')).toBe('Unit')
  })

  it('every export heading the runner maps to is in every language, and none spells a word out', () => {
    for (const target of EXPORT_HEADING_KEYS.values()) {
      for (const locale of LOCALES) {
        const text = word(locale, target)
        expect({ target, locale, isText: typeof text === 'string' && !!text.trim() }).toEqual({ target, locale, isText: true })
        expect({ target, locale, text, spelled: spellsOut(String(text)) }).toEqual({ target, locale, text, spelled: false })
      }
    }
  })

  it('a report column whose screen label spells either word out in any language is mapped to an export heading', () => {
    // The report registry names its columns under these two blocks (`services/src/biz/report-registry.ts`, `reports/*`).
    const columnKeys = [...keysUnder(catalogue.en, 'reports.columns'), ...keysUnder(catalogue.en, 'reports.accountingBooks.columns')]
    // The scan reads the blocks it means to: dozens of keys, the two the rule began with among them.
    expect(columnKeys.length).toBeGreaterThan(50)
    expect(columnKeys).toContain('reports.columns.unit')
    expect(columnKeys).toContain('reports.accountingBooks.columns.turnoverDebitQuantity')
    const unmapped = columnKeys.filter((k) => LOCALES.some((l) => spellsOut(String(word(l, k)))) && !EXPORT_HEADING_KEYS.has(k))
    expect(unmapped).toEqual([])
  })
})
