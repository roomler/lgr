import { PRODUCT_EXPORT_COLUMNS } from 'config/product-export'
import {
  PRODUCT_IMPORT_LIMITS,
  type ProductImportFieldSummary,
  type ProductImportOptions,
  type ProductImportProblem,
  type ProductImportSummary,
} from 'config/product-import'
import { exportHeadings, fileHeadings } from './product-export-dialog'

/**
 * The Products page's Import (owner, 2026-12-14, #1225), as the dialog decides it: the heading words it sends in all four
 * languages, the fields it offers and ticks, the request each step makes, and what the answer says in words
 * (`config/product-import`, the route's contract). Pure: `unit/product-import-dialog.test.ts` holds every rule.
 * `ProductImportDialog.vue` only wires them to the page.
 */

type Translate = (key: string, params?: Record<string, unknown>) => string

/** The languages a file's headings may be in: the app's four. */
export const IMPORT_LANGUAGES = ['en', 'bg', 'de', 'mk'] as const

/**
 * A translator over one catalogue as it is loaded (`locales/<lang>.json`): the dialog needs the four at once, and the
 * app's i18n holds only the person's. A heading is plain text; a key the catalogue lacks comes back as the key.
 */
export function catalogueTranslator(messages: Record<string, unknown>): Translate {
  return (key, params) => {
    const found = key.split('.').reduce<unknown>((at, part) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined), messages)
    if (typeof found !== 'string') return key
    return params ? found.replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all)) : found
  }
}

/**
 * Every Export column's heading in one language: the word the Export writes in the file (`fileHeadings`) and, where the
 * list's own word differs (the unit: „Мярка" in the list, „Мяр." in the file), that one too.
 */
export function headingsIn(t: Translate, language: string): Record<string, string | string[]> {
  const list = exportHeadings(t, language)
  const file = fileHeadings(t, list)
  const out: Record<string, string | string[]> = {}
  for (const c of PRODUCT_EXPORT_COLUMNS) {
    const words = [...new Set([file[c.key], list[c.key]].filter((w): w is string => !!w && w !== c.key))]
    if (words.length) out[c.key] = words.length === 1 ? words[0] : words
  }
  return out
}

/** The headings of every language the dialog has a catalogue for. */
export function importHeadings(translators: Readonly<Record<string, Translate>>): ProductImportOptions['headings'] {
  return Object.fromEntries(Object.entries(translators).map(([language, t]) => [language, headingsIn(t, language)]))
}

/** The word a file's header block names a warehouse filter by, in each language (`filterMeta`'s `warehouse.warehouse`). */
export function warehouseLabelsOf(translators: Readonly<Record<string, Translate>>): string[] {
  return [...new Set(Object.values(translators).map((t) => t('warehouse.warehouse')).filter((w) => w && w !== 'warehouse.warehouse'))]
}

// ── the file ──

/** Whether a chosen file can go: an .xlsx within the size an import takes. '' when it can, else the reason's key. */
export function fileRefusal(file: { name: string; size: number } | null | undefined): '' | 'productImport.error.notXlsx' | 'productImport.error.too_large' {
  if (!file) return ''
  if (!/\.xlsx$/i.test(file.name)) return 'productImport.error.notXlsx'
  if (file.size > PRODUCT_IMPORT_LIMITS.bytes) return 'productImport.error.too_large'
  return ''
}

// ── the fields ──

/** The field the dialog does not tick by itself: a stock change is booked, so the person asks for it. */
export const UNTICKED_FIELDS: readonly string[] = ['quantity']

/** What the preview offers: every field the file carries, in the contract's order; the ones the role may not change disabled. */
export function offeredFields(summary: Pick<ProductImportSummary, 'fields'>): ProductImportFieldSummary[] {
  return summary.fields
}

/** The fields ticked when the preview comes: each one the role may change, but the quantity. */
export function initialTicks(summary: Pick<ProductImportSummary, 'fields'>): string[] {
  return summary.fields.filter((f) => f.allowed && !UNTICKED_FIELDS.includes(f.key)).map((f) => f.key)
}

/** The ticks once the preview has run again (another warehouse for the Stock column): the person's, of what is still offered. */
export function keptTicks(ticked: readonly string[], summary: Pick<ProductImportSummary, 'fields'>): string[] {
  return ticked.filter((k) => summary.fields.some((f) => f.key === k && f.allowed))
}

/** A tick moved; a field the role may not change never becomes ticked. */
export function toggleTick(ticked: readonly string[], key: string, summary: Pick<ProductImportSummary, 'fields'>): string[] {
  if (ticked.includes(key)) return ticked.filter((k) => k !== key)
  return summary.fields.some((f) => f.key === key && f.allowed) ? [...ticked, key] : [...ticked]
}

/** Apply can go when a ticked field changes something. */
export function canApply(summary: Pick<ProductImportSummary, 'fields'> | null, ticked: readonly string[]): boolean {
  return !!summary && summary.fields.some((f) => f.allowed && f.changes > 0 && ticked.includes(f.key))
}

/** A field's name in the person's language: the Export's heading for its column, the quantity's own. */
export function fieldLabel(key: string, headings: Readonly<Record<string, string>>, t: Translate): string {
  if (key === 'quantity') return t('productImport.field.quantity')
  return headings[key] ?? key
}

/** Why a field is not offered, in words. */
export function refusalText(field: ProductImportFieldSummary, t: Translate): string {
  return field.refusal ? t(`productImport.refusal.${field.refusal}`) : ''
}

// ── the requests ──

export interface ImportRequestInput {
  dryRun: boolean
  ticked?: readonly string[]
  /** The warehouse the Stock column is of; undefined: the server's suggestion; null: none. */
  stockWarehouseId?: string | null
  headings: ProductImportOptions['headings']
  warehouseLabels: string[]
  language?: string
}

/** The `options` part of the request: a preview asks about every field, an apply names the ticked ones. */
export function importOptions(i: ImportRequestInput): ProductImportOptions {
  const out: ProductImportOptions = { dryRun: i.dryRun, headings: i.headings, warehouseLabels: [...i.warehouseLabels] }
  if (i.language) out.language = i.language
  if (!i.dryRun) out.fields = [...(i.ticked ?? [])]
  if (i.stockWarehouseId !== undefined) out.stockWarehouseId = i.stockWarehouseId
  return out
}

// ── what the answer says ──

/** A row's problem in words. */
export function problemText(p: ProductImportProblem, t: Translate, headings: Readonly<Record<string, string>>): string {
  const field = p.field ? fieldLabel(p.field, headings, t) : ''
  return t(`productImport.problem.${p.code}`, { row: p.row, sku: p.sku ?? '', field, value: p.value ?? '' })
}

/** The lists of rows the preview reports, each with its count: SKUs not found, shared, repeated, and problems. */
export interface RowReport {
  key: 'notFound' | 'ambiguous' | 'repeated' | 'problems'
  count: number
  lines: string[]
}

export function rowReports(s: ProductImportSummary, t: Translate, headings: Readonly<Record<string, string>>): RowReport[] {
  const out: RowReport[] = [
    { key: 'notFound', count: s.notFoundCount, lines: s.notFound.map((r) => t('productImport.row.notFound', { row: r.row, sku: r.sku })) },
    { key: 'ambiguous', count: s.ambiguousCount, lines: s.ambiguous.map((r) => t('productImport.row.ambiguous', { row: r.row, sku: r.sku })) },
    { key: 'repeated', count: s.repeatedCount, lines: s.repeated.map((r) => t('productImport.row.repeated', { row: r.row, sku: r.sku, first: r.firstRow })) },
    { key: 'problems', count: s.problemCount, lines: s.problems.map((p) => problemText(p, t, headings)) },
  ]
  return out.filter((r) => r.count > 0)
}

/** The limits, as the words about them name them: `{rows}` the rows a file may hold, `{mb}` its size. */
export function limitParams(fmt: (n: number) => string = String): { rows: string; mb: string } {
  return { rows: fmt(PRODUCT_IMPORT_LIMITS.rows), mb: fmt(Math.round(PRODUCT_IMPORT_LIMITS.bytes / 1024 / 1024)) }
}

/** The server's refusals the dialog says in the person's words (`productImport.error.<code>`). */
export const KNOWN_FAILURES: readonly string[] = [
  'no_file', 'too_large', 'bad_options', 'unreadable', 'no_headings', 'too_many_rows', 'field_not_allowed', 'no_fields', 'bad_warehouse',
]

/** What a failed request says: the server's refusal in the person's words where the dialog has them, else its own. */
export function importFailure(e: unknown, t: Translate, fmt: (n: number) => string = String): string {
  const data = (e as { response?: { data?: { code?: unknown; message?: unknown } } } | null | undefined)?.response?.data
  const code = typeof data?.code === 'string' ? data.code : ''
  if (KNOWN_FAILURES.includes(code)) return t(`productImport.error.${code}`, limitParams(fmt))
  if (typeof data?.message === 'string' && data.message) return data.message
  return t('productImport.error.failed')
}
