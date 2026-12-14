import { PRICE_TIERS, PRICE_TIER_COLUMN_PREFIX, PRODUCT_TYPES } from 'config/constants'
import { PRODUCT_IMPORT_COLUMNS, PRODUCT_IMPORT_HEADING_SCAN, PRODUCT_IMPORT_KEY_COLUMN } from 'config/product-import'
import { canonicalTierName } from 'config/price-tiers'
import { QTY_DECIMALS, roundTo } from 'config/price-precision'
import type { SheetRow, SheetValue } from 'reporting/excel/read-sheet.excel'
import { invoiceDocI18n } from 'reporting/invoice-doc.i18n'

/**
 * The Products import's reading of a sheet (#1225, `config/product-import`): where the headings are and in which
 * language, what a cell's number is, what a „<warehouse>: <qty>; …" cell lists, what a type word means. Pure:
 * `unit/product-import-parse.test.ts` holds each rule.
 */

export const IMPORT_LANGUAGES = ['en', 'bg', 'de', 'mk'] as const

const importable = new Set(PRODUCT_IMPORT_COLUMNS)

/** A heading as it is compared: case and spaces ignored („Мин. к-во" = „мин.к-во"). */
export function headingKey(text: unknown): string {
  return String(text ?? '').replace(/\s+/g, '').toLocaleLowerCase('bg')
}

/** Every word a column was headed by, in each language: the dialog's (`ProductImportOptions.headings`) and the slots'. */
export interface HeadingDictionary {
  /** heading → the columns it heads, each with the languages that head it so. */
  words: Map<string, Map<string, Set<string>>>
}

export function headingDictionary(byLanguage: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>>): HeadingDictionary {
  const words = new Map<string, Map<string, Set<string>>>()
  const add = (word: unknown, key: string, language: string) => {
    const k = headingKey(word)
    if (!k) return
    const keys = words.get(k) ?? new Map<string, Set<string>>()
    const languages = keys.get(key) ?? new Set<string>()
    languages.add(language)
    keys.set(key, languages)
    words.set(k, keys)
  }
  for (const [language, headings] of Object.entries(byLanguage ?? {})) {
    for (const [key, word] of Object.entries(headings ?? {})) {
      for (const w of Array.isArray(word) ? word : [word]) add(w, key, language)
    }
  }
  // A slot is also known by its stored name („Цена 1", „Доставна цена"), whatever language the file is in.
  for (const t of PRICE_TIERS) add(t.name, `${PRICE_TIER_COLUMN_PREFIX}${t.key}`, '*')
  return { words }
}

function columnOf(dict: HeadingDictionary, text: unknown): Map<string, Set<string>> | undefined {
  const hit = dict.words.get(headingKey(text))
  if (hit) return hit
  // A slot's label in any language, or a retired one („Цена с ТО" → „Доставна цена").
  const slot = PRICE_TIERS.find((t) => t.name === canonicalTierName(String(text ?? '').trim()))
  return slot ? new Map([[`${PRICE_TIER_COLUMN_PREFIX}${slot.key}`, new Set(['*'])]]) : undefined
}

export interface HeadingRow {
  /** Index into the rows handed in. */
  index: number
  /** The sheet's number of the row. */
  number: number
  /** The import's columns: key → the cell index it is read from, and the heading. The first of a repeated key wins. */
  columns: Map<string, { col: number; heading: string }>
  /** Headings nobody knows. */
  unknown: string[]
  /** The language most of the headings are in. */
  language: string
}

/**
 * The heading row: the first of the sheet's first `scan` rows that holds the SKU's heading and at least one more
 * known one. The language is the one most of its headings are in (on a tie, `prefer`: the reader's); a heading two
 * languages give two meanings is read in that one. A column of the Export the import does not take is passed over in silence.
 */
export function findHeadingRow(rows: readonly SheetRow[], dict: HeadingDictionary, opts: { scan?: number; prefer?: string } = {}): HeadingRow | null {
  const scan = opts.scan ?? PRODUCT_IMPORT_HEADING_SCAN
  for (let i = 0; i < Math.min(scan, rows.length); i++) {
    const cells = rows[i].cells
    const hits = cells.map((c) => (typeof c === 'string' || typeof c === 'number' ? columnOf(dict, c) : undefined))
    const keys = new Set(hits.flatMap((h) => (h ? [...h.keys()] : [])))
    if (!keys.has(PRODUCT_IMPORT_KEY_COLUMN) || keys.size < 2) continue

    const votes = new Map<string, number>()
    for (const h of hits) {
      if (!h) continue
      const languages = new Set([...h.values()].flatMap((s) => [...s]))
      for (const l of languages) if (l !== '*') votes.set(l, (votes.get(l) ?? 0) + 1)
    }
    // A tie (headings two languages share, „SKU") goes to the reader's language.
    const language = [...votes.entries()].sort((a, b) => b[1] - a[1] || Number(b[0] === opts.prefer) - Number(a[0] === opts.prefer))[0]?.[0] ?? opts.prefer ?? 'en'

    const columns = new Map<string, { col: number; heading: string }>()
    const unknown: string[] = []
    hits.forEach((h, col) => {
      const heading = String(cells[col] ?? '').trim()
      if (!heading) return
      if (!h) {
        unknown.push(heading)
        return
      }
      const choices = [...h.entries()]
      const key = (choices.find(([, ls]) => ls.has(language)) ?? choices.find(([, ls]) => ls.has('*')) ?? choices[0])[0]
      if (importable.has(key) && !columns.has(key)) columns.set(key, { col, heading })
    })
    return { index: i, number: rows[i].number, columns, unknown, language }
  }
  return null
}

/**
 * The value a header-block line gives the label it starts with („Склад: Склад А"), for any of `labels`, in the rows
 * above the headings. Null when no line has one of them.
 */
export function headerValue(rows: readonly SheetRow[], before: number, labels: readonly string[]): string | null {
  const wanted = new Set(labels.map(headingKey).filter(Boolean))
  for (let i = 0; i < before && i < rows.length; i++) {
    const text = rows[i].cells[0]
    if (typeof text !== 'string') continue
    const at = text.indexOf(':')
    if (at <= 0) continue
    if (wanted.has(headingKey(text.slice(0, at)))) return text.slice(at + 1).trim()
  }
  return null
}

/** Where a language groups thousands with a mark a decimal point could be mistaken for („1,234" in English). */
const GROUP_MARK: Readonly<Record<string, string>> = { en: ',', de: '.', mk: '.' }
const DASHES = new Set(['-', '–', '—'])

/** Is the cell empty? An empty cell, blank text, or the dash the grid shows for nothing. */
export function isBlank(value: SheetValue | undefined): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') {
    const t = value.trim()
    return !t || DASHES.has(t)
  }
  return false
}

/**
 * A cell's number: a number as it is; text with a comma or a dot for the decimal point and spaces between the
 * thousands („1 234,5", „1234.5"). Both marks: the last one is the decimal point. A mark that comes more than once
 * groups thousands. One mark that is the file's language's thousands mark, before exactly three digits, groups too
 * („1,234" in an English file, „1.234" in a German one: what the Export wrote there). Null for anything else.
 */
export function parseNumber(value: SheetValue | undefined, language?: string): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  let s = value.replace(/\s+/g, '')
  if (!s) return null
  const commas = (s.match(/,/g) ?? []).length
  const dots = (s.match(/\./g) ?? []).length
  if (commas && dots) {
    const decimal = s.lastIndexOf(',') > s.lastIndexOf('.') ? ',' : '.'
    s = s.split(decimal === ',' ? '.' : ',').join('').replace(decimal, '.')
  } else if (commas > 1 || dots > 1) {
    s = s.replace(/[.,]/g, '')
  } else if (commas || dots) {
    const mark = commas ? ',' : '.'
    const groups = GROUP_MARK[language ?? ''] === mark && /^[-+]?\d{1,3}[.,]\d{3}$/.test(s)
    s = groups ? s.replace(mark, '') : s.replace(mark, '.')
  }
  if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** A cell's text, trimmed: a number as Excel shows it plainly (a tariff code typed as a number). */
export function cellText(value: SheetValue | undefined): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).trim()
}

export interface WarehouseQuantity {
  name: string
  quantity: number
}

/**
 * „<warehouse>: <qty>; …" as the Export writes the stock by warehouse, quantities in the file's language. A part
 * without a name or a number is `bad` (as written).
 */
export function parseStockByWarehouse(text: string, language?: string): { entries: WarehouseQuantity[]; bad: string[] } {
  const entries: WarehouseQuantity[] = []
  const bad: string[] = []
  for (const raw of text.split(';')) {
    const part = raw.trim()
    if (!part) continue
    const at = part.lastIndexOf(':')
    const name = at > 0 ? part.slice(0, at).trim() : ''
    const quantity = at > 0 ? parseNumber(part.slice(at + 1).trim(), language) : null
    if (!name || quantity === null) bad.push(part)
    else entries.push({ name, quantity: roundTo(quantity, QTY_DECIMALS) })
  }
  return { entries, bad }
}

type ProductType = (typeof PRODUCT_TYPES)[number]

/** Every word the Export writes a type as, in each language, and the stored values themselves. */
export function typeWords(): Map<string, ProductType> {
  const out = new Map<string, ProductType>()
  for (const t of PRODUCT_TYPES) out.set(headingKey(t), t)
  for (const language of IMPORT_LANGUAGES) {
    const words = invoiceDocI18n(language).article.types as Record<string, string>
    for (const t of PRODUCT_TYPES) if (words[t]) out.set(headingKey(words[t]), t)
  }
  return out
}

/**
 * What a warehouse's quantity becomes when the `stock` column and the stock-by-warehouse column both name it: the
 * one value they agree on; or, when one of them restates the quantity as it stands and the other differs, the other
 * (the person edited one of the two); otherwise a conflict.
 */
export function chooseQuantity(current: number, values: readonly number[]): { quantity: number } | { conflict: number[] } {
  const distinct = [...new Set(values.map((v) => roundTo(v, QTY_DECIMALS)))]
  if (distinct.length === 1) return { quantity: distinct[0] }
  const edited = distinct.filter((v) => v !== roundTo(current, QTY_DECIMALS))
  return edited.length === 1 ? { quantity: edited[0] } : { conflict: distinct }
}
