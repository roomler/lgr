import type { Migration, MigrationContext } from '../types.js'

type Db = MigrationContext['db']

/**
 * Every role that opened the Reports app keeps every report it ran (FR-34.34, #1324).
 *
 * From this release a report is the role's to run only when the role holds the report's own capability
 * (`reports-receivables.aging`, FR-34.30, `config/access/report-caps.ts`) on top of the app (`reports.view`) and the
 * capability of what the report shows. Until now `reports.view` alone opened every report the role could read. So every
 * stored role of this node's orgs (`orgFilter`) that holds `reports.view` gets every per-report capability, and its
 * version moves on, so its people's tabs ask `/auth/me` again and their menus list the reports. Nobody's access changes:
 * each report still needs what it needed (the app, its data, the costs for a costs report).
 *
 * Left alone: an Administrator (`all`: every capability, and every one a later release adds), and a role without
 * `reports.view`, which ran no report. An unedited built-in role follows its template, which holds the same
 * capabilities (`template-caps.ts`); its stored list gets them too, so it reads the same once an org edits it.
 *
 * The list is written here, as it is at this release, so a later report does not change what this did. A report added
 * later gets its capability to every role holding `reports.view` through a migration of its own (FR-34.36).
 *
 * One update, conditional in itself (a role holding `reports.view` and missing one of them), with `$addToSet`:
 * idempotent and convergent. A second run matches nothing; a role the release before saves meanwhile (its editor drops
 * the capabilities it does not know) gets them again from a later run. Not a contract step: the release before reads
 * a capability it does not know as no grant (`roles.ts#grantOfRole`, FR-27.8), and `reports.view` stays.
 */

export const GIVEN_REPORT_CAPS: readonly string[] = [
  'reports-sales.export', 'reports-sales.sales-documents', 'reports-sales.sales-history', 'reports-sales.cash-register',
  'reports-purchase.purchase-documents', 'reports-purchase.order-sheet',
  'reports-receivables.aging', 'reports-receivables.contact-ledger',
  'reports-inventory.inventory-valuation', 'reports-inventory.warehouse-operations', 'reports-inventory.product-ledger',
  'reports-inventory.stock-levels', 'reports-inventory.stock-movements', 'reports-inventory.profitability',
  'reports-accounting.accounting-trial-balance', 'reports-accounting.accounting-analytic-balance',
  'reports-accounting.accounting-main-book', 'reports-accounting.accounting-chronology', 'reports-accounting.accounting-documents',
]

const missing = (orgFilter: Record<string, unknown>) => ({
  ...orgFilter,
  all: { $ne: true },
  caps: 'reports.view',
  $nor: [{ caps: { $all: GIVEN_REPORT_CAPS } }],
})

interface OrgPlan {
  orgId: unknown
  roles: string[]
}

async function plan(db: Db, orgFilter: Record<string, unknown>): Promise<OrgPlan[]> {
  const rows: any[] = await db.collection('roles').find(missing(orgFilter), { projection: { orgId: 1, name: 1 } }).toArray()
  const orgs = new Map<string, OrgPlan>()
  for (const r of rows) {
    const key = String(r.orgId)
    if (!orgs.has(key)) orgs.set(key, { orgId: r.orgId, roles: [] })
    orgs.get(key)!.roles.push(String(r.name ?? r._id))
  }
  return [...orgs.values()].sort((a, b) => String(a.orgId).localeCompare(String(b.orgId)))
}

async function slugs(db: Db, orgs: OrgPlan[]): Promise<(orgId: unknown) => string> {
  const rows: any[] = await db.collection('orgs').find({ _id: { $in: orgs.map(o => o.orgId) } }, { projection: { slug: 1 } }).toArray()
  const bySlug = new Map(rows.map(o => [String(o._id), String(o.slug)]))
  return (orgId: unknown) => bySlug.get(String(orgId)) ?? String(orgId)
}

const planLine = (slug: string, o: OrgPlan) =>
  `${slug}: ${o.roles.length} role(s) holding reports.view get every report's capability: ${o.roles.sort().join(', ')}`

export const reportCapabilities: Migration = {
  id: '0031-report-capabilities',
  description: "Every role holding reports.view gets every report's own capability (FR-34.34), so nobody's reports change",
  async preview({ db, orgFilter }: MigrationContext) {
    const orgs = await plan(db, orgFilter)
    if (!orgs.length) return ['nothing to change']
    const slug = await slugs(db, orgs)
    return orgs.map(o => planLine(slug(o.orgId), o))
  },
  async up({ db, log, orgFilter }) {
    const orgs = await plan(db, orgFilter)
    const slug = await slugs(db, orgs)
    for (const o of orgs) log(planLine(slug(o.orgId), o))
    if (!orgs.length) return
    const res = await db.collection('roles').updateMany(missing(orgFilter), {
      $addToSet: { caps: { $each: [...GIVEN_REPORT_CAPS] } },
      $inc: { version: 1 },
      $currentDate: { updatedAt: true },
    })
    log(`roles given every report's capability: ${res.modifiedCount} of ${res.matchedCount}`)
  },
}
