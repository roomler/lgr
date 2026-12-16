import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { REPORT_CAPS, can, grantOfRole, seesCosts, type Grant } from 'config/access'
import { REPORT_REGISTRY, listReportsFor } from 'services/biz/report-registry'
import { reportCapabilities, GIVEN_REPORT_CAPS } from 'migrations/migrations/0031-report-capabilities'

/**
 * 0031 — every role holding `reports.view` gets every report's own capability (FR-34.34, #1324), so nobody's reports
 * change when a report starts needing its own capability.
 *
 * What it must hold to: each role reads after it exactly the reports it read before (the app, the report's data, the
 * costs for a costs report); an Administrator, a role without the app and an org outside the node's `orgFilter` are
 * untouched; a second run changes nothing; the people's tabs are told (`version`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const roles = () => db().collection('roles')
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const role = (id: unknown) => roles().findOne({ _id: id as any }) as Promise<any>

/** What a role read before this release: the app, then every report whose data (and costs) it holds. */
const readBefore = (grant: Grant) => can(grant, 'reports.view')
  ? REPORT_REGISTRY.filter(e => can(grant, e.cap) && (e.fieldGroup !== 'costs' || seesCosts(grant))).map(e => e.id)
  : []
/** What it reads now: the controller's app gate, then the catalog. */
const readNow = (grant: Grant) => can(grant, 'reports.view') ? listReportsFor({ id: 'u', access: grant } as any).map(r => r.id) : []

async function seed() {
  const org = await createTestOrg()
  const other = await createTestOrg()
  const add = async (orgId: unknown, fields: Record<string, unknown>) => (await roles().insertOne({
    orgId, isBuiltin: false, edited: false, all: false, version: 3, ...fields,
  })).insertedId
  const seller = await add(org._id, { name: 'Shop reports', caps: ['reports.view', 'sales-docs.view', 'cash-sales.view', 'products.view'] })
  const keeper = await add(org._id, { name: 'Stock and costs', caps: ['reports.export', 'reports.view', 'stock-levels.view', 'valuation.view', 'products.costs'] })
  const noApp = await add(org._id, { name: 'No reports', caps: ['sales-docs.view', 'ledgers.view'] })
  const admin = await add(org._id, { name: 'Administrator', isBuiltin: true, templateKey: 'admin', all: true, caps: [] })
  const partial = await add(org._id, { name: 'Half given', caps: ['reports.view', 'ledgers.view', 'reports-accounting.accounting-trial-balance'] })
  const builtin = await add(org._id, { name: 'Member (Read Only)', isBuiltin: true, templateKey: 'member', caps: ['reports.view', 'sales-docs.view'] })
  const theirs = await add(other._id, { name: 'Theirs', caps: ['reports.view', 'sales-docs.view'] })
  return { org, other, seller, keeper, noApp, admin, partial, builtin, theirs }
}

describe('0031-report-capabilities', () => {
  it("gives every report's capability to each role of the node's orgs holding reports.view, and nobody's reports change", async () => {
    const s = await seed()
    const ids = [s.seller, s.keeper, s.noApp, s.admin, s.partial, s.builtin]
    const before = new Map<string, string[]>()
    for (const id of ids) before.set(String(id), readBefore(grantOfRole(await role(id))))
    expect(before.get(String(s.seller))).toEqual(expect.arrayContaining(['sales-documents', 'cash-register', 'product-ledger']))
    expect(before.get(String(s.keeper))).toEqual(expect.arrayContaining(['inventory-valuation', 'stock-levels']))

    const mine = { orgId: { $in: [s.org._id] } }
    const preview = await reportCapabilities.preview!(ctx(mine))
    expect(preview).toHaveLength(1)
    expect(preview[0]).toContain('4 role(s) holding reports.view')
    expect(preview[0]).toContain('Half given, Member (Read Only), Shop reports, Stock and costs')

    const logged: string[] = []
    await reportCapabilities.up(ctx(mine, m => logged.push(m)))
    expect(logged.at(-1)).toBe("roles given every report's capability: 4 of 4")

    for (const id of ids) {
      const after = readNow(grantOfRole(await role(id)))
      expect({ id: String(id), reads: after.sort() }).toEqual({ id: String(id), reads: [...before.get(String(id))!].sort() })
    }
    for (const id of [s.seller, s.keeper, s.partial, s.builtin]) {
      const r = await role(id)
      expect(r.caps).toEqual(expect.arrayContaining([...REPORT_CAPS]))
      expect(new Set(r.caps).size).toBe(r.caps.length)
      expect(r.version).toBe(4)
    }
    // Untouched: a role without the app, the Administrator, another node's org.
    expect((await role(s.noApp)).caps).toEqual(['sales-docs.view', 'ledgers.view'])
    expect((await role(s.noApp)).version).toBe(3)
    expect((await role(s.admin)).caps).toEqual([])
    expect((await role(s.theirs)).caps).toEqual(['reports.view', 'sales-docs.view'])
  })

  it('a second run changes nothing', async () => {
    const s = await seed()
    await reportCapabilities.up(ctx())
    const once = await roles().find({}).sort({ _id: 1 }).toArray()
    const logged: string[] = []
    await reportCapabilities.up(ctx({}, m => logged.push(m)))
    expect(logged).toEqual([])
    expect(await reportCapabilities.preview!(ctx())).toEqual(['nothing to change'])
    expect(await roles().find({}).sort({ _id: 1 }).toArray()).toEqual(once)
    expect((await role(s.theirs)).caps).toEqual(expect.arrayContaining([...REPORT_CAPS]))
  })

  it("its list is this release's every report capability: a later report needs a migration of its own (FR-34.36)", () => {
    // Every per-report capability is given to the roles holding `reports.view` by one migration. A report added
    // later: a NEW migration gives its capability, and its list joins this union.
    const given = new Set<string>([...GIVEN_REPORT_CAPS])
    expect([...REPORT_CAPS].filter(c => !given.has(c))).toEqual([])
    expect([...given].filter(c => !REPORT_CAPS.includes(c as any))).toEqual([])
  })
})
