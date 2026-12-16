import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestUser } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Org, User } from 'db/models'
import { register, tokenize } from 'services/biz/auth.service'
import { forgetMember, forgetRole } from 'services/biz/access/live'
import { REPORT_REGISTRY } from 'services/biz/report-registry'
import { PAGE_REGISTRY, canOpenPage } from 'ui-shared/nav/page-registry'
import { REPORT_CAPS, type CapabilityId } from 'config/access'

/**
 * FR-34.31, .32, .37 (#1324) — access per report, over the real routes: a role given only the Aging report (and the
 * sales documents it reads) sees exactly that report in the catalog and the menu, opens it, and every other report's
 * run answers 404, as one it may not see. The Reports app comes with the report (`withImplied`), and goes with the
 * last one.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let orgId: string
let adminToken: string
let clerk: any
let roleId: string

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

const sign = async (userId: unknown) => (signer as any).decorator.jwt.sign(await tokenize((await User.findById(userId).exec())!))

/** The clerk's live grant, as `/auth/me` gives it to the SPA: what the menus decide by. */
async function clerkGrant(token: string) {
  const me = await call('GET', '/auth/me', token)
  expect(me.status).toBe(200)
  return { all: !!me.json.access.all, caps: new Set(me.json.access.caps as CapabilityId[]) } as any
}

const reportMenu = (grant: any) => PAGE_REGISTRY.filter(p => p.appId === 'reports' && canOpenPage(p, { grant })).map(p => p.id)

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const r = await register({ orgName: 'Report access', orgSlug: 'report-access', email: 'founder@report-access.test', username: 'founder', password: 'secure-pass-123', firstName: 'Fo', lastName: 'Under' })
  await User.updateOne({ _id: r.user._id }, { $set: { isActive: true } })
  orgId = String(r.org._id)
  adminToken = await sign(r.user._id)
  clerk = await createTestUser(r.org._id, { role: 'member', username: 'ager', email: 'ager@report-access.test' } as any)
  await Org.updateOne({ _id: r.org._id }, { $set: { 'settings.access.model': 'roles' } }).exec()
}, 60_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('FR-34.37: a role given only the Aging report', () => {
  it('is saved with the Reports app it implies (FR-34.32)', async () => {
    const made = await call('POST', `/org/${orgId}/roles`, adminToken, { name: 'Aging only', caps: ['reports-receivables.aging', 'sales-docs.view'] })
    expect(made.status).toBe(200)
    roleId = made.json.role.id
    expect(made.json.role.caps).toEqual(expect.arrayContaining(['reports-receivables.aging', 'reports.view', 'sales-docs.view']))
    expect(made.json.role.caps.filter((c: string) => REPORT_CAPS.includes(c as CapabilityId))).toEqual(['reports-receivables.aging'])
    expect((await call('PUT', `/org/${orgId}/user/${clerk._id}`, adminToken, { roleId })).status).toBe(200)
    forgetMember(clerk._id)
  })

  it('sees exactly the Aging report in the catalog and the menu, and opens it', async () => {
    const token = await sign(clerk._id)
    const catalog = await call('GET', `/org/${orgId}/reports/catalog`, token)
    expect(catalog.status).toBe(200)
    expect(catalog.json.reports.map((r: any) => r.id)).toEqual(['aging'])
    expect(reportMenu(await clerkGrant(token))).toEqual(['/reports/aging'])
    // The page's own data: the invoices' aging.
    expect((await call('GET', `/org/${orgId}/invoicing/reports/aging`, token)).status).toBe(200)
  })

  it('gets 404 on the run and the export of every other report', async () => {
    const token = await sign(clerk._id)
    const others = REPORT_REGISTRY.filter(e => e.id !== 'aging')
    expect(others.length).toBeGreaterThan(20)
    for (const e of others) {
      const run = await call('POST', `/org/${orgId}/reports/${e.id}/run`, token, { params: {} })
      expect({ id: e.id, status: run.status }).toEqual({ id: e.id, status: 404 })
    }
    for (const id of ['sales-documents', 'contact-ledger', 'stock-levels']) {
      const exp = await call('POST', `/org/${orgId}/reports/${id}/export`, token, { params: {}, format: 'xlsx' })
      expect({ id, status: exp.status }).toEqual({ id, status: 404 })
    }
  })

  it('a report whose data the role holds but whose own capability it does not stays closed', async () => {
    // The sales documents register reads exactly what the aging reads; the role was not given it.
    const token = await sign(clerk._id)
    expect((await call('POST', `/org/${orgId}/reports/sales-documents/run`, token, { params: {} })).status).toBe(404)
  })

  it('given a second report, sees two; with none left, loses the Reports app (FR-34.32)', async () => {
    const two = await call('PUT', `/org/${orgId}/roles/${roleId}`, adminToken, { caps: ['reports-receivables.aging', 'reports-sales.sales-documents', 'sales-docs.view'] })
    expect(two.status).toBe(200)
    forgetRole(roleId)
    let token = await sign(clerk._id)
    expect((await call('GET', `/org/${orgId}/reports/catalog`, token)).json.reports.map((r: any) => r.id).sort()).toEqual(['aging', 'sales-documents'])
    expect((await call('POST', `/org/${orgId}/reports/sales-documents/run`, token, { params: {} })).status).toBe(200)

    // What the editor sends once both are unticked: the app it never drew is not sent, and nothing implies it.
    const none = await call('PUT', `/org/${orgId}/roles/${roleId}`, adminToken, { caps: ['sales-docs.view'] })
    expect(none.status).toBe(200)
    expect(none.json.role.caps).not.toContain('reports.view')
    forgetRole(roleId)
    token = await sign(clerk._id)
    expect((await call('GET', `/org/${orgId}/reports/catalog`, token)).status).toBe(403)
    expect(reportMenu(await clerkGrant(token))).toEqual([])
  })
})

describe('FR-34.34: the built-in roles read what they read', () => {
  it('the Member (Read Only) still sees every report whose data it reads', async () => {
    const member = await createTestUser(orgId as any, { role: 'member', username: 'reader', email: 'reader@report-access.test' } as any)
    const token = await sign(member._id)
    const ids = (await call('GET', `/org/${orgId}/reports/catalog`, token)).json.reports.map((r: any) => r.id)
    expect(ids).toEqual(expect.arrayContaining(['aging', 'sales-documents', 'stock-levels', 'accounting-trial-balance']))
    expect(reportMenu(await clerkGrant(token))).toEqual(expect.arrayContaining(['/reports/aging', '/reports/sales-documents', '/reports/stock-levels']))
  })
})
