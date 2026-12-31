import { Elysia, t } from 'elysia'
import { can, grantOf, type AccessCaller } from 'services/biz/access/evaluate'
import { seesBills } from 'services/biz/access/partition'
import { seesCosts } from 'config/access'
import { AppAuthService } from '../auth/app-auth.service.js'
import { Org } from 'db/models'
import {
  listReportsFor,
  reportById,
  canAccessReport,
  canExportReport,
  validateParams,
  ReportParamError,
  ReportRefusal,
  rowCapFor,
  rowLinks,
  withoutFieldGroups,
  type ReportEntry,
  type ReportHandlerContext,
  type ReportResult,
} from 'services/biz/report-registry'
import { ReportFilterRefusal } from 'services/biz/report-filters'
import { sortReportRows } from 'config/report-sort'
import { reportRowSearchText } from 'config/report-row-search'
import { searchTextMatcher } from 'config/search-text'
import { generateReportExcel } from 'reporting/excel/report.excel'
import { generateReportPdf } from 'reporting/pdf/report.pdf'
import { getOrgLogoDataUri } from 'services/biz/org-logo.service'
import { orgTimeZone } from 'services/biz/org-day'
import { localDayOf } from 'services/biz/local-day'

/**
 * FR-06 (#14) — the Reports module's three endpoints. All of them read; none writes
 * (FR-6.13). Everything report-specific lives in the registry, so this controller does not
 * grow when a report is added.
 *
 * The gate (FR-6.7) is `canAccessReport`, applied identically by all three: the catalog is
 * a VIEW of it, not the security boundary — run and export re-check before doing any work.
 * A report the caller may not run answers 404, not 403: the catalog already told them it
 * does not exist for them, and 403 would confirm that a report by that id does.
 *
 * Side effect worth noting: routing the aging report through here finally puts a permission
 * check on that data. `GET /invoicing/reports/aging` is `isSignIn` only — any authenticated
 * user of any role can read every customer's outstanding balance. That endpoint stays
 * mounted and byte-compatible (FR-6.20), but the Reports app reaches it behind
 * `invoicing.read`.
 */

/** FR-27.6: the field groups a caller sees: `costs` is `products.costs`, as on every product route. */
const seesGroup = (user: any) => (group: 'costs') => (group === 'costs' ? seesCosts(grantOf(user)) : true)

/**
 * What a handler is told of its caller (`ReportHandlerContext.sees`): a report that reads a ledger answers as the
 * ledger's own route does, for the purchases side and for the cost figures that are no column of it.
 */
const sightOf = (user: any) => ({ bills: seesBills(user), costs: seesCosts(grantOf(user)) })

/** Column headers arrive translated from the UI — see reporting/excel/report.excel.ts. */
const MAX_LABEL_LEN = 120

interface ResolvedReport {
  entry: ReportEntry
  params: Record<string, any>
  /** #1452: the org's zone: its calendar is the one a period preset resolved on, and the handler bounds the days in it. */
  timeZone: string
}

async function resolve(orgId: string, id: string, rawParams: any, user: any): Promise<ResolvedReport | { error: { status: 404 | 422; message: string } }> {
  const entry = reportById(id)
  if (!entry || !canAccessReport(entry, user)) {
    return { error: { status: 404, message: `Unknown report: ${id}` } }
  }
  if (!entry.handler) {
    return { error: { status: 422, message: `Report ${id} has its own page and no generic handler` } }
  }
  // #1452: "today", "this month", "this year" are the org's, never the server's (UTC) days.
  const timeZone = await orgTimeZone(orgId)
  try {
    return { entry, params: validateParams(entry, rawParams, { timeZone }), timeZone }
  } catch (e) {
    if (e instanceof ReportParamError) return { error: { status: 422, message: e.message } }
    throw e
  }
}

/**
 * Merge the caller's column selection (the `useExportColumns` picker contract: an ordered
 * list of keys) with the handler's own column definitions, which carry the cell types.
 * Unknown keys are dropped rather than rejected — a stale saved selection should degrade,
 * not 400 — but an empty intersection falls back to the full set.
 */
function pickColumns(
  result: ReportResult,
  keys: string[] | undefined,
  labels: Record<string, string> | undefined,
) {
  const defs = new Map(result.columns.map(c => [c.key, c]))
  const picked = keys?.length
    ? keys.map(k => defs.get(k)).filter((c): c is NonNullable<typeof c> => !!c)
    : result.columns
  // A column the file always prints (the tree's Level, FR-34.8) goes before the picked ones, unless picked itself.
  const ordered = keys?.length && picked.length
    ? [...result.columns.filter(c => c.always && !picked.includes(c)), ...picked]
    : picked
  const cols = ordered.length ? ordered : result.columns
  return cols.map(c => ({
    key: c.key,
    header: (labels?.[c.key] || c.heading || c.labelKey).slice(0, MAX_LABEL_LEN),
    type: c.type,
    // A document number prints on one line in the PDF, as on screen.
    ...(c.nowrap ? { nowrap: true } : {}),
  }))
}

/**
 * The rows with each `status` column's values in the words the UI sent (`valueLabels`): the
 * registry names a status by its value, and only the UI holds the message catalogue. A value the
 * UI sent no word for prints as it is.
 */
export function withValueLabels(
  rows: Record<string, any>[],
  columns: { key: string; type?: string }[],
  valueLabels: unknown,
): Record<string, any>[] {
  if (!valueLabels || typeof valueLabels !== 'object') return rows
  const maps = columns
    .filter((c) => c.type === 'status')
    .map((c) => [c.key, (valueLabels as Record<string, unknown>)[c.key]] as const)
    .filter((e): e is readonly [string, Record<string, unknown>] => !!e[1] && typeof e[1] === 'object')
  if (!maps.length) return rows
  return rows.map((row) => {
    const out = { ...row }
    for (const [key, words] of maps) {
      const word = typeof row[key] === 'string' ? words[row[key]] : undefined
      if (typeof word === 'string') out[key] = word.slice(0, MAX_LABEL_LEN)
    }
    return out
  })
}

/** A request's results search, if it holds one: trimmed, at most 200 characters. */
function searchOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined
}

/**
 * #1341: the run narrowed by the results search the screen had (FR-34.41), read by the screen's rule
 * (`config/report-row-search`) over the columns the file prints: the rows it keeps, and the totals summed over them as
 * the runner sums what it shows. A tree its handler lays out (`meta.ordered`) was searched by the handler.
 */
export function searchedResult(
  entry: Pick<ReportEntry, 'links'>,
  result: ReportResult,
  b: { search?: unknown; columns?: string[]; labels?: Record<string, string>; valueLabels?: unknown },
): ReportResult {
  const matches = searchTextMatcher(searchOf(b.search))
  if (!matches || result.meta?.ordered) return result
  const columns = pickColumns(result, b.columns, b.labels)
  const words = b.valueLabels && typeof b.valueLabels === 'object' ? b.valueLabels as Record<string, Record<string, unknown>> : {}
  const word = (key: string, value: unknown) => {
    const w = words[key]?.[String(value)]
    return typeof w === 'string' ? w : undefined
  }
  const hasLinks = !!entry.links && Object.keys(entry.links).length > 0
  const rows = result.rows.filter(row =>
    matches(reportRowSearchText(hasLinks ? { ...row, _links: rowLinks(entry, row) } : row, columns, { word })))
  if (rows.length === result.rows.length) return result
  let totals = result.totals
  if (totals) {
    const sums: Record<string, number> = {}
    for (const key of Object.keys(totals)) sums[key] = +rows.reduce((sum, r) => sum + (Number(r[key]) || 0), 0).toFixed(4)
    totals = sums
  }
  return { ...result, rows, totals }
}

/**
 * What a report's file prints, Excel and PDF alike: the columns the grid shows, in its order, and the rows in its sort
 * (owner, 2026-12-12), each status in the UI's word. The rows are sorted with the grid's comparator
 * (`config/report-sort`), a status by the word the UI sent for it; an id or a link is in no column, so none prints.
 */
export function exportTable(
  result: ReportResult,
  b: { columns?: string[]; labels?: Record<string, string>; valueLabels?: unknown; sortBy?: { key: string; order?: 'asc' | 'desc' }[]; locale?: string },
) {
  const columns = pickColumns(result, b.columns, b.labels)
  const words = b.valueLabels && typeof b.valueLabels === 'object' ? b.valueLabels as Record<string, Record<string, unknown>> : {}
  // A tree is laid out by its handler, its siblings already in the grid's sort (FR-34.8): sorted again, it falls apart.
  const sorted = result.meta?.ordered ? [...result.rows] : sortReportRows(result.rows, b.sortBy, result.columns, {
    word: (key, value) => {
      const word = words[key]?.[String(value)]
      return typeof word === 'string' ? word : undefined
    },
    locale: b.locale,
  })
  return {
    // The renderers have no 'status' type: by now its values are the UI's words, printed as text.
    // Handed 'status', the sheet wrote them as numbers, which left every status cell empty.
    columns: columns.map(c => ({ ...c, type: c.type === 'status' ? 'text' as const : c.type })),
    rows: withValueLabels(sorted, columns, b.valueLabels),
  }
}

/**
 * How the PDF's closing box is filled.
 *
 * A handler that produced a per-currency reconciliation (`meta.summary` — sales history)
 * gets THAT as the box, because "expected cash / card / other" is the number the operator
 * actually came for. Everything else falls through to the renderer's default, which derives
 * the box from the report's own column totals.
 *
 * Mixed currencies suppress the box entirely: summing across them would be meaningless.
 */
function totalsBoxFor(result: ReportResult, b: any) {
  const meta: any = result.meta || {}

  if (meta.mixedCurrency) {
    return { mixedCurrencyNote: b.labels_meta?.mixedCurrency }
  }

  const summary = Array.isArray(meta.summary) ? meta.summary[0] : undefined
  const labels = b.summaryLabels
  if (summary && labels) {
    const cur = summary.currency ? ` ${summary.currency}` : ''
    const money = (n: number) => `${Number(n || 0).toFixed(2)}${cur}`
    return {
      currency: summary.currency,
      summaryLines: [
        { label: labels.operations, value: String(summary.count) },
        { label: labels.expectedCash, value: money(summary.cash), separator: true },
        { label: labels.cardPayments, value: money(summary.card) },
        ...(summary.other ? [{ label: labels.otherPayments, value: money(summary.other) }] : []),
        ...(summary.unpaid && labels.unpaid ? [{ label: labels.unpaid, value: money(summary.unpaid) }] : []),
        { label: labels.systemSales, value: money(summary.total), grand: true },
      ],
    }
  }

  // Single-currency reports name their currency so the derived box can print it — as a list
  // (`currencies`), or as the one `currency` the document registers and the order sheet set.
  const currencies: string[] = Array.isArray(meta.currencies)
    ? meta.currencies
    : meta.currency ? [meta.currency] : []
  return {
    currency: currencies.length === 1 ? currencies[0] : undefined,
    // The column the box closes on, when the report names one (`ReportPdfOptions.grandKey`).
    grandKey: typeof meta.grandTotalKey === 'string' ? meta.grandTotalKey : undefined,
  }
}

/**
 * The handler's answer, or what it refused: a parameter it judged itself (`ReportParamError`, 422, e.g. FR-34.4's
 * ordered `groupBy`) or a run it may not answer for this caller (`ReportRefusal`, its own status and body, FR-34.6).
 * FR-34.20: a filter the caller's role may not use (a supplier filter without `bills.view`) is refused with the
 * Products list's own answer (`ReportFilterRefusal`, 403 `capability_required`), never a 500.
 */
async function runHandler(
  entry: ReportEntry,
  ctx: Parameters<NonNullable<ReportEntry['handler']>>[0],
): Promise<{ result: ReportResult } | { refused: { status: 403 | 422; body: Record<string, unknown> } }> {
  try {
    return { result: await entry.handler!(ctx) }
  } catch (e) {
    if (e instanceof ReportParamError) return { refused: { status: 422, body: { message: e.message } } }
    if (e instanceof ReportRefusal) return { refused: { status: e.refusal.statusCode, body: e.refusal.body } }
    if (e instanceof ReportFilterRefusal) return { refused: { status: e.statusCode as 403, body: e.body } }
    throw e
  }
}

function filenameFor(id: string, format: string, timeZone: string): string {
  // The org's today (#1452), as the period: `toISOString` named the day before from 00:00 Sofia time to 00:00 UTC.
  const stamp = localDayOf(new Date(), timeZone)
  return `${id}-${stamp}.${format}`
}

/**
 * FR-26.6: the Reports app needs `reports.read`, as its tile does, on top of each report's own
 * permission (`canAccessReport`). Without it a role that never sees the tile (a Seller) still read
 * every report of the modules it holds: bills through `purchase-documents`, orders through
 * `order-sheet`. Admins pass, as on every route.
 */
function reportsRefusal(user: AccessCaller): string | null {
  if (can(user, 'reports.view')) return null
  return 'The reports.read permission is required'
}

// Named `reportsController` (plural): `reportController` is already taken in unified.ts by
// accounting's financial-statement controller.
export const reportsController = new Elysia({ prefix: '/org/:orgId/reports' })
  .use(AppAuthService)

  /**
   * The catalog. Returns only what this caller may see — the card hub renders it verbatim
   * and never filters client-side, so a report is not merely hidden, it is absent.
   */
  .get('/catalog', ({ user, status }) => {
    // The explicit check is load-bearing, NOT belt-and-braces: the `isSignIn` macro does
    // not actually reject anonymous callers on these controllers (verified against the
    // running server — every endpoint that answers 401 does so from a check like this one).
    // Without it an anonymous caller gets 200 + an empty list, which reads like "you have
    // no reports" rather than "you are not signed in".
    if (!user) return status(401, { message: 'Unauthorized' })
    const refused = reportsRefusal(user)
    if (refused) return status(403, { message: refused, code: 'permission_required', permissions: ['reports.read'] })
    return { reports: listReportsFor(user) }
  }, { isSignIn: true })

  /** Run a registry-driven report and return its table. */
  .post('/:id/run', async ({ params: { orgId, id }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const refused = reportsRefusal(user)
    if (refused) return status(403, { message: refused, code: 'permission_required', permissions: ['reports.read'] })
    const resolved = await resolve(orgId, id, (body as any)?.params, user)
    if ('error' in resolved) return status(resolved.error.status, { message: resolved.error.message })

    const ran = await runHandler(resolved.entry, {
      orgId,
      params: resolved.params,
      timeZone: resolved.timeZone,
      output: 'table',
      locale: (body as any)?.locale,
      sees: sightOf(user),
      caller: user,
    })
    if ('refused' in ran) return status(ran.refused.status, ran.refused.body)
    const result = withoutFieldGroups(ran.result, seesGroup(user))

    // FR-6.10: the drill-down is the registry's rule, resolved here per row, so the runner keeps
    // no second copy of it — that copy opened every document as an invoice, a cash sale and a
    // bill included. Null when the rule names no page for a row. The entry's `links` the same way,
    // a page per column (owner, 2026-12-12).
    const { drilldown, links } = resolved.entry
    return {
      id,
      columns: result.columns,
      rows: drilldown || links
        ? result.rows.map((row) => ({
            ...row,
            ...(drilldown ? { _href: drilldown(row) ?? null } : {}),
            ...(links ? { _links: rowLinks(resolved.entry, row) } : {}),
          }))
        : result.rows,
      totals: result.totals,
      meta: {
        ...result.meta,
        cap: result.meta?.cap ?? rowCapFor('table'),
        // The export re-runs the report under a bigger cap, so a truncated table does NOT
        // mean a truncated file. The dialog says so, and needs the numbers to say it with.
        exportCaps: { xlsx: rowCapFor('xlsx'), pdf: rowCapFor('pdf') },
      },
    }
  }, {
    isSignIn: true,
    body: t.Object({
      params: t.Optional(t.Record(t.String(), t.Any())),
      locale: t.Optional(t.String()),
    }),
  })

  /** Render a registry-driven report to XLSX or PDF via the shared reporting stack. */
  .post('/:id/export', async ({ params: { orgId, id }, body, user, status, set }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const refused = reportsRefusal(user)
    if (refused) return status(403, { message: refused, code: 'permission_required', permissions: ['reports.read'] })
    const b = body as any
    const resolved = await resolve(orgId, id, b?.params, user)
    if ('error' in resolved) return status(resolved.error.status, { message: resolved.error.message })

    // FR-6.2: seeing a report and carrying it out of the building are different rights.
    // 403 rather than 404 here — unlike the access gate, this caller already knows the
    // report exists (they can run it), so hiding it would only be confusing.
    if (!canExportReport(resolved.entry, user)) {
      return status(403, { message: 'The reports.export permission is required to download reports' })
    }

    const format = b.format as 'xlsx' | 'pdf'
    if (!resolved.entry.outputs.includes(format)) {
      return status(422, { message: `Report ${id} does not offer ${format}` })
    }

    const ran = await runHandler(resolved.entry, {
      orgId,
      params: resolved.params,
      timeZone: resolved.timeZone,
      output: format,
      locale: b.locale,
      sees: sightOf(user),
      caller: user,
      file: { sortBy: b.sortBy, treeLabels: b.treeLabels, search: searchOf(b.search) },
    })
    if ('refused' in ran) return status(ran.refused.status, ran.refused.body)
    const result = searchedResult(resolved.entry, withoutFieldGroups(ran.result, seesGroup(user)), b)

    const org = await Org.findById(orgId).lean()
    const orgName = (org as any)?.name || 'Organization'
    const { columns: printed, rows } = exportTable(result, b)
    const title = b.title || id
    // A `period` param, when the report has one, is what the header block prints.
    const period = Object.values(resolved.params).find(
      (v: any) => v && typeof v === 'object' && ('from' in v || 'to' in v),
    ) as { from?: string; to?: string } | undefined

    const filename = filenameFor(id, format, resolved.timeZone)

    if (format === 'xlsx') {
      const buffer = await generateReportExcel({
        title,
        orgName,
        columns: printed,
        rows,
        totals: result.totals,
        totalsLabel: b.totalsLabel,
        period,
      })
      set.headers['content-type'] = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      set.headers['content-disposition'] = `attachment; filename="${filename}"`
      return new Response(buffer)
    }

    const buffer = await generateReportPdf({
      title,
      orgName,
      columns: printed,
      rows,
      totals: result.totals,
      totalsLabel: b.totalsLabel,
      period,
      generated: localDayOf(new Date(), resolved.timeZone),
      locale: b.locale,
      logo: (await getOrgLogoDataUri(orgId)) ?? (org as any)?.logo,
      // The renderer carries no i18n table of its own — the UI resolves these, exactly as it
      // already does for the column headers.
      labels: b.labels_meta,
      // Whatever the user filtered by, printed in the header block so a shared PDF is
      // self-describing ("Operation: Sales", "Warehouse: СКЛАД-1").
      extraMeta: Array.isArray(b.meta) ? b.meta.slice(0, 8) : undefined,
      ...totalsBoxFor(result, b),
    })
    if (!buffer) return status(500, { message: 'PDF generation failed' })

    set.headers['content-type'] = 'application/pdf'
    set.headers['content-disposition'] = `attachment; filename="${filename}"`
    return new Response(buffer)
  }, {
    isSignIn: true,
    body: t.Object({
      format: t.Union([t.Literal('xlsx'), t.Literal('pdf')]),
      params: t.Optional(t.Record(t.String(), t.Any())),
      /** Ordered column keys from the picker; unknown keys are ignored. */
      columns: t.Optional(t.Array(t.String())),
      /** The grid's sort, which the file's rows follow (`config/report-sort`); a key no column has is ignored. */
      sortBy: t.Optional(t.Array(t.Object({
        key: t.String({ maxLength: 120 }),
        order: t.Optional(t.Union([t.Literal('asc'), t.Literal('desc')])),
      }), { maxItems: 8 })),
      /** Column key → localized header, resolved by the UI from the registry's labelKeys. */
      labels: t.Optional(t.Record(t.String(), t.String())),
      /** #1341: the results search on screen; the file prints the rows it leaves (`searchedResult`). */
      search: t.Optional(t.String({ maxLength: 500 })),
      /** FR-34.8: the words of the profitability tree's "none" groups, in the reader's language. */
      treeLabels: t.Optional(t.Object({
        noTag: t.Optional(t.String({ maxLength: 120 })),
        noClient: t.Optional(t.String({ maxLength: 120 })),
        noSupplier: t.Optional(t.String({ maxLength: 120 })),
      })),
      // Per `status` column: value → the word the UI prints for it.
      valueLabels: t.Optional(t.Record(t.String(), t.Record(t.String(), t.String()))),
      title: t.Optional(t.String()),
      totalsLabel: t.Optional(t.String()),
      /** Localized meta-block labels (Period / Generated / Rows / empty-state). */
      labels_meta: t.Optional(t.Object({
        period: t.Optional(t.String()),
        generated: t.Optional(t.String()),
        rows: t.Optional(t.String()),
        noRows: t.Optional(t.String()),
        mixedCurrency: t.Optional(t.String()),
      })),
      /** Localized labels for the reconciliation box, when the report produces a summary. */
      summaryLabels: t.Optional(t.Object({
        operations: t.String(),
        systemSales: t.String(),
        expectedCash: t.String(),
        cardPayments: t.String(),
        otherPayments: t.String(),
        unpaid: t.Optional(t.String()),
      })),
      /** Extra localized header lines describing the filters that produced this run. */
      meta: t.Optional(t.Array(t.Object({
        label: t.String(),
        value: t.Union([t.String(), t.Number()]),
      }))),
      locale: t.Optional(t.String()),
    }),
  })
