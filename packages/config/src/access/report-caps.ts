import type { CapabilityId } from './catalogue'
import { can, type Grant } from './grant'
import { REPORT_IDS } from './report-ids'

/**
 * FR-34.30 to .32 (#1324) — access per report type and per report.
 *
 * Each report type is a feature of the catalogue's `reports` group (`reports-sales`, …), and each of its actions is
 * the id of one report of that type: `reports-receivables.aging`. A report is listed, opened, run and exported only when
 * the role holds its own capability AND the capability of the data it shows (`REPORT_NEEDS`, the registry's
 * `entry.cap`) AND, for a report that is nothing but costs, the costs (`products.costs`): `opensReport`, which the
 * server's gate (`services/biz/report-registry.types#canAccessReport`) and the pages (`pages.ts`) both read.
 *
 * `reports.view` (the Reports app) is implied by every one of them (`levels.ts#IMPLIES`): a role given one report opens
 * the app, a role given none does not see it. The fiscal tables keep their own `supto` feature.
 *
 * ⚠ A report added to the registry needs its id here, under its category, and its line in `REPORT_NEEDS`:
 * `unit/access-report-types.test.ts` holds this list and the registry equal both ways. Every built-in role that holds
 * `reports.view` gets it with `REPORT_CAPS` (`template-caps.ts`), and a stored role through a NEW migration that gives it
 * to every role holding `reports.view`, as `0031-report-capabilities` did for the first ones (FR-34.36).
 *
 * Import-pure: the SPA bundles it.
 */
export { REPORT_IDS }

export type ReportType = keyof typeof REPORT_IDS
/** The registry's categories that are report types here, in the editor's order. `fiscal` is the `supto` feature's. */
export const REPORT_TYPES = Object.keys(REPORT_IDS) as ReportType[]

/** The catalogue feature of a report type: `reports-receivables`. */
export const reportFeatureOf = (type: ReportType) => `reports-${type}` as const

/** Whether a catalogue feature is a report type (its actions are report ids, each a read). */
export function isReportTypeFeature(featureId: string): boolean {
  return featureId.startsWith('reports-') && (REPORT_TYPES as string[]).includes(featureId.slice('reports-'.length))
}

/** Every per-report capability, type by type in the editor's order. */
export const REPORT_CAPS: readonly CapabilityId[] = REPORT_TYPES.flatMap(type =>
  (REPORT_IDS[type] as readonly string[]).map(id => `${reportFeatureOf(type)}.${id}` as CapabilityId))

const CAP_OF_REPORT: ReadonlyMap<string, CapabilityId> = new Map(REPORT_TYPES.flatMap(type =>
  (REPORT_IDS[type] as readonly string[]).map(id => [id, `${reportFeatureOf(type)}.${id}` as CapabilityId] as const)))

/** A report's own capability, or undefined for a report of no type here (the SUPTO tables). */
export function reportCapOf(reportId: string): CapabilityId | undefined {
  return CAP_OF_REPORT.get(reportId)
}

/** The report a per-report capability opens (`reports-receivables.aging` → `aging`). */
export function reportOfCap(cap: string): string | undefined {
  const dot = cap.indexOf('.')
  return dot > 0 && isReportTypeFeature(cap.slice(0, dot)) ? cap.slice(dot + 1) : undefined
}

/**
 * What else a report needs besides its own capability: the capability of the data it shows (the registry's
 * `entry.cap`, which the unit test holds equal), and `costs` for a report that is nothing but cost figures (the
 * registry's `fieldGroup: 'costs'`). The role editor names these in a hint on a report the role cannot use without them.
 */
export const REPORT_NEEDS: Readonly<Record<string, { readonly cap: CapabilityId; readonly costs?: true }>> = {
  export: { cap: 'sales-docs.export' },
  'sales-documents': { cap: 'sales-docs.view' },
  'sales-history': { cap: 'sales-docs.view' },
  'cash-register': { cap: 'cash-sales.view' },
  'purchase-documents': { cap: 'bills.view' },
  'order-sheet': { cap: 'orders.view' },
  aging: { cap: 'sales-docs.view' },
  'contact-ledger': { cap: 'contacts.view' },
  'inventory-valuation': { cap: 'valuation.view', costs: true },
  'warehouse-operations': { cap: 'movements.view' },
  'product-ledger': { cap: 'products.view' },
  'stock-levels': { cap: 'stock-levels.view' },
  'stock-movements': { cap: 'movements.view' },
  // Warehouse operations' data, and cost figures through and through (FR-34.3): the registry entry's cap and fieldGroup.
  profitability: { cap: 'movements.view', costs: true },
  'accounting-trial-balance': { cap: 'ledgers.view' },
  'accounting-analytic-balance': { cap: 'ledgers.view' },
  'accounting-main-book': { cap: 'ledgers.view' },
  'accounting-chronology': { cap: 'journal.view' },
  'accounting-documents': { cap: 'journal.view' },
}

/** What a report needs besides its own capability, as capabilities: its data's, and the costs for a costs report. */
export function reportNeeds(reportId: string): CapabilityId[] {
  const needs = REPORT_NEEDS[reportId]
  if (!needs) return []
  return needs.costs ? [needs.cap, 'products.costs'] : [needs.cap]
}

/**
 * FR-34.31: whether the grant opens a report of a type: the Reports app, the report's own capability, and what the
 * report needs (`reportNeeds`). The pages and the server's gate read this one rule.
 */
export function opensReport(reportId: string, grant: Grant | null | undefined): boolean {
  const own = reportCapOf(reportId)
  if (!grant || !own) return false
  return can(grant, 'reports.view') && can(grant, own) && reportNeeds(reportId).every(c => can(grant, c))
}
