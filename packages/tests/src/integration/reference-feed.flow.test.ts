/**
 * FR-20.87 (Part A.6.7), first step: who reads a system exchange rate on a linked server.
 *
 * A system rate is an `ExchangeRate` with `orgId: null`. It belongs to no organisation, so it is never
 * journaled (`replication-capture.flow.test.ts`) and a move does not carry it: a linked server holds the
 * organisation's own rates and no system row. The DIN catalogue (`din_catalog`) is the other reference
 * data FR-20.87 names, and a move does not carry it either.
 *
 * This file names every place that reads either, and shows what each does on a database shaped like a
 * server after a move. What it found:
 *
 * - `getExchangeRate` (`services/biz/currency.service.ts`), the one conversion that falls back to a
 *   system rate, has no caller. No route, task, service or script converts with it, on a server or on
 *   the cloud.
 * - The one route that reads a system row is `GET /org/:orgId/accounting/exchange-rate/:id`, by its id.
 *   Its list answers the organisation's own rows only, so nothing hands an organisation the id of a
 *   system row. On a server it answers 404 for one, and the organisation's own rows as on the cloud.
 * - Nothing writes a system rate: the create route takes the organisation from its path, and no seed,
 *   task or script writes one.
 * - The DIN catalogue has no reader at run time. Two operator scripts fill and read it.
 *
 * So a reference feed to linked servers would have no reader to serve, and none is built. When a census
 * below fails, a reader has appeared: the feed of FR-20.87 is owed before that reader reaches a server.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { Types } from 'mongoose'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { AuditLog, ExchangeRate } from 'db/models'
import { getExchangeRate } from 'services/biz/currency.service'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser, createTestExchangeRate } from '../helpers/factories'
import { captureRejection, expectRejection } from '../helpers/capture-rejection'
import { createApiApp } from '../../../api/src/api.js'

const ROOT = resolve(import.meta.dir, '../../../..')

/** Every TypeScript source that runs against a database: each package's `src` but the suites', and `scripts/`. */
function sources(): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const add = (base: string, prefix: string, pattern: string, skip?: RegExp) => {
    for (const f of new Glob(pattern).scanSync(join(ROOT, base))) {
      const rel = f.replace(/\\/g, '/')
      if (!skip?.test(rel)) out.push([`${prefix}${rel}`, readFileSync(join(ROOT, base, f), 'utf8')])
    }
  }
  add('packages', 'packages/', '*/src/**/*.ts', /^(tests|e2e)\//)
  add('scripts', 'scripts/', '**/*.ts')
  return out.sort(([a], [b]) => a.localeCompare(b))
}

/** A read or write of exchange rate rows: through the repository, the model, or the collection by name. */
const RATE_ROWS = /\bexchangeRates\s*\.\s*\w+\s*\(|\bExchangeRate\s*\.\s*(?:find\w*|create|insert\w*|update\w*|delete\w*|replace\w*|bulkWrite|aggregate|countDocuments|exists|distinct|collection)\b|collection\(\s*['"]exchangerates['"]/
/** A query of the rate rows whose filter names the rows of no organisation. */
const SYSTEM_ROW_QUERY = /\bexchangeRates\s*\.\s*(\w+)\s*\(\s*\{[^}]*\borgId\s*:\s*null/g
/** A read or write of DIN catalogue rows. */
const CATALOGUE_ROWS = /\bDinCatalog\s*\.\s*\w+\s*\(|collection\(\s*['"]din_catalog['"]/

const CURRENCY = 'packages/services/src/biz/currency.service.ts'
const RATE_ROUTE = 'packages/api/src/accounting/controllers/exchange-rate.controller.ts'

describe('who reads a system exchange rate or the DIN catalogue (the census)', () => {
  const all = sources()

  it('nothing calls the conversion that falls back to a system rate', () => {
    const callers = all.filter(([f, text]) => f !== CURRENCY && /\bgetExchangeRate\b/.test(text)).map(([f]) => f)
    expect(callers).toEqual([])
  })

  it('rate rows are read and written in two files, and a system row is read in exactly three queries', () => {
    expect(all.filter(([, text]) => RATE_ROWS.test(text)).map(([f]) => f)).toEqual([RATE_ROUTE, CURRENCY])

    const systemReads = all.flatMap(([f, text]) => [...text.matchAll(SYSTEM_ROW_QUERY)].map(m => `${f} ${m[1]}`))
    // The route's read by id, and the conversion's two fallbacks (the pair and its inverse).
    expect(systemReads).toEqual([`${RATE_ROUTE} findOne`, `${CURRENCY} findMany`, `${CURRENCY} findMany`])
  })

  it('the DIN catalogue has no reader at run time: only the two operator scripts touch it', () => {
    expect(all.filter(([, text]) => CATALOGUE_ROWS.test(text)).map(([f]) => f))
      .toEqual(['scripts/assign-din-tags.ts', 'scripts/seed-din-catalog.ts'])
  })
})

describe('what each reader does on a database shaped like a server after a move', () => {
  let app: Elysia
  let orgId: Types.ObjectId
  let token: string

  const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  const get = async (path: string) => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/accounting/exchange-rate${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }))
    return { status: res.status, body: await res.json().catch(() => null) as any }
  }
  // The cloud holds a system row; a server after a move holds the organisation's rows and none of these.
  const toServerShape = () => ExchangeRate.deleteMany({ orgId: null })
  const systemRate = (fromCurrency: string, toCurrency: string, rate: number) =>
    ExchangeRate.create({ orgId: null, fromCurrency, toCurrency, rate, date: new Date('2026-01-01'), source: 'api' } as any)

  beforeAll(async () => {
    await setupTestDB()
    app = new Elysia().use(createApiApp()) as any
    const org = await createTestOrg({ slug: 'reference-feed' } as any)
    orgId = org._id as Types.ObjectId
    const email = 'admin@reference-feed.test'
    const user = await createTestUser(orgId, { role: 'admin', email } as any)
    token = await (signer as any).decorator.jwt.sign({
      id: String(user._id), orgId: String(orgId), role: 'admin', email,
      username: 'reference-feed', firstName: 'Ref', lastName: 'Feed',
      permissions: DEFAULT_ROLE_PERMISSIONS.admin, ownRecordsModules: [],
    })
  }, 120_000)

  afterAll(async () => {
    await teardownTestDB()
  })

  it('a conversion meets the organisation\'s own rate; where only a system rate answered, it fails as on a cloud that holds none', async () => {
    await createTestExchangeRate(orgId, { fromCurrency: 'EUR', toCurrency: 'BGN', rate: 1.95583, date: new Date('2026-01-01') })
    await systemRate('USD', 'BGN', 1.7)

    expect(await getExchangeRate(String(orgId), 'USD', 'BGN')).toBe(1.7)

    await toServerShape()
    expect(await getExchangeRate(String(orgId), 'EUR', 'BGN')).toBe(1.95583)
    expectRejection(await captureRejection(getExchangeRate(String(orgId), 'USD', 'BGN')), 'Exchange rate not found')
  })

  it('the list is the organisation\'s own rows, and a system row\'s id answers 404 on a server', async () => {
    const own = await createTestExchangeRate(orgId, { fromCurrency: 'EUR', toCurrency: 'USD', rate: 1.08, date: new Date('2026-01-01') })
    const system = await systemRate('EUR', 'CHF', 0.94)

    // The cloud: the system row reads by its id, and the list never names it.
    expect((await get(`/${system._id}`)).status).toBe(200)
    const listed = (await get('/')).body.exchangeRates.map((r: any) => String(r.id ?? r._id))
    expect(listed).toContain(String(own._id))
    expect(listed).not.toContain(String(system._id))

    await toServerShape()
    expect((await get(`/${system._id}`)).status).toBe(404)
    const read = await get(`/${own._id}`)
    expect(read.status).toBe(200)
    expect(read.body.exchangeRate.rate).toBe(1.08)
  })

  it('the one route that writes a rate writes it into the organisation of its path, so a server never makes a system row', async () => {
    const res = await app.handle(new Request(`http://localhost/api/org/${orgId}/accounting/exchange-rate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ orgId: null, fromCurrency: 'EUR', toCurrency: 'GBP', rate: 0.85, source: 'api' }),
    }))
    expect(res.status).toBe(200)
    expect(String(((await res.json()) as any).exchangeRate.orgId)).toBe(String(orgId))
    expect(await ExchangeRate.countDocuments({ orgId: null })).toBe(0)
    // The route writes its audit row without waiting for it: let it land before the database closes.
    for (let i = 0; i < 40 && !(await AuditLog.exists({ entityType: 'exchange_rate' })); i++) await Bun.sleep(50)
  })
})
