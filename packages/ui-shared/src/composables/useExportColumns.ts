/**
 * Canonical column catalog shared between the ExportDialog UI and
 * the reporting generators. Keep `key` values in lockstep with:
 *  - packages/reporting/src/excel/invoicing-list.excel.ts (COLUMN_DEFS)
 *  - packages/reporting/src/pdf/invoicing-list.pdf.ts     (COLUMN_DEFS)
 *  - packages/api/src/invoicing/controllers/invoice-export.controller.ts (ALLOWED_COLUMN_KEYS)
 */

export type ExportMode = 'compact' | 'detailed'
export type DocType = 'invoice' | 'proforma' | 'offer' | 'credit_note' | 'debit_note' | 'cash_sale' | 'bill'

export interface ExportColumn {
  key: string
  i18n: string              // i18n key (fallback label used when no translation exists)
  label: string             // plain-English label used if the i18n key resolves to itself
  modes: ExportMode[]       // which modes offer this column
  docs?: DocType[]          // restrict to specific docTypes; omit = all
  defaultOn: boolean        // initial checkbox state
  defaultOnByMode?: Partial<Record<ExportMode, boolean>> // per-mode override of defaultOn
  align?: 'start' | 'end'
  /**
   * A column of the printed line table. A document's print no longer takes these from here: its lines print with the
   * line grid's own columns (`lineColumns`, owner 2026-12-10), so `columns` carries only what it still decides.
   */
  line?: true
  /** A field of the document's contact: a list export shows these as a group of their own, „Contact fields" (#1348). */
  contact?: true
  /**
   * Offered by a list export only (`filterColumns(…, { list: true })`), in the modes it names. A document's Print dialog
   * does not offer it: the printed form already names its party in full.
   */
  listModes?: ExportMode[]
}

export const EXPORT_COLUMNS: ExportColumn[] = [
  { key: 'number',       i18n: 'invoicing.invoiceNumber', label: 'Number',      modes: ['compact','detailed'], defaultOn: true },
  // Merged sales/purchase grids only — distinguishes invoice / credit note / debit note rows.
  // Off by default in detailed mode so the single-document Print dialog stays unchanged.
  { key: 'type',         i18n: 'invoicing.documentType',  label: 'Type',        modes: ['compact','detailed'], docs: ['invoice','bill'], defaultOn: true, defaultOnByMode: { detailed: false } },
  { key: 'issueDate',    i18n: 'invoicing.issueDate',     label: 'Issue Date',  modes: ['compact','detailed'], defaultOn: true },
  { key: 'dueDate',      i18n: 'invoicing.dueDate',       label: 'Due Date',    modes: ['compact'], listModes: ['detailed'], docs: ['invoice','proforma','offer','bill'], defaultOn: true, defaultOnByMode: { detailed: false } },
  // The contact's fields (#1348): a list export groups them as „Contact fields", in both modes; the EIK and the VAT
  // number are a list export's only in detailed mode, and the VAT number is never a compact print's.
  { key: 'contactName',  i18n: 'invoicing.contact',       label: 'Contact',     modes: ['compact','detailed'], defaultOn: true, contact: true },
  { key: 'contactTaxId', i18n: 'export.contactTaxId',     label: 'EIK',         modes: ['compact'], listModes: ['detailed'], defaultOn: false, contact: true },
  { key: 'contactVatNumber', i18n: 'export.contactVatNumber', label: 'VAT number', modes: [], listModes: ['compact','detailed'], defaultOn: false, contact: true },
  // Status/currency stay default-on for the detailed (print) flow but start unticked on the
  // compact list exports — those are journal-style reports where both are noise.
  { key: 'status',       i18n: 'common.status',           label: 'Status',      modes: ['compact','detailed'], defaultOn: true, defaultOnByMode: { compact: false } },
  { key: 'currency',     i18n: 'common.currency',         label: 'Currency',    modes: ['compact','detailed'], defaultOn: true, defaultOnByMode: { compact: false } },
  // Net / VAT / gross are the three figures the journal report is read for, so all three
  // are on by default — the totals line sums each of them.
  // #1431: every document field a list's compact export offers, its detailed export offers too (`listModes`), unticked
  // there so the detailed export opens as it did; a document's Print dialog is unchanged.
  { key: 'subtotal',     i18n: 'common.subtotal',         label: 'Subtotal',    modes: ['compact'], listModes: ['detailed'], defaultOn: true, defaultOnByMode: { detailed: false }, align: 'end' },
  { key: 'taxTotal',     i18n: 'invoicing.tax',           label: 'Tax',         modes: ['compact'], listModes: ['detailed'], defaultOn: true, defaultOnByMode: { detailed: false }, align: 'end' },
  { key: 'total',        i18n: 'common.total',            label: 'Total',       modes: ['compact','detailed'], defaultOn: true, align: 'end' },
  { key: 'amountPaid',   i18n: 'invoicing.amountPaid',    label: 'Amount Paid', modes: ['compact'], listModes: ['detailed'], docs: ['invoice','bill','cash_sale'], defaultOn: false, align: 'end' },
  { key: 'amountDue',    i18n: 'invoicing.amountDue',     label: 'Amount Due',  modes: ['compact'], listModes: ['detailed'], docs: ['invoice','bill'], defaultOn: false, align: 'end' },
  { key: 'reference',    i18n: 'invoicing.reference',     label: 'Reference',   modes: ['compact'], listModes: ['detailed'], defaultOn: false },
  { key: 'paymentMethod',i18n: 'invoicing.paymentMethod', label: 'Payment Method', modes: ['compact'], listModes: ['detailed'], defaultOn: true, defaultOnByMode: { detailed: false } },
  // line-level columns (detailed only): the list exports' line rows. A document's print takes the line grid's instead.
  { key: 'lineNo',       i18n: 'invoicing.lineNo',        label: 'Line #',      modes: ['detailed'], defaultOn: true, line: true },
  { key: 'description',  i18n: 'common.description',      label: 'Description', modes: ['detailed'], defaultOn: true, line: true },
  { key: 'quantity',     i18n: 'common.qty',              label: 'Qty',         modes: ['detailed'], defaultOn: true, align: 'end', line: true },
  { key: 'unit',         i18n: 'common.unit',             label: 'Unit',        modes: ['detailed'], defaultOn: true, line: true },
  { key: 'unitPrice',    i18n: 'invoicing.unitPrice',     label: 'Unit Price',  modes: ['detailed'], defaultOn: true, align: 'end', line: true },
  { key: 'discount',     i18n: 'invoicing.discount',      label: 'Discount',    modes: ['detailed'], defaultOn: false, align: 'end', line: true },
  { key: 'taxRate',      i18n: 'invoicing.taxRate',       label: 'Tax Rate',    modes: ['detailed'], defaultOn: false, align: 'end', line: true },
  { key: 'lineTotal',    i18n: 'invoicing.lineTotal',     label: 'Line Total',  modes: ['detailed'], defaultOn: true, align: 'end', line: true },
]

const LINE_KEYS = new Set(EXPORT_COLUMNS.filter(c => c.line).map(c => c.key))

/**
 * A document print's `columns` without the line table's keys: its lines print with the line grid's columns
 * (`lineColumns`), and `columns` decides only what is left (the compact mode's columns, the Excel sheet's header fields).
 */
export function documentColumns(columns: readonly string[] | undefined): string[] {
  return (columns ?? []).filter(k => !LINE_KEYS.has(k))
}

/**
 * FR-03: the aggregated cash-register export pivots to one row PER PRODUCT across the
 * period, so it has its own column catalog (document-header columns don't exist there).
 * Labels reuse existing i18n keys. Kept in sync with the server allowlist + the
 * cash-agg generators in packages/reporting.
 */
export const CASH_AGG_COLUMNS: ExportColumn[] = [
  { key: 'productName',  i18n: 'warehouse.product',      label: 'Product',    modes: ['compact','detailed'], defaultOn: true },
  { key: 'sku',          i18n: 'warehouse.sku',          label: 'SKU',        modes: ['compact','detailed'], defaultOn: true },
  { key: 'unit',         i18n: 'common.unit',            label: 'Unit',       modes: ['compact','detailed'], defaultOn: true },
  { key: 'totalQuantity',i18n: 'common.qty',             label: 'Qty',        modes: ['compact','detailed'], defaultOn: true, align: 'end' },
  { key: 'avgUnitPrice', i18n: 'invoicing.unitPrice',    label: 'Unit Price', modes: ['compact','detailed'], defaultOn: true, align: 'end' },
  { key: 'netTotal',     i18n: 'common.subtotal',        label: 'Subtotal',   modes: ['compact','detailed'], defaultOn: true, align: 'end' },
  { key: 'taxTotal',     i18n: 'invoicing.tax',          label: 'Tax',        modes: ['compact','detailed'], defaultOn: true, align: 'end' },
  { key: 'grossTotal',   i18n: 'common.total',           label: 'Total',      modes: ['compact','detailed'], defaultOn: true, align: 'end' },
]

/** Where the columns are offered: a list export (`list`) offers its own columns too (`listModes`). */
export interface ColumnScope {
  list?: boolean
}

/** Columns applicable to the given mode + docType. */
export function filterColumns(mode: ExportMode, docType: DocType, scope: ColumnScope = {}): ExportColumn[] {
  return EXPORT_COLUMNS.filter(c =>
    (c.modes.includes(mode) || (!!scope.list && !!c.listModes?.includes(mode))) && (!c.docs || c.docs.includes(docType)),
  )
}

/** Default on/off selection for a (mode, docType) pair. Per-mode overrides beat defaultOn. */
export function defaultSelection(mode: ExportMode, docType: DocType, scope: ColumnScope = {}): string[] {
  return filterColumns(mode, docType, scope)
    .filter(c => c.defaultOnByMode?.[mode] ?? c.defaultOn)
    .map(c => c.key)
}

/** Used by tests to pin catalog ↔ backend allowlist alignment. */
export const ALL_COLUMN_KEYS: string[] = EXPORT_COLUMNS.map(c => c.key)
