import { ref, computed, watch, type Ref } from 'vue'
import { GR_COLUMNS, savedGRSelection, type GRColumn } from './useGRColumns'
import { orderColumnKeys } from './useGridColumns'

/**
 * The line grid's columns, ONE choice per (user × org × doc type): which are shown and in what order (2026-12-07).
 *
 * The grid's columns are a line's own (`INVOICE_LINE_COLUMNS`) and, on a supplier bill while „With product update" is
 * on, the product columns it writes to the article (`GR_COLUMNS`, keyed `gr:<key>`). They used to be two choices in two
 * dialogs: "Columns" for the line's, and „Configure columns" for the product's, which always drew them after every
 * line column. Now one dialog lists every column of the mode the grid is in, each one shown or not, in an order the
 * person drags it into (or moves up and down). A product column is listed only while the bill updates its products, and
 * keeps its place and its tick while it is not.
 *
 * Storage `lgr:line-grid-cols:<user>:<org>:<docType>` → `{ v: 2, order, hidden, shown }`:
 *   - a column on by default is shown unless `hidden` names it; one off by default only when `shown` names it, so a
 *     column the catalog gains later starts as its default says;
 *   - `order` is the order of every column, the product ones too (empty: the catalog's); a column it does not name goes
 *     after the one before it in the catalog (`orderColumnKeys`).
 * On the first load with nothing stored there, the choice starts from what the two old dialogs saved — the line's
 * columns (`lgr:invoice-line-cols:<user>:<org>:<docType>`, `{order, hidden}` or the older string[] of shown keys) and
 * the bill's product columns (`lgr:gr-columns:<user>:<org>`, which the receipt form read too) — each also under `anon`,
 * where a preference went before the user was known; and it is stored at once, so a later reset sticks.
 * `description` is the anchor: never hidden, never moved, always first.
 *
 * The choice itself is `useLineColumnChoice`, which the stock movement's grid (`useMovementLineColumns`) and the order
 * trees (`useTreeCodeColumns`) keep theirs with too.
 */

export type InvoiceDocType =
  | 'invoice'
  | 'proforma'
  | 'offer'
  | 'credit_note'
  | 'debit_note'
  | 'purchase_invoice'
  | 'purchase_credit_note'
  | 'purchase_debit_note'
  | 'cash_sale'

export interface LineColumn {
  key: string
  i18n: string
  align?: 'start' | 'end'
  /** CSS width for <th>/<td>. */
  width?: string
  defaultOn: boolean
  /** Restrict the column to specific doc types; omit = all. */
  docs?: InvoiceDocType[]
}

/** A column of the line grid: a line's own, or (`gr`) a product column of a bill that updates its products. */
export interface LineGridColumn {
  key: string
  /** The heading's locale key. A product column's heading is `grColumnLabel(gr)`: a tier by its label. */
  i18n?: string
  align?: 'start' | 'end'
  width?: string
  defaultOn: boolean
  /** The product column this one is: its cell is `GRProductUpdateCell`. */
  gr?: GRColumn
}

/**
 * The class of a line grid's column, for its heading AND every cell under it (owner, 2026-12-10: a figure is read from
 * the right, under its heading). One function for both, so a heading and its cells cannot disagree;
 * `ui-shared/styles/line-grid.css` puts the value of a field in such a cell at its end.
 */
export function lineCellAlign(col: Pick<LineGridColumn, 'align'>): string | undefined {
  return col.align === 'end' ? 'text-end' : undefined
}

export interface LineColumnEntry {
  key: string
  /** A heading already in the reader's language (the Products export's), drawn as it is. */
  title?: string
  i18n?: string
  /** A product column: the dialog heads it as the grid does (`grColumnLabel`) and says it updates the article. */
  gr?: GRColumn
  visible: boolean
  locked: boolean
}

/**
 * A grid's choice as a dialog edits it: its entries, and the choice's own actions. A document's Print dialog takes it
 * (`ExportDialog`'s `lineChoice`), so a column ticked or moved there is ticked or moved in the grid (owner, 2026-12-10).
 */
export interface LineColumnControls {
  entries: LineColumnEntry[]
  toggle: (key: string) => void
  move: (key: string, dir: -1 | 1) => void
  reorder: (keys: string[]) => void
  selectAll: () => void
  selectNone: () => void
  resetDefaults: () => void
}

/**
 * The article's codes as two columns of every line grid (2026-12-07): the code the previous system knew it by (`code`)
 * and its customs tariff code (`tariffCode`). Off by default and read only: a line stores neither, so a cell shows the
 * article's CURRENT code (`line-product-codes.ts`), blank on a line without an article or for an article without one.
 * The widths read a 13-digit code (an EAN) and a 10-digit tariff code whole, on one line; the article's column, which
 * takes what the fixed columns leave, is what gives them the room.
 */
export const PRODUCT_CODE_COLUMNS: LineColumn[] = [
  { key: 'code',        i18n: 'warehouse.code',       defaultOn: false, width: '124px' },
  { key: 'tariffCode',  i18n: 'warehouse.tariffCode', defaultOn: false, width: '112px' },
]

// Widths are as narrow as each column's content allows (the cells carry 6px gutters): the
// description column takes whatever is left, so every pixel saved here shows more of the row.
export const INVOICE_LINE_COLUMNS: LineColumn[] = [
  { key: 'description', i18n: 'common.description',  defaultOn: true },
  // The article's codes, beside the article (2026-12-07).
  ...PRODUCT_CODE_COLUMNS,
  { key: 'qty',         i18n: 'invoicing.qty',       defaultOn: true,  align: 'end',  width: '84px' },
  { key: 'unit',        i18n: 'invoicing.unit',      defaultOn: true,                  width: '84px' },
  // the price picker icon + a combobox that shows the price to four decimals ("19.6000")
  { key: 'unitPrice',   i18n: 'invoicing.unitPrice', defaultOn: true,  align: 'end',  width: '168px' },
  // discount is on every document type: Invoice, the quotes (Proforma, Offer), a supplier's bill (#1784),
  // the notes that correct an invoice (FR-22.4 — a note copies the invoice's discounted lines) and a
  // cash sale (owner, 2026-12-13: toggled on and off as on an invoice).
  { key: 'discount',    i18n: 'invoicing.discount',  defaultOn: false, align: 'end',  width: '72px' },
  { key: 'taxRate',     i18n: 'invoicing.taxRate',   defaultOn: false, align: 'end',  width: '100px' },
  { key: 'warehouse',   i18n: 'warehouse.warehouse', defaultOn: false,                 width: '150px' },
  // net line amount (qty × unit price, less the line discount) — the default money column,
  // positioned right before the gross Total so enabling Total puts the pair side-by-side.
  { key: 'lineSubtotal', i18n: 'invoicing.subtotal', defaultOn: true,  align: 'end',  width: '100px' },
  { key: 'lineTotal',   i18n: 'common.total',        defaultOn: false, align: 'end',  width: '100px' },
]

/**
 * The line columns the old "Columns" dialog knew. It stored what it HID, so a column it listed and did not hide was
 * shown — but a column added since was never in it, and starts as its own default says.
 */
const LEGACY_LINE_KEYS = new Set([
  'description', 'qty', 'unit', 'unitPrice', 'discount', 'taxRate', 'warehouse', 'lineSubtotal', 'lineTotal',
])

/** A product column's key in the line grid: its own key would clash with the line's (`unit`, `taxRate`). */
export const PRODUCT_COLUMN_PREFIX = 'gr:'

/**
 * The product columns, after every line column: where „Configure columns" always drew them, so a grid starts as it was.
 * Each starts on or off as that dialog started it (the buying and selling price, three tiers by name).
 */
export const PRODUCT_UPDATE_COLUMNS: LineGridColumn[] = GR_COLUMNS.map((c) => ({
  key: `${PRODUCT_COLUMN_PREFIX}${c.key}`,
  i18n: c.i18n,
  align: c.align,
  defaultOn: c.defaultOn,
  gr: c,
}))

export interface UseInvoiceLineColumnsOpts {
  userId?: Ref<string | undefined> | (() => string | undefined)
  orgId?: Ref<string | undefined> | (() => string | undefined)
  /**
   * The document can update its products (a supplier bill): the catalog has the product columns, and this says whether
   * they are in the grid now (the switch on, the bill in the org's currency). Absent: there are none.
   */
  productUpdate?: Ref<boolean> | (() => boolean)
}

export function unwrap<T>(v: Ref<T> | (() => T) | undefined): T | undefined {
  if (!v) return undefined
  return typeof v === 'function' ? (v as () => T)() : v.value
}

export interface LineGridPref {
  order: string[]
  hidden: string[]
  shown: string[]
}

const EMPTY: LineGridPref = { order: [], hidden: [], shown: [] }

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []
}

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/**
 * The line columns' order as the old "Columns" dialog drew it: the saved keys, then each one it lacks put in before the
 * first saved key the catalog lists after it. With nothing saved, the catalog's order. The anchor stays first.
 */
function legacyLineOrder(catalog: readonly string[], saved: readonly string[]): string[] {
  const anchor = catalog[0]
  const out = saved.filter((k) => catalog.includes(k))
  for (const k of catalog) {
    if (out.includes(k)) continue
    const at = out.findIndex((o) => catalog.indexOf(o) > catalog.indexOf(k))
    out.splice(at === -1 ? out.length : at, 0, k)
  }
  return [anchor, ...out.filter((k) => k !== anchor)]
}

/**
 * The one choice, built from what the two old dialogs stored (`null`: neither stored anything).
 *
 * - The line columns' `{order, hidden}`: every column it knew (`LEGACY_LINE_KEYS`) and does not hide was shown,
 *   whatever its default (the old reading); a column added since starts as its default says (the codes, off). The
 *   older string[]: the shown keys. `addedSince`: a column that dialog did not list for this document type.
 * - The product columns' string[]: the shown ones. They stood after every line column, in catalog order, so with a
 *   line order saved they go after it; without one, the catalog's order already puts them there.
 */
export function migrateLineGridPref(
  lineColumns: readonly LineGridColumn[],
  productColumns: readonly LineGridColumn[],
  oldLine: unknown,
  oldProduct: readonly string[] | null,
  addedSince: readonly string[] = [],
): LineGridPref | null {
  if (oldLine === null && oldProduct === null) return null
  const anchor = lineColumns[0]?.key
  const pref: LineGridPref = { order: [], hidden: [], shown: [] }
  const note = (col: LineGridColumn, visible: boolean) => {
    if (col.key === anchor) return
    if (col.defaultOn && !visible) pref.hidden.push(col.key)
    if (!col.defaultOn && visible) pref.shown.push(col.key)
  }
  const lineKeys = lineColumns.map((c) => c.key)
  if (Array.isArray(oldLine)) {
    const shown = new Set(strings(oldLine))
    for (const col of lineColumns) note(col, shown.has(col.key))
  } else if (oldLine && typeof oldLine === 'object') {
    const hidden = new Set(strings((oldLine as { hidden?: unknown }).hidden))
    for (const col of lineColumns) note(col, LEGACY_LINE_KEYS.has(col.key) && !addedSince.includes(col.key) ? !hidden.has(col.key) : col.defaultOn)
    const saved = strings((oldLine as { order?: unknown }).order).filter((k) => lineKeys.includes(k))
    if (saved.length) pref.order = [...legacyLineOrder(lineKeys, saved), ...productColumns.map((c) => c.key)]
  }
  if (oldProduct) {
    const shown = new Set(oldProduct.map((k) => `${PRODUCT_COLUMN_PREFIX}${k}`))
    for (const col of productColumns) note(col, shown.has(col.key))
  }
  return pref
}

/** What a grid's one column choice is made of (`useLineColumnChoice`). */
export interface LineColumnChoiceSpec {
  /** The grid's own columns, its anchor first: the anchor is never hidden, never moved, always first. */
  lineColumns: readonly LineGridColumn[]
  /** The product-update columns (`gr`), after them in the catalog. */
  productColumns?: readonly LineGridColumn[]
  /**
   * Whether a column is in the grid's mode now (absent: every one is). A column that is not — a product column while
   * the document updates no product, a cost the role does not see — is neither listed nor drawn, and keeps its place
   * and its tick meanwhile.
   */
  offered?: (col: LineGridColumn) => boolean
  /** Where the choice is kept: `lgr:line-grid-cols:<user>:<org>:<grid>`. */
  storageKey: () => string
  /** The choice to start from while nothing is kept there yet (what older dialogs saved); null: the defaults. */
  migrate?: () => LineGridPref | null
}

/**
 * What a grid keeps under its key, or (`migrated`) the choice the old dialogs' keys start it from, or none. Reading
 * writes nothing: the grid keeps a migrated choice when it opens (`useLineColumnChoice`).
 */
function storedPref(spec: Pick<LineColumnChoiceSpec, 'storageKey' | 'migrate'>): { pref: LineGridPref; migrated: boolean } {
  const stored = readJson(spec.storageKey()) as Partial<LineGridPref> & { v?: unknown } | null
  if (stored && typeof stored === 'object' && stored.v === 2) {
    return { pref: { order: strings(stored.order), hidden: strings(stored.hidden), shown: strings(stored.shown) }, migrated: false }
  }
  const migrated = spec.migrate?.() ?? null
  return { pref: migrated ?? { ...EMPTY }, migrated: !!migrated }
}

/**
 * How a choice reads: its columns in the person's order, which are in the grid's mode, which are shown. One reading for
 * the grid (`useLineColumnChoice`) and for a print made where there is no grid (`storedLineGridKeys`).
 */
function readingOf(spec: LineColumnChoiceSpec) {
  const catalog = [...spec.lineColumns, ...(spec.productColumns ?? [])]
  const anchor = catalog[0]?.key ?? ''
  const catalogKeys = catalog.map((c) => c.key)
  const byKey = new Map(catalog.map((c) => [c.key, c]))
  /** Every column of the catalog, in the person's order, the anchor first. */
  const orderedKeys = (pref: LineGridPref): string[] =>
    [anchor, ...orderColumnKeys(catalogKeys, pref.order).filter((k) => k !== anchor)]
  const inMode = (key: string): boolean => {
    const col = byKey.get(key)
    return !!col && (key === anchor || !spec.offered || spec.offered(col))
  }
  const isVisible = (pref: LineGridPref, key: string): boolean => {
    if (key === anchor) return true
    const col = byKey.get(key)
    if (!col) return false
    return col.defaultOn ? !pref.hidden.includes(key) : pref.shown.includes(key)
  }
  /** The columns of the mode the grid is in, in order. */
  const modeKeys = (pref: LineGridPref): string[] => orderedKeys(pref).filter(inMode)
  return { anchor, byKey, orderedKeys, inMode, isVisible, modeKeys }
}

/**
 * A grid's shown columns in order, its anchor first, read from what is stored: what `useLineColumnChoice(spec).selected`
 * holds, without the composable and without writing anything. For a print made where the grid is not open (a list
 * row's „Печат", a mail).
 */
export function storedLineGridKeys(spec: LineColumnChoiceSpec): string[] {
  const { isVisible, modeKeys } = readingOf(spec)
  const { pref } = storedPref(spec)
  return modeKeys(pref).filter((k) => isVisible(pref, k))
}

/**
 * ONE column choice for a line grid: which columns are shown and in what order, kept per user, org and grid, as
 * described at the head of this file. The supplier bill's (#1096), and since 2026-12-07 every line grid's.
 */
export function useLineColumnChoice(spec: LineColumnChoiceSpec) {
  const reading = readingOf(spec)
  const { anchor, byKey, inMode } = reading
  const storageKey = computed(spec.storageKey)

  const pref = ref<LineGridPref>({ ...EMPTY })

  function save() {
    try {
      localStorage.setItem(storageKey.value, JSON.stringify({ v: 2, ...pref.value }))
    } catch {
      /* quota / private-browsing */
    }
  }

  function load() {
    // Nothing of its own yet: start from what the old dialogs saved, and keep it, so it is read once.
    const kept = storedPref(spec)
    pref.value = kept.pref
    if (kept.migrated) save()
  }

  watch(storageKey, load, { immediate: true })

  /** Every column of the catalog, in the person's order, the anchor first. */
  const orderedKeys = computed<string[]>(() => reading.orderedKeys(pref.value))

  function isVisible(key: string): boolean {
    return reading.isVisible(pref.value, key)
  }

  /** The columns of the mode the grid is in (the product ones only while the bill updates its products). */
  const availableColumns = computed<LineGridColumn[]>(() =>
    reading.modeKeys(pref.value).map((k) => byKey.get(k)!))

  /** Shown keys of the mode, in order (drives isColActive). */
  const selected = computed<string[]>(() => availableColumns.value.filter((c) => isVisible(c.key)).map((c) => c.key))

  /** Shown column defs of the mode, in order (drives thead/tbody rendering). */
  const activeColumns = computed<LineGridColumn[]>(() => availableColumns.value.filter((c) => isVisible(c.key)))

  /** The mode's columns in order with visible/locked flags (drives the reorderable picker). */
  const entries = computed<LineColumnEntry[]>(() =>
    availableColumns.value.map((c) => ({ key: c.key, i18n: c.i18n, gr: c.gr, visible: isVisible(c.key), locked: c.key === anchor })))

  function setVisible(next: LineGridPref, key: string, visible: boolean) {
    const col = byKey.get(key)
    if (!col || key === anchor) return
    next.hidden = next.hidden.filter((k) => k !== key)
    next.shown = next.shown.filter((k) => k !== key)
    if (col.defaultOn && !visible) next.hidden.push(key)
    if (!col.defaultOn && visible) next.shown.push(key)
  }

  function update(change: (next: LineGridPref) => void) {
    const next: LineGridPref = { order: [...pref.value.order], hidden: [...pref.value.hidden], shown: [...pref.value.shown] }
    change(next)
    pref.value = next
    save()
  }

  function toggle(key: string) {
    if (key === anchor || !byKey.has(key)) return
    update((next) => setVisible(next, key, !isVisible(key)))
  }

  /**
   * The columns of the mode put in `keys`' order. A column of the other mode (a product column while the bill updates
   * nothing) keeps its place among them: the moved ones fill the places the mode's columns held.
   */
  function placeInOrder(keys: string[]) {
    const all = orderedKeys.value
    const movable = all.filter((k) => k !== anchor && inMode(k))
    const order = [...new Set(keys)].filter((k) => movable.includes(k))
    for (const k of movable) if (!order.includes(k)) order.push(k)
    let i = 0
    update((next) => { next.order = all.map((k) => (k !== anchor && inMode(k) ? order[i++] : k)) })
  }

  /** One place up (-1) or down (1) among the columns the dialog lists. */
  function move(key: string, dir: -1 | 1) {
    const order = availableColumns.value.map((c) => c.key).filter((k) => k !== anchor)
    const idx = order.indexOf(key)
    const to = idx + dir
    if (idx === -1 || to < 0 || to >= order.length) return
    order.splice(idx, 1)
    order.splice(to, 0, key)
    placeInOrder(order)
  }

  /** FR-05 (#12): drag & drop reorder. The anchor stays pinned first regardless of input. */
  function reorder(keys: string[]) {
    placeInOrder(keys.filter((k) => k !== anchor))
  }

  /** Every column the dialog lists, shown. */
  function selectAll() {
    update((next) => { for (const c of availableColumns.value) setVisible(next, c.key, true) })
  }

  /** Every column the dialog lists, hidden (the anchor stays). */
  function selectNone() {
    update((next) => { for (const c of availableColumns.value) setVisible(next, c.key, false) })
  }

  /**
   * Every column back to its default, in the catalog's order, the product ones too. Stored as such: with nothing
   * stored, the next load would start from the old dialogs' choice again, and the reset would not stick.
   */
  function resetDefaults() {
    pref.value = { ...EMPTY }
    save()
  }

  return {
    selected,
    availableColumns,
    activeColumns,
    entries,
    toggle,
    move,
    reorder,
    selectAll,
    selectNone,
    resetDefaults,
  }
}

/** A document type's line grid: its columns, where its choice is kept, and the old dialogs' keys it starts from. */
function invoiceLineChoice(docType: InvoiceDocType, opts: UseInvoiceLineColumnsOpts): LineColumnChoiceSpec {
  const lineColumns: LineGridColumn[] = INVOICE_LINE_COLUMNS.filter((c) => !c.docs || c.docs.includes(docType))
    .map(({ docs: _docs, ...c }) => c)
  const productColumns: LineGridColumn[] = opts.productUpdate ? PRODUCT_UPDATE_COLUMNS : []
  const userId = () => unwrap(opts.userId) || 'anon'
  const orgId = () => unwrap(opts.orgId) || 'no-org'

  return {
    lineColumns,
    productColumns,
    offered: (col) => !col.gr || !!unwrap(opts.productUpdate),
    storageKey: () => `lgr:line-grid-cols:${userId()}:${orgId()}:${docType}`,
    migrate: () => migrateLineGridPref(
      lineColumns,
      productColumns,
      readJson(`lgr:invoice-line-cols:${userId()}:${orgId()}:${docType}`) ?? readJson(`lgr:invoice-line-cols:anon:${orgId()}:${docType}`),
      productColumns.length ? savedGRSelection(unwrap(opts.userId), unwrap(opts.orgId)) : null,
      docType === 'purchase_invoice' ? ['discount'] : [], // #1784: the old dialog listed none on a bill
    ),
  }
}

export function useInvoiceLineColumns(
  docType: InvoiceDocType,
  opts: UseInvoiceLineColumnsOpts = {},
) {
  return useLineColumnChoice(invoiceLineChoice(docType, opts))
}

/**
 * The columns a document type's line grid shows, in order, the description first: `useInvoiceLineColumns(docType, …)
 * .selected`, read from storage with the same defaults and the same first start from the old dialogs' keys, for a print
 * made where the grid is not open — a list row's „Печат", a mail (owner, 2026-12-10: a print's line columns are the
 * grid's). It writes nothing.
 *
 * `productUpdate`: on a supplier bill, whether its product columns are in the grid (the form's switch on, and a bill that
 * can update its products); left out for a document type that has none.
 */
export function lineGridVisibleKeys(
  docType: InvoiceDocType,
  userId: string | undefined,
  orgId: string | undefined,
  productUpdate?: boolean,
): string[] {
  return storedLineGridKeys(invoiceLineChoice(docType, {
    userId: () => userId,
    orgId: () => orgId,
    productUpdate: productUpdate === undefined ? undefined : () => productUpdate,
  }))
}
