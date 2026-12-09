import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { auditLogController } from '../../../api/src/controllers/audit-log.controller.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { AUDIT_SEARCH_MAX_TERMS } from 'config/audit-search'
import { mongoose } from 'db/connection'
import { AuditLog, Invoice, Org, StockMovement } from 'db/models'
import { localInstant } from 'services/biz/local-day'

/**
 * The audit page's list (`GET /org/:orgId/audit-logs`), as the page asks it (2026-12-09):
 *
 * - pagination: `page` (from 0) and `size` reach the query, so page 2 of the page is the next entries;
 * - a period of calendar dates is whole days: from 00:00:00.000 of `dateFrom` to 23:59:59.999 of `dateTo`, in the
 *   zone the page names (the person's), else the org's: the same date in both finds that day;
 * - a search by numbers (`numbers`, separated by commas, semicolons or new lines): an entry is found by its
 *   `entityName`, in any case, by its `entityId` when a term is an id, and by the record a number names, which the top
 *   bar's resolver (`document-lookup.service.ts`) finds: an issued invoice by its number and by its draft number;
 * - an entry about a document says which document it is (`doc`), so the page opens it where the top bar would.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const oid = () => new mongoose.Types.ObjectId()

let app: Elysia
let org: any
let orgId: string
let userId: mongoose.Types.ObjectId
let token: string
const ids: Record<string, string> = {}

async function list(query: Record<string, string>): Promise<{ status: number; json: any }> {
  const qs = new URLSearchParams(query).toString()
  const res = await app.handle(new Request(`http://localhost/org/${orgId}/audit-logs?${qs}`, {
    headers: { authorization: `Bearer ${token}` },
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

const names = (json: any): string[] => (json?.auditLogs ?? []).map((e: any) => e.entityName)

/** One entry, written as the trail stores it, at a moment of our choosing. */
function entry(entityName: string, at: Date, extra: Record<string, unknown> = {}) {
  return {
    _id: oid(), orgId: org._id, userId, action: 'update', module: 'test', entityType: 'test',
    entityId: oid(), entityName, timestamp: at, changes: [], ...extra,
  }
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(auditLogController) as any
  org = await createTestOrg({ slug: 'audit-log-search' } as any)
  orgId = String(org._id)
  const user = await createTestUser(org._id)
  userId = user._id as mongoose.Types.ObjectId
  token = await (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role: 'admin', email: 'admin@test.com', username: 'admin',
    firstName: 'Test', lastName: 'Admin', permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
  })
}, 60_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('pagination', () => {
  beforeAll(async () => {
    const base = Date.UTC(2025, 0, 10, 9, 0, 0)
    // P-1 is the oldest; the list is newest first: P-5 P-4 | P-3 P-2 | P-1.
    await AuditLog.insertMany([1, 2, 3, 4, 5].map(i => entry(`P-${i}`, new Date(base + i * 60_000), { module: 'paging' })))
  })

  it('page 2 of the page (page=1 on the wire) is the next entries, and `size` is honoured', async () => {
    const first = await list({ modules: 'paging', page: '0', size: '2' })
    expect(first.status).toBe(200)
    expect(names(first.json)).toEqual(['P-5', 'P-4'])
    expect(first.json.total).toBe(5)

    const second = await list({ modules: 'paging', page: '1', size: '2' })
    expect(names(second.json)).toEqual(['P-3', 'P-2'])
    expect(second.json.page).toBe(1)

    const three = await list({ modules: 'paging', page: '0', size: '3' })
    expect(names(three.json)).toEqual(['P-5', 'P-4', 'P-3'])
    expect(three.json.size).toBe(3)
    expect(three.json.totalPages).toBe(2)
  })

  it('a size the table sends for "all" (-1) never reads one entry or a negative page', async () => {
    const all = await list({ modules: 'paging', page: '0', size: '-1' })
    expect(all.status).toBe(200)
    expect(names(all.json)).toEqual(['P-5', 'P-4', 'P-3', 'P-2', 'P-1'])
  })
})

describe('a period is whole days', () => {
  const day = '2026-11-20'
  beforeAll(async () => {
    // In Sofia the 20th runs from 2026-11-19T22:00:00.000Z to 2026-11-20T21:59:59.999Z. The test org names
    // Europe/Berlin, so each case says which zone it counts in.
    await AuditLog.insertMany([
      entry('DAY-before', localInstant('2026-11-19', 23, 59, 59, 999), { module: 'days' }),
      entry('DAY-first', localInstant(day, 0, 0, 0, 0), { module: 'days' }),
      entry('DAY-noon', localInstant(day, 12, 0, 0, 0), { module: 'days' }),
      entry('DAY-last', localInstant(day, 23, 59, 59, 999), { module: 'days' }),
      entry('DAY-after', localInstant('2026-11-21', 0, 0, 0, 0), { module: 'days' }),
    ])
  })

  const sofiaDay = ['DAY-last', 'DAY-noon', 'DAY-first']
  // In UTC (and in Berlin) the 20th starts and ends later than in Sofia.
  const laterDay = ['DAY-after', 'DAY-last', 'DAY-noon']

  it('the same date in From and To finds that day, its first and last millisecond included', async () => {
    const res = await list({ modules: 'days', dateFrom: day, dateTo: day, timeZone: 'Europe/Sofia', size: '50' })
    expect(res.status).toBe(200)
    expect(names(res.json)).toEqual(sofiaDay)
  })

  it("in the zone the page names (the person's), else the org's, else Bulgarian time", async () => {
    await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': 'Europe/Sofia' } }).exec()
    expect(names((await list({ modules: 'days', dateFrom: day, dateTo: day, size: '50' })).json)).toEqual(sofiaDay)
    expect(names((await list({ modules: 'days', dateFrom: day, dateTo: day, timeZone: 'UTC', size: '50' })).json)).toEqual(laterDay)
    // A zone that is no zone is the org's, never a 500.
    const bad = await list({ modules: 'days', dateFrom: day, dateTo: day, timeZone: 'Mars/Olympus', size: '50' })
    expect(bad.status).toBe(200)
    expect(names(bad.json)).toEqual(sofiaDay)

    await Org.updateOne({ _id: org._id }, { $set: { 'settings.timezone': 'Europe/Berlin' } }).exec()
    expect(names((await list({ modules: 'days', dateFrom: day, dateTo: day, size: '50' })).json)).toEqual(laterDay)
    // An org that names no zone counts in Bulgarian time, as the rest of the app does.
    await Org.updateOne({ _id: org._id }, { $unset: { 'settings.timezone': 1 } }).exec()
    expect(names((await list({ modules: 'days', dateFrom: day, dateTo: day, size: '50' })).json)).toEqual(sofiaDay)
  })

  it('either end alone bounds the period, and an instant is still the instant it names', async () => {
    const sofia = { modules: 'days', timeZone: 'Europe/Sofia', size: '50' }
    expect(names((await list({ ...sofia, dateFrom: day })).json)).toEqual(['DAY-after', ...sofiaDay])
    expect(names((await list({ ...sofia, dateTo: day })).json)).toEqual([...sofiaDay, 'DAY-before'])
    const instant = await list({ ...sofia, dateFrom: localInstant(day, 12, 0, 0, 0).toISOString() })
    expect(names(instant.json)).toEqual(['DAY-after', 'DAY-last', 'DAY-noon'])
    // What is no date bounds nothing, rather than failing the page.
    const junk = await list({ ...sofia, dateFrom: 'yesterday', dateTo: day })
    expect(junk.status).toBe(200)
    expect(names(junk.json)).toEqual([...sofiaDay, 'DAY-before'])
  })
})

describe('search by numbers', () => {
  beforeAll(async () => {
    const at = (m: number) => new Date(Date.UTC(2025, 5, 1, 8, m, 0))
    // An invoice issued from a draft: its first entries name the draft number, the later ones the issued number.
    const issued = { _id: oid(), orgId: org._id, invoiceNumber: 'INV-2026-00002', draftNumber: 'DRF-INV-2026-00007', type: 'invoice', direction: 'outgoing', status: 'sent', issueDate: at(0), currency: 'EUR', lines: [], payments: [], tags: [] }
    // A receipt the till rang up: its entries are the till's (`pos_transaction`).
    const receipt = { _id: oid(), orgId: org._id, invoiceNumber: 'CSR-2026-00042', type: 'cash_sale', direction: 'outgoing', status: 'paid', issueDate: at(0), currency: 'EUR', lines: [], payments: [], tags: [], register: { origin: 'pos' } }
    const other = { _id: oid(), orgId: org._id, invoiceNumber: 'CSR-2026-00043', type: 'cash_sale', direction: 'outgoing', status: 'paid', issueDate: at(0), currency: 'EUR', lines: [], payments: [], tags: [], register: { origin: 'pos' } }
    await Invoice.collection.insertMany([issued, receipt, other] as any[])
    const movement = { _id: oid(), orgId: org._id, movementNumber: 'SM-2026-01234', type: 'receipt', status: 'confirmed', date: at(0), lines: [] }
    await StockMovement.collection.insertMany([movement] as any[])
    const product = oid()
    Object.assign(ids, { issued: String(issued._id), receipt: String(receipt._id), movement: String(movement._id), product: String(product) })

    await AuditLog.insertMany([
      entry('DRF-INV-2026-00007', at(1), { module: 'invoicing', entityType: 'invoice', entityId: issued._id, action: 'create' }),
      entry('INV-2026-00002', at(2), { module: 'invoicing', entityType: 'invoice', entityId: issued._id, action: 'send' }),
      entry('CSR-2026-00042', at(3), { module: 'trade', entityType: 'pos_transaction', entityId: receipt._id, action: 'create' }),
      entry('CSR-2026-00043', at(4), { module: 'trade', entityType: 'pos_transaction', entityId: other._id, action: 'create' }),
      entry('SM-2026-01234', at(5), { module: 'warehouse', entityType: 'stock_movement', entityId: movement._id, action: 'confirm' }),
      // A number that only begins with one asked for is another document.
      entry('SM-2026-012340', at(6), { module: 'warehouse', entityType: 'stock_movement', action: 'confirm' }),
      entry('Widget', at(7), { module: 'warehouse', entityType: 'product', entityId: product, action: 'update' }),
      // A document gone from the books is still found by the name its entries keep, and a space around a name is no part of it.
      entry(' BILL-GONE-1 ', at(8), { module: 'invoicing', entityType: 'invoice', action: 'delete' }),
    ])
  })

  it('finds by entityName in any case, by id, and by the record a number names, whatever separates the terms', async () => {
    const res = await list({ numbers: `inv-2026-00002;\ncsr-2026-00042 , SM-2026-01234\r\n${ids.product};;  bill-gone-1`, size: '50' })
    expect(res.status).toBe(200)
    expect(names(res.json)).toEqual([' BILL-GONE-1 ', 'Widget', 'SM-2026-01234', 'CSR-2026-00042', 'INV-2026-00002', 'DRF-INV-2026-00007'])
    expect(res.json.total).toBe(6)
  })

  it('a draft number finds the issued document\'s entries too', async () => {
    const res = await list({ numbers: 'DRF-INV-2026-00007', size: '50' })
    expect(names(res.json)).toEqual(['INV-2026-00002', 'DRF-INV-2026-00007'])
  })

  it('narrows with the other filters and pages like the rest of the list', async () => {
    const res = await list({ numbers: 'INV-2026-00002, CSR-2026-00042', actions: 'create', size: '1', page: '1' })
    expect(res.json.total).toBe(2)
    expect(names(res.json)).toEqual(['DRF-INV-2026-00007'])
  })

  it('refuses more terms than the page may ask, and says how many it takes', async () => {
    const many = Array.from({ length: AUDIT_SEARCH_MAX_TERMS + 1 }, (_, i) => `N-${i}`).join(',')
    const res = await list({ numbers: many })
    expect(res.status).toBe(422)
    expect(res.json.code).toBe('too_many_terms')
    expect(res.json.max).toBe(AUDIT_SEARCH_MAX_TERMS)
    // As many as it takes is fine.
    const ok = await list({ numbers: Array.from({ length: AUDIT_SEARCH_MAX_TERMS }, (_, i) => `N-${i}`).join('\n') })
    expect(ok.status).toBe(200)
  })

  it('says which document an entry is about, as the top bar opens it', async () => {
    const res = await list({ numbers: 'CSR-2026-00042, INV-2026-00002, SM-2026-01234', size: '50' })
    const byName = Object.fromEntries((res.json.auditLogs as any[]).map(e => [e.entityName, e.doc]))
    expect(byName['CSR-2026-00042']).toEqual({ family: 'cash', type: 'cash_sale', origin: 'pos' })
    expect(byName['INV-2026-00002']).toEqual({ family: 'sales', type: 'invoice' })
    expect(byName['DRF-INV-2026-00007']).toEqual({ family: 'sales', type: 'invoice' })
    // A movement opens on its own page whatever it is: its type says enough, and nothing is read for it.
    expect(byName['SM-2026-01234']).toBeUndefined()
  })
})
