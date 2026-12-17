import { ANCHOR_LINE_COLUMN, PRODUCT_COLUMN_PREFIX, tierOfLineColumn } from 'config/print-line-columns'
import { tierFinalPrice, tierLabel } from 'config/price-tiers'
import { invoiceDocI18n } from './invoice-doc.i18n.js'
import { unitLabel } from './unit.i18n.js'
import { documentLineFigures } from 'config/line-amounts'
import { shownAmount } from 'config/money-sign'
import { money, price, trimQty } from './pdf/line-format.js'

/**
 * A document's line table as its grid shows it (`lineColumns`, 2026-12-10): the columns of the PDF
 * (`pdf/print-line-table.ts`) and of the Excel sheet (`excel/invoicing-single.excel.ts`) are one list, built here.
 *
 * The line number prints first (the grid always shows it), the description right after it (the anchor), then every
 * other key in the order the request gave. The keys are the grid's (`config/print-line-columns`), checked and trimmed
 * for the role by the route; a key this list does not know prints nothing.
 *
 * The grid's meanings, not the legacy export's: `qty` is the quantity, `lineSubtotal` the NET value and `lineTotal` the
 * GROSS one, each the figure the grid shows for the line (`config/line-amounts#documentLineFigures`). The NET column is
 * headed with the word the column dialog ticks (`header.subtotal`, #1351: „Subtotal", where it printed „Amount" and
 * read as the total); in Bulgarian „Стойност", the invoice's own word for it.
 */

/** The article's current fields a print reads, loaded by the route (one query per document). */
export interface PrintArticle {
  code?: string | null
  tariffCode?: string | null
  type?: string | null
  /** Its category's name. */
  category?: string | null
  unit?: string | null
  purchasePrice?: number | null
  sellingPrice?: number | null
  taxRate?: number | null
  priceTiers?: readonly { name?: string | null; finalPrice?: number | null }[] | null
}

/** What `lineColumns` prints: the keys, and what the lines' ids name. */
export interface PrintLineSpec {
  keys: readonly string[]
  /** The lines' articles, by id. */
  articles?: ReadonlyMap<string, PrintArticle>
  /** The lines' warehouses, by id: their names. */
  warehouses?: ReadonlyMap<string, string>
  /**
   * The document the lines are of: its kind decides how a line's NET and GROSS are figured (`documentLineFigures`), and
   * the sign they print with (a credit note's minus, `config/money-sign#shownAmount`, #1340): so its lines must be
   * the document's own, stored positive, never a row a list export has signed already. The PDF and the sheet set it
   * from the document they print. None: a sales invoice's.
   */
  document?: { type?: string | null; direction?: string | null }
}

/** A cell's kind on the sheet (`base.excel.ts#CellType`). */
export type PrintCellType = 'int' | 'text' | 'quantity' | 'price' | 'money' | 'percent'

export interface PrintLineColumn {
  key: string
  heading: string
  align: 'left' | 'center' | 'right'
  type: PrintCellType
  /**
   * How the PDF sizes it: the description takes what is left and wraps; a `capped` text (a code, a name) is as wide as
   * its widest entry up to a cap and wraps past it, so a long one never widens the page; every other column fits.
   */
  size: 'desc' | 'capped' | 'fit'
  /** The sheet's column width, in characters. */
  width: number
  /** The cell as the PDF prints it. */
  text: (line: any, i: number) => string
  /** The cell on the sheet: a figure stays a number. */
  value: (line: any, i: number) => string | number | null
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
const percent = (v: unknown): string => (num(v) === null ? '' : `${Number(v)}%`)
const trimmed = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

type Def = Omit<PrintLineColumn, 'key' | 'value'> & { value?: PrintLineColumn['value'] }

/** The columns of `spec`, in print order, headed in `locale`. */
export function printLineColumns(spec: PrintLineSpec, locale?: string): PrintLineColumn[] {
  const i18n = invoiceDocI18n(locale)
  const H = i18n.header
  const A = i18n.article
  const articleOf = (l: any): PrintArticle | undefined => (l?.productId ? spec.articles?.get(String(l.productId)) : undefined)
  const figures = (l: any) => documentLineFigures(l, spec.document ?? {})
  // A line's amounts as its page shows them: a credit note's with a minus (#1340); the quantity and the price as typed.
  const shown = (n: number) => shownAmount(spec.document?.type, n)
  const text = (heading: string, size: Def['size'], width: number, read: (l: any) => string): Def =>
    ({ heading, align: 'left', type: 'text', size, width, text: read })
  const figure = (heading: string, type: PrintCellType, width: number, read: (l: any) => unknown, show: (v: unknown) => string): Def =>
    ({ heading, align: 'right', type, size: 'fit', width, text: (l) => (num(read(l)) === null ? '' : show(read(l))), value: (l) => num(read(l)) })

  const defs: Record<string, Def> = {
    lineNo: { heading: H.lineNo, align: 'left', type: 'int', size: 'fit', width: 7, text: (_l, i) => String(i + 1), value: (_l, i) => i + 1 },
    description: text(H.description, 'desc', 46, (l) => String(l.description ?? '')),
    code: text(H.code, 'capped', 16, (l) => trimmed(articleOf(l)?.code)),
    tariffCode: text(H.tariffCode, 'capped', 14, (l) => trimmed(articleOf(l)?.tariffCode)),
    // The legacy column's own rule: a quantity is always printed, a missing one as 0.
    qty: { ...figure(H.quantity, 'quantity', 11, (l) => l.quantity, trimQty), text: (l) => trimQty(l.quantity) },
    unit: { ...text(H.unit, 'fit', 10, (l) => unitLabel(l.unit, locale)), align: 'center' },
    unitPrice: { ...figure(H.unitPrice, 'price', 13, (l) => l.unitPrice, price), text: (l) => price(l.unitPrice) },
    discount: figure(H.discount, 'percent', 9, (l) => (Number(l.discount) ? l.discount : null), money),
    taxRate: figure(H.taxRate, 'percent', 9, (l) => l.taxRate, percent),
    warehouse: text(H.warehouse, 'capped', 18, (l) => (l.warehouseId ? spec.warehouses?.get(String(l.warehouseId)) ?? '' : '')),
    // NET and GROSS: the figures the document's page shows for the line, to the cent (owner, 2026-12-12).
    lineSubtotal: figure(H.subtotal, 'money', 15, (l) => shown(figures(l).net), money),
    lineTotal: figure(H.grossTotal, 'money', 15, (l) => shown(figures(l).gross), money),
    [`${PRODUCT_COLUMN_PREFIX}type`]: text(A.type, 'capped', 14, (l) => {
      const type = trimmed(articleOf(l)?.type)
      return (A.types as Record<string, string>)[type] ?? type
    }),
    [`${PRODUCT_COLUMN_PREFIX}categoryId`]: text(A.category, 'capped', 18, (l) => trimmed(articleOf(l)?.category)),
    [`${PRODUCT_COLUMN_PREFIX}unit`]: { ...text(A.unit, 'fit', 9, (l) => (articleOf(l)?.unit ? unitLabel(articleOf(l)!.unit!, locale) : '')), align: 'center' },
    [`${PRODUCT_COLUMN_PREFIX}purchasePrice`]: figure(A.purchasePrice, 'price', 13, (l) => articleOf(l)?.purchasePrice, price),
    [`${PRODUCT_COLUMN_PREFIX}sellingPrice`]: figure(A.sellingPrice, 'price', 13, (l) => articleOf(l)?.sellingPrice, price),
    [`${PRODUCT_COLUMN_PREFIX}taxRate`]: figure(A.taxRate, 'percent', 9, (l) => articleOf(l)?.taxRate, percent),
  }

  /** A tier column: the slot found by NAME on the article (`tierFinalPrice`, as the grid's `tierPrice`), none for a zero. */
  const tierDef = (key: string): Def | undefined => {
    const tier = tierOfLineColumn(key)
    if (!tier) return undefined
    return figure(tierLabel(tier, locale), 'price', 13, (l) => {
      const article = articleOf(l)
      return article ? tierFinalPrice(article.priceTiers, tier) || null : null
    }, price)
  }

  const order = ['lineNo', ANCHOR_LINE_COLUMN, ...spec.keys.filter((k) => k !== ANCHOR_LINE_COLUMN && k !== 'lineNo')]
  const out: PrintLineColumn[] = []
  for (const key of order) {
    const def = defs[key] ?? tierDef(key)
    if (!def) continue
    out.push({ key, ...def, value: def.value ?? def.text })
  }
  return out
}

/** What an order sheet knows of an article: its two codes among the rest. */
export interface SheetArticleCodes {
  code?: string | null
  tariffCode?: string | null
}

export interface SheetCodeColumn {
  key: 'code' | 'tariffCode'
  heading: string
  /** The article's current code; blank without an article, or for one without a code. */
  of: (article: SheetArticleCodes | undefined) => string
}

/**
 * An order sheet's code columns (ORDO, ORDI: `lineColumns` ⊆ code, tariffCode), in the order asked, headed as the
 * invoice form heads them. A sheet prints them right after the article's name; none asked, none printed, and the
 * sheet is what it always was.
 */
export function sheetCodeColumns(keys: readonly string[] | undefined, locale?: string): SheetCodeColumn[] {
  const H = invoiceDocI18n(locale).header
  return (keys ?? []).flatMap((key): SheetCodeColumn[] => (key === 'code' || key === 'tariffCode'
    ? [{ key, heading: H[key], of: (article) => trimmed(article?.[key]) }]
    : []))
}
