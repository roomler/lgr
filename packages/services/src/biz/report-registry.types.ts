/**
 * FR-06 (#14) — the report registry's CONTRACT: its types plus the pure functions that
 * operate on an entry without touching a database.
 *
 * `report-registry.ts` is server-only — its handlers reach Mongo through the models, so
 * importing it anywhere near a browser bundle would drag mongoose along. Everything here is
 * import-pure, which is why the access gate (`canAccessReport`), the parameter validator
 * (`validateParams`) and the wire projection (`toReportMeta`) live in this file rather than
 * next to the entries they are applied to: they are the part worth unit-testing, and this
 * way that test boots nothing.
 *
 * The wire contract: the UI's ONLY source of report metadata is
 * `GET /org/:orgId/reports/catalog`, which returns `ReportMeta[]` — this file's shape,
 * mirrored (deliberately, not imported) in `web/src/modules/reports/types/report.ts`.
 */
import { NOTHING, can as grantCan, opensReport, reportCapOf, seesCosts, type CapabilityId, type Grant } from 'config/access'
import {
  cleanContactFilter,
  cleanProductFilter,
  withLegacyContactKeys,
  withLegacyProductKeys,
} from 'config/report-filters'
import type { AccessCaller } from './access/evaluate.js'
import { BULGARIAN_TIME_ZONE, localDayOf, zoneOrBulgarian } from './local-day.js'

export const REPORT_CATEGORIES = ['sales', 'purchase', 'receivables', 'inventory', 'accounting', 'fiscal'] as const
export type ReportCategory = (typeof REPORT_CATEGORIES)[number]

export type ReportOutput = 'table' | 'xlsx' | 'pdf'

/**
 * Parameter kinds the generic runner's filter bar knows how to render.
 * `period` is a from/to pair with presets (FR-6.11); the rest are single values.
 */
export type ParamType =
  | 'period'
  | 'date'
  | 'contact'
  | 'warehouse'
  | 'product'
  | 'category'
  | 'user'
  | 'select'
  /** Like `select`, but the value is a string[] of allowed option values. */
  | 'multiselect'
  | 'bool'
  | 'text'
  /**
   * FR-34.20: the Products list's filters (its query, `productListParams`) plus a multi-selection of articles (`ids`),
   * an object (`config/report-filters#ProductFilterValue`). A handler resolves it with `resolveReportProductIds`.
   */
  | 'productFilter'
  /**
   * FR-34.21: the Contacts list's filters (search, type, tags) plus a multi-selection (`ids`) and "no client"
   * (`config/report-filters#ContactFilterValue`). A handler resolves it with `resolveReportContactIds`.
   */
  | 'contactFilter'

/** Entity-reference params: the runner renders a server-searched autocomplete for each. */
export const LOOKUP_PARAM_TYPES = ['contact', 'warehouse', 'product', 'category', 'user'] as const

export interface ParamOption {
  value: string
  labelKey: string
  /**
   * An option that reads a partition of its own (FR-34.6, `bills`: who we buy from is incoming-document data): the
   * catalog leaves it out for a caller without it (`offeredTo`), and the handler refuses a run that asks for it.
   */
  needs?: 'bills'
}

export interface ParamDef {
  key: string
  type: ParamType
  labelKey: string
  required?: boolean
  /** Applied when the caller omits the param. For `period`, a `PeriodPreset`. */
  default?: unknown
  /** `select` / `multiselect` only. */
  options?: ParamOption[]
  /**
   * `contact` params only — narrows the picker to one side of the ledger. The value may be
   * the key of another param (e.g. `operation`) whose current value picks the side, so a
   * purchases report offers suppliers and a sales report offers customers.
   */
  contactSideFrom?: { param: string; map: Record<string, 'customer' | 'supplier'> }
  /**
   * `contact` params only — a FIXED side, for reports where it never changes (a purchase
   * register only ever wants suppliers). `contactSideFrom` wins when both are present.
   */
  contactSide?: 'customer' | 'supplier'
}

/**
 * `status`: a document status (`paid`, `voided`…), which the UI prints in its own words.
 * `price`: a unit price or a unit cost (an average cost too), printed to four decimals on screen, in the sheet and in
 * the PDF (owner, 2026-12-07). `money` is an amount (a value, VAT, a total), at two.
 */
export type ColumnType = 'text' | 'money' | 'price' | 'quantity' | 'int' | 'percent' | 'date' | 'status'

export interface ReportColumn {
  key: string
  labelKey: string
  type?: ColumnType
  align?: 'start' | 'end' | 'center'
  /**
   * FR-27.6 field groups: a column only a role holding the group sees (`costs`: `products.costs`). The runner drops it,
   * its cells and its total for any other, on screen and in the file (`withoutFieldGroups`).
   */
  fieldGroup?: 'costs'
  /**
   * Heading and cells on one line, the column as wide as its widest value (owner, 2026-12-12): a document number, a
   * name of a document. A `date` column is on one line unless it says `false`.
   */
  nowrap?: boolean
  /** A column that may wrap (a contact's name): its widest, in px, so a long name takes a second line. */
  maxWidth?: number
  /**
   * The keys that order the rows this column leaves tied, in turn (`config/report-sort`): a date's time of day where
   * the row has one, then its document number.
   */
  sortWith?: string[]
  /**
   * The heading a file prints when the export request sends no word for the column: English, for a column only a
   * handler's own file has (FR-34.8's tree). Absent: the `labelKey`, as before.
   */
  heading?: string
  /** Printed in a file whatever columns the request picked, before them (the tree's Level, FR-34.8). */
  always?: boolean
}

/** One of several pages a cell opens: the cell lists them, each under its own label. */
export interface ReportLink {
  label: string
  href: string
}

/** A row's link for a column: one page for the whole cell, or a labelled page per name the cell lists. */
export type ReportCellLink = string | ReportLink[]

export interface ReportResult {
  columns: ReportColumn[]
  rows: Record<string, any>[]
  /** Column-key → summed value, rendered as the grid's totals row. */
  totals?: Record<string, number>
  meta?: {
    /** Set when the row cap kicked in — the UI shows "narrow the period" (FR-6.15). */
    truncated?: boolean
    cap?: number
    rowCount?: number
    /** The rows are in the order the file prints them (a tree, FR-34.8): the export does not sort them again. */
    ordered?: boolean
    [k: string]: any
  }
}

/**
 * What `GET /reports/catalog` returns per entry — everything the hub card and the runner
 * need, and nothing that would leak the gate (`permission`/`roles` stay server-side; a
 * report the caller may not run is simply absent from the response).
 */
export interface ReportMeta {
  id: string
  category: ReportCategory
  labelKey: string
  descriptionKey: string
  icon: string
  outputs: ReportOutput[]
  params: ParamDef[]
  /**
   * `runner` — the generic `/reports/:id` view drives it from `params` + the run endpoint.
   * `custom` — the entry has its own hand-written view; the card links straight at `route`.
   *   (P1's two moved invoicing pages are richer than the runner v1; converting them into
   *   registry handlers is P2-optional.)
   */
  view: 'runner' | 'custom'
  /** App-relative path inside the reports module, e.g. "/export" or "/inventory-valuation". */
  route: string
  /**
   * The format the runner's Export dialog starts on, when `outputs` offers it; absent: Excel. A register that is
   * printed and handed over (the sales documents) starts on PDF.
   */
  defaultExport?: 'xlsx' | 'pdf'
}

// ── Period presets (FR-6.11) ────────────────────────────────────────────────

export const PERIOD_PRESETS = [
  'today', 'this_week', 'this_month', 'last_month', 'this_quarter', 'this_year', 'custom',
] as const
export type PeriodPreset = (typeof PERIOD_PRESETS)[number]

export interface PeriodValue {
  preset?: PeriodPreset
  /** YYYY-MM-DD */
  from?: string
  /** YYYY-MM-DD */
  to?: string
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && DATE_RE.test(v)
}

/** The calendar day `y`-`m`-`d` (`m` from 0; a day or month past its end runs on, as `Date.UTC` does) as `YYYY-MM-DD`. */
function iso(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10)
}

/**
 * Resolve a preset into a concrete from/to pair of calendar days (`YYYY-MM-DD`), on the ORG's calendar: `timeZone` is
 * its zone (`orgTimeZone`, `Org.settings.timezone`), and today is the day its clock shows at `now`. The server never
 * trusts the client's arithmetic and always re-resolves; `custom` passes the caller's own from/to through.
 *
 * ⚠ Never the server's calendar (#1452): the server runs in UTC, so from 00:00 Sofia time (22:00 UTC, 21:00 in summer)
 * to 00:00 UTC a Sofia org's "today" was yesterday, "this month" on the 1st the month before and "this year" on
 * 1 January the year before. A zone this runtime does not know reads as Bulgarian time, as `orgTimeZone` reads it.
 * What the days mean to a query (the instants they span in that zone): `reports/report-zone.ts#periodBounds`.
 */
export function resolvePeriod(
  value: PeriodValue | undefined,
  timeZone: string = BULGARIAN_TIME_ZONE,
  now: Date = new Date(),
): { from?: string; to?: string } {
  const preset = value?.preset ?? 'custom'
  if (preset === 'custom') {
    return {
      from: isIsoDate(value?.from) ? value!.from : undefined,
      to: isIsoDate(value?.to) ? value!.to : undefined,
    }
  }
  const [y, month, d] = localDayOf(now, zoneOrBulgarian(timeZone)).split('-').map(Number)
  const m = month - 1
  switch (preset) {
    case 'today':
      return { from: iso(y, m, d), to: iso(y, m, d) }
    case 'this_week': {
      // ISO week: Monday-start.
      const dow = (new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7
      return { from: iso(y, m, d - dow), to: iso(y, m, d - dow + 6) }
    }
    case 'this_month':
      return { from: iso(y, m, 1), to: iso(y, m + 1, 0) }
    case 'last_month':
      return { from: iso(y, m - 1, 1), to: iso(y, m, 0) }
    case 'this_quarter': {
      const q = Math.floor(m / 3) * 3
      return { from: iso(y, q, 1), to: iso(y, q + 3, 0) }
    }
    case 'this_year':
      return { from: iso(y, 0, 1), to: iso(y, 11, 31) }
    default:
      return {}
  }
}

// ── Row caps (FR-6.15) ──────────────────────────────────────────────────────

/**
 * What the runner's table is sent; its footer pages over it on the client (FR-34.40). FR-34.44 (#1324), measured on a
 * regal-sized org (23 000 articles, a month of 4 500 dispatches of 3 lines; in-memory Mongo, 2026-12-16): a month of
 * warehouse operations per article is 3 000 rows, 1.1 MB, 1.8 s; per document and stock movements per line 13 500
 * rows, 7.7 to 8.4 MB, 2.3 to 3 s; inventory valuation and stock levels of every article 23 000 rows, 7.5 and 10 MB.
 * 5 000 (the PDF's cap, at most ~3 MB) holds a month per article, a week of lines and a category's stock without the
 * "narrow it" alert; a whole catalogue is still over it, and the alert says so.
 */
export const TABLE_ROW_CAP = 5000
export const XLSX_ROW_CAP = 50_000
export const PDF_ROW_CAP = 5_000

export function rowCapFor(output: ReportOutput): number {
  if (output === 'xlsx') return XLSX_ROW_CAP
  if (output === 'pdf') return PDF_ROW_CAP
  return TABLE_ROW_CAP
}

// ── Entry shape, validation and the access gate ─────────────────────────────

export interface ReportHandlerContext {
  orgId: string
  /** Validated + defaulted parameter values, keyed by `ParamDef.key`. */
  params: Record<string, any>
  /** Which surface asked — decides the row cap. */
  output: ReportOutput
  locale?: string
  /**
   * #1452: the org's zone, the calendar a period's days are on (`validateParams` resolved them in it), and so the zone
   * a handler bounds them in (`reports/report-zone.ts`). Absent (a test, the digest), the handler reads the org's.
   */
  timeZone?: string
  /**
   * What the caller reads beyond the report's own gate, for a handler that reads a source with partitions of its own:
   * the purchases side (`bills`: incoming documents, and the bill behind a delivery, FR-26.6) and the cost figures
   * (`costs`: `products.costs`, FR-27.11) that are no column of the report, which `withoutFieldGroups` cannot drop.
   * A handler run with no caller (absent) reads everything.
   */
  sees?: { bills: boolean; costs: boolean }
  /**
   * FR-34.20: who runs it, for a filter whose resolution depends on the caller's role: a `productFilter` by supplier
   * is refused without `bills.view`, as the Products list refuses it (`resolveReportProductIds`). Absent: a run with
   * no caller (a test, the digest), which reads everything.
   */
  caller?: AccessCaller | null
  /**
   * FR-34.8: what an export request says of a file the handler lays out itself: the grid's sort and the words of the
   * tree's "none" groups, in the reader's language. Absent on a run, and on an export that sends neither.
   */
  file?: ReportFileRequest
}

/** The parts of an export request a handler reads (`ReportHandlerContext.file`). Each is the request's, unchecked. */
export interface ReportFileRequest {
  sortBy?: { key: string; order?: 'asc' | 'desc' }[]
  treeLabels?: { noTag?: string; noClient?: string; noSupplier?: string }
  /** #1341: the results search the screen had; a handler that lays out its own file (`meta.ordered`) applies it. */
  search?: string
}

export interface ReportEntry extends ReportMeta {
  /** Exact-match against the caller's JWT permissions (the legacy model). */
  permission: string
  /** Optional role allow-list, applied ON TOP of `permission` (the legacy model). */
  roles?: string[]
  /**
   * FR-27 (#529): the capability of what the report shows, which decides in an org on `roles`: the role's own, not
   * its projection's permissions, which may say less than the role. The legacy model keeps `permission` and `roles`.
   */
  cap: CapabilityId
  /** Absent for `view: 'custom'` entries — those are their own page. */
  handler?: (ctx: ReportHandlerContext) => Promise<ReportResult>
  /**
   * FR-27.11.C.1: a report that is ONLY a field group's figures (`inventory-valuation` is cost figures through and
   * through) is not offered to a role without the group, rather than shown with every value column dropped.
   */
  fieldGroup?: 'costs'
  /** Row → absolute, cross-SPA href of the source document (FR-6.10). */
  drilldown?: (row: Record<string, any>) => string | undefined
  /**
   * Column key → the page a row's cell opens (owner, 2026-12-12): the document, its cash sale, its contact, its
   * article. The run route resolves them per row into `row._links` (`rowLinks`), and the runner links every visible
   * column that has one; an entry with only `drilldown` links its first visible column, as before. An export prints no
   * link and no id: only the columns it is asked for.
   */
  links?: Record<string, (row: Record<string, any>) => ReportCellLink | undefined>
}

/** The links of one row, column key → link; a column whose rule names no page for this row is absent. */
export function rowLinks(entry: Pick<ReportEntry, 'links'>, row: Record<string, any>): Record<string, ReportCellLink> {
  const out: Record<string, ReportCellLink> = {}
  for (const [key, rule] of Object.entries(entry.links || {})) {
    const link = rule(row)
    if (typeof link === 'string' && link) out[key] = link
    else if (Array.isArray(link)) {
      const list = link.filter(l => l && typeof l.href === 'string' && l.href && l.label)
      if (list.length) out[key] = list
    }
  }
  return out
}

// ── Parameter helpers ───────────────────────────────────────────────────────

export class ReportParamError extends Error {
  constructor(message: string, readonly param?: string) {
    super(message)
    this.name = 'ReportParamError'
  }
}

/**
 * A run a handler refuses for what it asks, not for the report (FR-34.6: a supplier dimension for a caller without
 * `bills.view`; #1459: a books period across an imported opening, 422). The run and export routes answer it as it is:
 * its status and its body.
 */
export class ReportRefusal extends Error {
  constructor(readonly refusal: { statusCode: 403 | 422; body: { code: string; message: string; [k: string]: unknown } }) {
    super(refusal.body.message)
    this.name = 'ReportRefusal'
  }
}

/**
 * Coerce + validate the caller's raw params against the entry's `ParamDef[]`.
 * Unknown keys are DROPPED rather than passed through — a handler only ever sees what its
 * own definition declares, so no report can be steered by an injected filter.
 *
 * `on.timeZone` is the org's zone, the calendar a period preset resolves on (#1452): the run and export routes pass it
 * (`orgTimeZone`). Absent, Bulgarian time, as `orgTimeZone` reads an org that names no zone; `on.now` is now.
 */
export function validateParams(
  entry: ReportEntry,
  raw: Record<string, any> | undefined,
  on: { timeZone?: string; now?: Date } = {},
): Record<string, any> {
  const input = raw && typeof raw === 'object' ? raw : {}
  const out: Record<string, any> = {}

  for (const def of entry.params) {
    // FR-34.22: a filter is an object of known keys only; FR-34.43: an old link's single `productId` / `categoryId` /
    // `contactId` is folded into it. A filter that is empty once cleaned is no filter.
    if (def.type === 'productFilter' || def.type === 'contactFilter') {
      const given = def.type === 'productFilter'
        ? cleanProductFilter(withLegacyProductKeys(input[def.key], input))
        : cleanContactFilter(withLegacyContactKeys(input[def.key], input))
      if (given) out[def.key] = given
      else if (def.required) throw new ReportParamError(`Missing required parameter: ${def.key}`, def.key)
      continue
    }
    const has = input[def.key] !== undefined && input[def.key] !== null && input[def.key] !== ''
    const value = has ? input[def.key] : def.default

    if (!has && def.required && def.default === undefined) {
      throw new ReportParamError(`Missing required parameter: ${def.key}`, def.key)
    }
    if (value === undefined || value === null || value === '') continue

    switch (def.type) {
      case 'period': {
        const period = (typeof value === 'object' ? value : {}) as PeriodValue
        // The server never trusts the client's date arithmetic — it re-resolves the preset.
        const { from, to } = resolvePeriod(period, on.timeZone, on.now)
        if (from && to && from > to) {
          throw new ReportParamError(`Period start is after its end: ${from} > ${to}`, def.key)
        }
        if (def.required && (!from || !to)) {
          throw new ReportParamError(`Parameter ${def.key} requires a from/to range`, def.key)
        }
        out[def.key] = { preset: period.preset, from, to }
        break
      }
      case 'date': {
        if (!isIsoDate(value)) throw new ReportParamError(`Parameter ${def.key} must be YYYY-MM-DD`, def.key)
        out[def.key] = value
        break
      }
      case 'bool': {
        out[def.key] = value === true || value === 'true' || value === 1 || value === '1'
        break
      }
      case 'select': {
        const allowed = (def.options || []).map(o => o.value)
        if (allowed.length && !allowed.includes(String(value))) {
          throw new ReportParamError(`Parameter ${def.key} must be one of: ${allowed.join(', ')}`, def.key)
        }
        out[def.key] = String(value)
        break
      }
      case 'multiselect': {
        // Accepts an array or the comma-joined query-string form.
        const raw = Array.isArray(value) ? value : String(value).split(',')
        const list = raw.map(v => String(v).trim()).filter(Boolean)
        const allowed = (def.options || []).map(o => o.value)
        if (allowed.length) {
          const bad = list.filter(v => !allowed.includes(v))
          if (bad.length) {
            throw new ReportParamError(
              `Parameter ${def.key} has invalid value(s): ${bad.join(', ')}. Allowed: ${allowed.join(', ')}`,
              def.key,
            )
          }
        }
        // An empty selection means "no filter", same as omitting the param.
        if (list.length) out[def.key] = list
        break
      }
      // contact / warehouse / product / category are id references; text is free-form.
      default:
        out[def.key] = String(value)
    }
  }

  return out
}

// ── The gate (FR-6.7) ───────────────────────────────────────────────────────

export interface ReportCaller {
  id?: string
  orgId?: string
  /** Legacy claims a test may still state; FR-27 P3-5: no session carries them. */
  permissions?: string[]
  role?: string
}

/** `true` when this caller may see AND run this report. One rule, three endpoints. */
export function canAccessReport(entry: ReportEntry, user: ReportCaller | null | undefined): boolean {
  if (!user) return false
  // FR-27.5, P3-5 (#529): what the report shows is the role's to read, or not; never the token's legacy role.
  const grant = callerGrant(user)
  // FR-34.31 (#1324): a report of a type needs its own capability too, by the rule the pages read (`opensReport`:
  // the app, the report, its data and, for a costs report, the costs). The SUPTO tables keep `supto.view`.
  if (reportCapOf(entry.id)) return opensReport(entry.id, grant) && grantCan(grant, entry.cap) && (entry.fieldGroup !== 'costs' || seesCosts(grant))
  if (!grantCan(grant, entry.cap)) return false
  if (entry.fieldGroup === 'costs' && !seesCosts(grant)) return false
  return true
}

/** The caller's grant: its role's, live, as the server decides by (a hand-built caller of a test: its claims compiled). */
function callerGrant(user: ReportCaller): Grant {
  return ((user as any).access as Grant | undefined) ?? NOTHING
}

/**
 * FR-6.2: taking data OUT is a separate right from looking at it. A read-only `member` can
 * open a report and read it on screen but cannot download the workbook.
 *
 * Layered ON TOP of `canAccessReport` — never instead of it, so `reports.export` alone never
 * reveals a report whose module permission the caller lacks. Admin passes by construction
 * (`tokenize()` expands an admin permission set to every PERMISSION).
 */
export function canExportReport(entry: ReportEntry, user: ReportCaller | null | undefined): boolean {
  if (!canAccessReport(entry, user)) return false
  // FR-27: the capability, on the caller's grant. On the legacy model it is exactly the old rule (the admin role, or
  // the `reports.export` permission); in an org on `roles` the role's, not its projection's.
  return grantCan(callerGrant(user!), 'reports.export')
}

/**
 * The catalog's projection for this caller: the options it may pick (`ParamOption.needs`), the rest left out. A
 * caller's run is still checked by the handler: the catalog only does not offer.
 */
export function offeredTo(meta: ReportMeta, user: ReportCaller | null | undefined): ReportMeta {
  if (!meta.params.some(p => p.options?.some(o => o.needs))) return meta
  const grant = user ? callerGrant(user) : NOTHING
  const has = (needs: ParamOption['needs']) => !needs || (needs === 'bills' && grantCan(grant, 'bills.view'))
  return {
    ...meta,
    params: meta.params.map(p => (p.options ? { ...p, options: p.options.filter(o => has(o.needs)) } : p)),
  }
}

/** The serialisable projection — `permission`/`roles`/`handler` never cross the wire. */
export function toReportMeta(entry: ReportEntry): ReportMeta {
  const { id, category, labelKey, descriptionKey, icon, outputs, params, view, route, defaultExport } = entry
  return { id, category, labelKey, descriptionKey, icon, outputs, params, view, route, ...(defaultExport ? { defaultExport } : {}) }
}

/**
 * FR-27.6: the report without the columns of a field group the caller does not see: the column, every row's cell and
 * the total are gone (never blanked), and `meta.withheld` names the keys. Unchanged when nothing is withheld.
 */
export function withoutFieldGroups(result: ReportResult, sees: (group: NonNullable<ReportColumn['fieldGroup']>) => boolean): ReportResult {
  const hidden = new Set(result.columns.filter(c => c.fieldGroup && !sees(c.fieldGroup)).map(c => c.key))
  if (!hidden.size) return result
  const drop = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).filter(([k]) => !hidden.has(k)))
  return {
    ...result,
    columns: result.columns.filter(c => !hidden.has(c.key)),
    rows: result.rows.map(drop),
    ...(result.totals ? { totals: drop(result.totals) as Record<string, number> } : {}),
    meta: { ...result.meta, withheld: [...hidden] } as any,
  }
}
