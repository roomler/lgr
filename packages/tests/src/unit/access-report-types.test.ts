import { describe, it, expect } from 'bun:test'
import {
  CATALOGUE, EDITOR_FEATURES, REPORT_CAPS, REPORT_IDS, REPORT_NEEDS, REPORT_TYPES, ROLE_TEMPLATES, TEMPLATE_CAPS, beyondLevel, can,
  canOpen, grantOfRole, isCapability, levelOf, levelsOf, offersLevel, reportCapOf, reportFeatureOf, reportNeeds, reportOfCap,
  summarize, templateDefaults, templateGrant, unknownCaps, withImplied, type CapabilityId, type Grant,
} from 'config/access'
import { REPORT_REGISTRY, listReportsFor } from 'services/biz/report-registry'
import { PAGE_REGISTRY, canOpenPage } from 'ui-shared/nav/page-registry'

/**
 * FR-34.30 to .37 (#1324) — access per report type and per report: the catalogue's report features and the registry
 * agree both ways, a report opens by one rule on the server and in the menus, the Reports app comes with a report, the
 * editor's levels for a report type, and what an older server does with a capability it does not know.
 *
 * NOTE: no `.rejects` / `.resolves` (Known Issues).
 */

const caps = (...c: string[]): Grant => ({ caps: new Set(c as CapabilityId[]) })
const feature = (id: string) => CATALOGUE.find(f => f.id === id)!
const typed = REPORT_REGISTRY.filter(e => e.category !== 'fiscal')

/**
 * TODO(#1324): `profitability` is slice A's report (FR-34.1), built on its own branch. The catalogue lists it ahead of
 * the registry; once slice A lands the registry has it, and this list goes (the test then holds every id both ways).
 */
const PENDING_IN_REGISTRY = ['profitability']

describe('FR-34.30: one capability per report, the catalogue and the registry equal both ways', () => {
  it('every report of the registry but the fiscal tables has its capability, under its category', () => {
    const missing = typed.filter(e => reportCapOf(e.id) !== `reports-${e.category}.${e.id}`).map(e => `${e.category}/${e.id}`)
    expect(missing).toEqual([])
    expect(typed.length).toBeGreaterThan(15)
  })

  it('every report capability names a report of the registry', () => {
    const ids = new Set(REPORT_REGISTRY.map(e => e.id))
    const orphans = REPORT_TYPES.flatMap(type => (REPORT_IDS[type] as readonly string[]).filter(id => !ids.has(id)))
    expect(orphans).toEqual(PENDING_IN_REGISTRY)
  })

  it('one feature per type, in the reports group, whose actions are its reports; the fiscal tables keep supto', () => {
    for (const type of REPORT_TYPES) {
      const f = feature(reportFeatureOf(type))
      expect({ type, group: f.group, actions: [...f.actions] }).toEqual({ type, group: 'reports', actions: [...REPORT_IDS[type]] })
    }
    expect(REPORT_TYPES).toEqual(['sales', 'purchase', 'receivables', 'inventory', 'accounting'])
    expect(REPORT_REGISTRY.filter(e => e.category === 'fiscal').every(e => e.cap === 'supto.view' && !reportCapOf(e.id))).toBe(true)
    expect(REPORT_CAPS.every(isCapability)).toBe(true)
    expect(reportOfCap('reports-receivables.aging')).toBe('aging')
    expect(reportOfCap('reports.view')).toBeUndefined()
  })

  it("what a report needs is the registry's own: its data, and the costs for a costs report", () => {
    for (const e of typed) {
      expect({ id: e.id, cap: REPORT_NEEDS[e.id]?.cap, costs: !!REPORT_NEEDS[e.id]?.costs })
        .toEqual({ id: e.id, cap: e.cap, costs: e.fieldGroup === 'costs' })
    }
    expect(Object.keys(REPORT_NEEDS).sort()).toEqual([...typed.map(e => e.id), ...PENDING_IN_REGISTRY].sort())
  })
})

describe('FR-34.31: one rule opens a report, on the server and in the menus', () => {
  it('its own capability, its data, the app and, for a costs report, the costs', () => {
    const app = (...c: string[]) => withImplied(c as CapabilityId[])
    const listed = (c: string[]) => listReportsFor({ id: 'u', access: { caps: new Set(app(...c)) } } as any).map(r => r.id)
    expect(listed(['reports-receivables.aging', 'sales-docs.view'])).toEqual(['aging'])
    expect(listed(['reports-receivables.aging'])).toEqual([])
    expect(listed(['sales-docs.view', 'reports.view'])).toEqual([])
    expect(listed(['reports-inventory.inventory-valuation', 'valuation.view'])).toEqual([])
    expect(listed(['reports-inventory.inventory-valuation', 'valuation.view', 'products.costs'])).toEqual(['inventory-valuation'])
  })

  it('each report page opens exactly where the catalog lists the report, for every built-in role and a few made ones', () => {
    const grants: Grant[] = [
      ...ROLE_TEMPLATES.map(t => templateGrant(t.key)),
      ...ROLE_TEMPLATES.map(t => templateDefaults(t.key)),
      caps(...withImplied(['reports-receivables.aging', 'sales-docs.view'])),
      caps(...withImplied(['reports-sales.export', 'reports-sales.sales-documents', 'sales-docs.view'])),
      caps(...withImplied(['reports-inventory.stock-levels', 'stock-levels.view', 'reports-accounting.accounting-main-book'])),
      { all: true },
    ]
    for (const grant of grants) {
      const catalog = listReportsFor({ id: 'u', access: grant } as any).map(r => r.id)
      const pages = typed.filter(e => canOpen(`/reports/${e.id}`, grant)).map(e => e.id)
      expect(pages).toEqual(catalog.filter(id => reportCapOf(id)))
    }
  })

  it('FR-34.37: a role with only the Aging report and the sales documents: its Reports menu is the Aging report', () => {
    const grant = caps(...withImplied(['reports-receivables.aging', 'sales-docs.view']))
    const menu = PAGE_REGISTRY.filter(p => p.appId === 'reports' && canOpenPage(p, { grant })).map(p => p.id)
    expect(menu).toEqual(['/reports/aging'])
  })
})

describe('FR-34.32: the Reports app comes with a report, and only with one', () => {
  it('every report capability implies reports.view, as supto.view does', () => {
    for (const c of REPORT_CAPS) expect({ c, app: withImplied([c]).includes('reports.view') }).toEqual({ c, app: true })
    expect(withImplied(['supto.view'])).toContain('reports.view')
    expect(withImplied(['sales-docs.view', 'reports.export'])).not.toContain('reports.view')
  })
})

describe('FR-34.34, .36: every built-in role that opens Reports holds every report', () => {
  it('a template holds every report capability with reports.view, and none without it', () => {
    for (const [key, held] of Object.entries(TEMPLATE_CAPS)) {
      if (held === '*') continue
      const app = held.includes('reports.view')
      expect({ key, reports: REPORT_CAPS.filter(c => held.includes(c)).length }).toEqual({ key, reports: app ? REPORT_CAPS.length : 0 })
    }
  })
})

describe("FR-34.33: the editor's levels for a report type", () => {
  const sales = feature('reports-sales')

  it('View is the whole type; there is no Work, Full or extra', () => {
    const l = levelsOf(sales)
    expect(l.view).toEqual(REPORT_CAPS.filter(c => c.startsWith('reports-sales.')))
    expect(l.extras).toEqual([])
    expect((['none', 'view', 'work', 'full'] as const).map(level => offersLevel(sales, level))).toEqual([true, true, false, false])
  })

  it('all ticked is View; some is None with the ticked reports beyond it (partial); the Administrator holds every type', () => {
    expect(levelOf(sales, caps(...levelsOf(sales).view))).toBe('view')
    const some = caps('reports-sales.sales-history', 'reports.view')
    expect(levelOf(sales, some)).toBe('none')
    expect(beyondLevel(sales, some)).toEqual(['reports-sales.sales-history'])
    expect(levelOf(sales, { all: true })).toBe('view')
  })

  it("the Reports row offers no View of its own (the app is implied), only Export; the summary names the report types", () => {
    const reports = feature('reports')
    expect(levelsOf(reports)).toEqual({ view: [], work: [], full: [], extras: ['reports.export'] })
    expect(EDITOR_FEATURES.map(f => f.id)).toEqual(expect.arrayContaining(REPORT_TYPES.map(reportFeatureOf)))
    const s = summarize(caps(...withImplied(['reports-receivables.aging', 'sales-docs.view'])))
    expect(s.readOnly).toContain('reports-receivables')
    expect(s.notVisible).toContain('reports-sales')
    expect([...s.canCreate, ...s.readOnly, ...s.notVisible]).not.toContain('reports')
  })

  it("a report the role cannot use names what it also needs", () => {
    expect(reportNeeds('aging')).toEqual(['sales-docs.view'])
    expect(reportNeeds('inventory-valuation')).toEqual(['valuation.view', 'products.costs'])
  })
})

describe('FR-34.35: a server that does not know a capability', () => {
  it('grants nothing for it and lists it: the rest of the role stands', () => {
    // What an older master does with a role this release saved: the report capabilities are unknown there.
    const role = { caps: ['reports.view', 'sales-docs.view', 'reports-receivables.aging-of-a-later-release'] }
    const grant = grantOfRole(role)
    expect(can(grant, 'reports.view')).toBe(true)
    expect(can(grant, 'sales-docs.view')).toBe(true)
    expect(grant.all ? -1 : grant.caps.size).toBe(2)
    expect(unknownCaps(role)).toEqual(['reports-receivables.aging-of-a-later-release'])
  })
})
