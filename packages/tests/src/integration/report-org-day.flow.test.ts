import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestStockMovement, createTestUser, createTestWarehouse, orgTodayNow } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Org, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { reportById, validateParams } from 'services/biz/report-registry'
import { orgTimeZone } from 'services/biz/org-day'

/**
 * #1452: a report's "today", "this month" and "this year" are the ORG's days, never the server's (UTC): from 00:00
 * Sofia time (22:00 UTC, 21:00 in summer) to 00:00 UTC a Sofia org's "today" showed yesterday, "this month" on the
 * 1st the month before, "this year" on 1 January the year before. And a day spans its instants in the org's zone, so
 * a till's sale rung at 01:10 on 1 January in Sofia (23:10 UTC on the 31st) is a sale of the 1st.
 *
 * Two halves:
 * - at a fixed moment, through the registry (`validateParams` with `now`, then the handler), so it holds at any hour:
 *   a Sofia org at 23:30 UTC on 31 December, and a Tokyo org at 15:30 UTC (00:30 on 1 January there), whose day no
 *   server's zone (UTC, CET) shares, so a handler that bounds a day on the server's clock fails it on any machine;
 * - through the routes at the real clock, for a Sofia org: the turn itself when the file runs under the clock preload
 *   (`TZ=UTC LGR_TEST_CLOCK_AT=2026-12-31T23:30:00Z bun run test --preload ./packages/tests/src/clock-at.ts <file>`).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia

const sign = async (id: unknown) => (signer as any).decorator.jwt.sign(await tokenize((await User.findById(id).exec())!))

async function orgIn(zone: string, slug: string) {
  const org: any = await createTestOrg({ slug } as any)
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': zone } }).exec()
  const contact: any = await createTestContact(org._id)
  const warehouse: any = await createTestWarehouse(org._id)
  const product: any = await createTestProduct(org._id)
  return { org, orgId: String(org._id), contact, warehouse, product }
}

/** A report run as the route runs it, at `now`: the preset resolved in the org's zone, the handler told the zone. */
async function runAt(id: string, orgId: string, params: Record<string, unknown>, now: Date) {
  const entry = reportById(id)!
  const timeZone = await orgTimeZone(orgId)
  const result: any = await entry.handler!({ orgId, params: validateParams(entry, params, { timeZone, now }), output: 'table', timeZone })
  return result
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
})
afterAll(async () => { await teardownTestDB() }, 60_000)

describe('at the turn of the year, in the org\'s zone (a fixed moment)', () => {
  // The moment, the org's zone, the day before in it, and a till's sale 20 minutes into the new year there.
  const cases = [
    { zone: 'Europe/Sofia', turn: '2026-12-31T23:30:00.000Z', till: '2026-12-31T22:20:00.000Z' },
    { zone: 'Asia/Tokyo', turn: '2026-12-31T15:30:00.000Z', till: '2026-12-31T15:20:00.000Z' },
  ]
  for (const c of cases) {
    it(`${c.zone}: today, this month and this year are the new year's, and its first sales are in them`, async () => {
      const w = await orgIn(c.zone, `org-day-${c.zone.replace('/', '-').toLowerCase()}`)
      const now = new Date(c.turn)
      // A sales invoice of the org's today (a calendar date, as a form sends it) and one of the day before.
      await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'NEW-YEAR', status: 'sent', issueDate: new Date('2027-01-01') } as any)
      await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'OLD-YEAR', status: 'sent', issueDate: new Date('2026-12-31') } as any)
      // A till's sale keeps the moment it was rung: 00:20 on 1 January on the org's clock.
      await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TILL-NEW-YEAR', type: 'cash_sale', status: 'paid', paymentMethod: 'cash', issueDate: new Date(c.till) } as any)
      // A movement an invoice booked at that moment too.
      await createTestStockMovement(w.org._id, { movementNumber: 'SM-NEW-YEAR', type: 'dispatch', status: 'completed', fromWarehouseId: w.warehouse._id, date: new Date(c.till), lines: [{ productId: w.product._id, quantity: 1, unitCost: 1, totalCost: 1 }] } as any)

      const numbers = (r: any) => r.rows.map((row: any) => row.number).sort()
      for (const preset of ['today', 'this_month', 'this_year']) {
        const sales = await runAt('sales-documents', w.orgId, { period: { preset } }, now)
        expect([preset, numbers(sales)]).toEqual([preset, ['NEW-YEAR']])
        const till = await runAt('cash-register', w.orgId, { period: { preset } }, now)
        expect([preset, numbers(till)]).toEqual([preset, ['TILL-NEW-YEAR']])
        const moves = await runAt('stock-movements', w.orgId, { period: { preset }, groupBy: 'document' }, now)
        expect([preset, moves.rows.map((r: any) => r.movementNumber)]).toEqual([preset, ['SM-NEW-YEAR']])
      }
      // The row names the day the org's clock showed.
      const till = await runAt('cash-register', w.orgId, { period: { preset: 'today' } }, now)
      expect(till.rows[0].date).toBe('2027-01-01')
      // Last month is December, whole: the old year's invoice, and none of the new year's sales.
      expect(numbers(await runAt('sales-documents', w.orgId, { period: { preset: 'last_month' } }, now))).toEqual(['OLD-YEAR'])
      expect(numbers(await runAt('cash-register', w.orgId, { period: { preset: 'last_month' } }, now))).toEqual([])
    })
  }
})

describe('through the routes, at the real clock (the turn itself under the clock preload)', () => {
  it("a Sofia org's today, this month and this year hold what it issued today; the till's sale of now with them", async () => {
    const w = await orgIn('Europe/Sofia', 'org-day-route')
    const admin: any = await createTestUser(w.org._id, { role: 'admin', username: 'org-day-admin', email: 'admin@org-day.test' } as any)
    const token = await sign(admin._id)
    const today = orgTodayNow('Europe/Sofia')
    await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TODAY-1', status: 'sent', issueDate: new Date(today) } as any)
    await createTestInvoice(w.org._id, w.contact._id, { invoiceNumber: 'TILL-NOW', type: 'cash_sale', status: 'paid', paymentMethod: 'cash', issueDate: new Date() } as any)

    const run = async (id: string, preset: string) => {
      const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}/reports/${id}/run`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ params: { period: { preset } } }),
      }))
      expect(res.status).toBe(200)
      return ((await res.json()) as any).rows.map((r: any) => [r.number, r.date])
    }
    for (const preset of ['today', 'this_month', 'this_year']) {
      expect([preset, await run('sales-documents', preset)]).toEqual([preset, [['TODAY-1', today]]])
      expect([preset, await run('cash-register', preset)]).toEqual([preset, [['TILL-NOW', today]]])
    }
  })
})
