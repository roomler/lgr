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
 * - The DIN catalogue is read and written by two maintenance scripts and by nothing else: no route, task
 *   or service touches it. A server's package carries both scripts (`SCRIPT_ALLOW_LIST`), and the one that
 *   fills the catalogue holds its rows inside itself. So a server gets the catalogue with its release and
 *   fills its own copy from its own package when its operator runs that script, and the script that reads
 *   it refuses an empty copy with a line that names the other. `server-package.flow.test.ts` runs both
 *   from a built package.
 *
 * So a reference feed to linked servers would have no reader to serve, and none is built: nothing reads a
 * system rate, and the catalogue's one reader is served by the package. When a census below fails, a reader
 * or a writer has appeared: the feed of FR-20.87 is owed before it reaches a server.
 *
 * The census reads text and parses none of it. Code that reaches these rows without naming them (a loop
 * over every model of a replication class, for one) is out of its reach: whoever builds a cache or a feed
 * of rows that belong to no organisation adds a test of its own.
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
import { SCRIPT_ALLOW_LIST } from '../../../../scripts/lib/server-package.ts'

const ROOT = resolve(import.meta.dir, '../../../..')

/** Every source that runs against a database (.ts, .js, .mjs, .cjs): each package's `src` but the suites', and `scripts/`. */
function sources(): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const add = (base: string, prefix: string, pattern: string, skip?: RegExp) => {
    for (const f of new Glob(pattern).scanSync(join(ROOT, base))) {
      const rel = f.replace(/\\/g, '/')
      if (!skip?.test(rel)) out.push([`${prefix}${rel}`, readFileSync(join(ROOT, base, f), 'utf8')])
    }
  }
  add('packages', 'packages/', '*/src/**/*.{ts,js,mjs,cjs}', /^(tests|e2e)\//)
  add('scripts', 'scripts/', '**/*.{ts,js,mjs,cjs}')
  return out.sort(([a], [b]) => a.localeCompare(b))
}

/**
 * A read or write of exchange rate rows: through the repository, through the model (its statics, a new
 * document, or the model looked up by its name), or through the collection by its name, a `$lookup` too.
 */
const RATE_ROWS = /\bexchangeRates\s*\.\s*\w+\s*\(|\bExchangeRate\s*\.\s*(?:find\w*|create|insert\w*|update\w*|delete\w*|replace\w*|bulkWrite|aggregate|countDocuments|exists|distinct|collection)\b|\bnew\s+ExchangeRate\s*\(|\bmodels?\s*[.([]\s*['"]?ExchangeRate\b|(?:\bcollection\s*\(|\bfrom\s*:)\s*['"]exchangerates['"]/
/** A query of the rate rows whose filter names the rows of no organisation. */
const SYSTEM_ROW_QUERY = /\bexchangeRates\s*\.\s*(\w+)\s*\(\s*\{[^}]*\borgId\s*:\s*null/g
/** The words `orgId: null`, which name the rows of no organisation in a filter. Another spelling is not seen. */
const NO_ORG = /\borgId\s*:\s*null\b/
/** An import of the conversion's file, written at the top of a file or made at run time. */
const CURRENCY_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"][^'"\n]*currency\.service(?:\.[jt]s)?['"]/
/** A read or write of DIN catalogue rows, in the same ways. */
const CATALOGUE_ROWS = /\bDinCatalog\s*\.\s*\w+\s*\(|\bDinCatalog\s*\.\s*collection\b|\bnew\s+DinCatalog\s*\(|\bmodels?\s*[.([]\s*['"]?DinCatalog\b|(?:\bcollection\s*\(|\bfrom\s*:)\s*['"]din_catalog['"]/

/** The browser's packages. Their code cannot reach a database. */
const BROWSER = /^packages\/(?:web|ui-shared|ui-shell|desktop-ui|desktop)\//
/** Any naming of the rate rows in code: the model, the repository's key, or the collection. */
const RATE_NAMED = /\bExchangeRate\b|\bexchangeRates\b|\bexchangerates\b/
/** Any naming of the catalogue in code: the model or the collection. */
const CATALOGUE_NAMED = /\bDinCatalog\b|\bdin_catalog\b/

/** The sources outside the browser's packages. */
const serverSide = (all: Array<[string, string]>) => all.filter(([f]) => !BROWSER.test(f))

/** How often `pattern` occurs, for each source that holds it. */
function census(all: Array<[string, string]>, pattern: RegExp): Record<string, number> {
  const counted: Record<string, number> = {}
  for (const [file, text] of all) {
    const n = text.match(new RegExp(pattern.source, 'g'))?.length ?? 0
    if (n) counted[file] = n
  }
  return counted
}

const CURRENCY = 'packages/services/src/biz/currency.service.ts'
const RATE_ROUTE = 'packages/api/src/accounting/controllers/exchange-rate.controller.ts'
const SEED = 'scripts/seed-din-catalog.ts'
const TAGS = 'scripts/assign-din-tags.ts'

describe('who reads a system exchange rate or the DIN catalogue (the census)', () => {
  const all = sources()

  it('nothing calls the conversion that falls back to a system rate, and nothing imports its file', () => {
    const callers = all.filter(([f, text]) => f !== CURRENCY && /\bgetExchangeRate\b/.test(text)).map(([f]) => f)
    expect(callers).toEqual([])
    // A second conversion beside it, under any name, would be reached through an import of this file.
    expect(all.filter(([, text]) => CURRENCY_IMPORT.test(text)).map(([f]) => f)).toEqual([])
  })

  it('rate rows are read and written in two files, call by call, and a system row is read in exactly three queries', () => {
    // Counted for each file: a new query in a file that is already here fails as a new file would.
    expect(census(all, RATE_ROWS)).toEqual({ [RATE_ROUTE]: 8, [CURRENCY]: 4 })

    const systemReads = all.flatMap(([f, text]) => [...text.matchAll(SYSTEM_ROW_QUERY)].map(m => `${f} ${m[1]}`))
    // The route's read by id, and the conversion's two fallbacks (the pair and its inverse).
    expect(systemReads).toEqual([`${RATE_ROUTE} findOne`, `${CURRENCY} findMany`, `${CURRENCY} findMany`])
    // The same three, however a filter is built. The route names the words once more, in a comment.
    const rateFiles = all.filter(([f]) => f === RATE_ROUTE || f === CURRENCY)
    expect(census(rateFiles, NO_ORG)).toEqual({ [RATE_ROUTE]: 2, [CURRENCY]: 2 })
  })

  it('every source that names the rates or the catalogue is listed, with how often it names them', () => {
    // Raw text, comments included: nothing is parsed, so nothing can hide behind a comment mark in a string.
    // A reader that names the model, the repository's key or the collection is counted however it is
    // spelled. A file that is new here, or one more naming in a file already here, is read before a number
    // changes: it may hold a reader that no pattern above knows (a renamed repository, a lookup through the
    // model's collection). An edit that adds one naming and removes another in the same file is not seen.
    expect(census(serverSide(all), RATE_NAMED)).toEqual({
      [RATE_ROUTE]: 11, // reads and writes the organisation's rows
      'packages/dal-mongo/src/index.ts': 3, // makes the repository
      'packages/dal/src/entities/accounting.ts': 1, // a heading in a comment
      'packages/dal/src/registry.ts': 1, // the repository's type
      'packages/db/src/models/din-catalog.model.ts': 1, // a comment
      'packages/db/src/models/exchange-rate.model.ts': 2, // the model
      'packages/db/src/models/index.ts': 1, // the models' list
      'packages/db/src/models/payroll-parameter.model.ts': 1, // a comment
      'packages/db/src/replication/declare.ts': 1, // a comment
      'packages/db/src/replication/meta.generated.ts': 2, // its replication class
      // Classifies the collection as data a role-holder's restore writes (FR-13.26 P2); reads no rate, and every row
      // such a restore writes is the org's own (`boundsRefusal`), never a system rate.
      'packages/services/src/biz/backup/restore-bounds.ts': 1,
      [CURRENCY]: 4, // the conversion
      'packages/services/src/biz/replication/capture.ts': 1, // a comment
      'packages/services/src/biz/server-owned.ts': 1, // the fields a client may not set
    })
    expect(census(serverSide(all), CATALOGUE_NAMED)).toEqual({
      'packages/db/src/models/din-catalog.model.ts': 3, // the model
      'packages/db/src/models/index.ts': 1, // the models' list
      'packages/db/src/indexes/unique-indexes.ts': 1, // the list of unique indexes before B46 (FR-20.123): a name, no row
      'packages/db/src/plugins/tenant.plugin.ts': 1, // a comment
      'packages/db/src/replication/meta.generated.ts': 2, // its replication class
      'packages/migrations/src/migrations/0022-drop-unused-indexes-fr30-5.ts': 1, // drops two of its indexes, no row
      [TAGS]: 5, // reads the rows
      [SEED]: 9, // writes the rows
    })
  })

  it('the DIN catalogue is read and written by two maintenance scripts only, and a server\'s package carries both with the rows', () => {
    // Counted for each file, as the rates are: the script that reads has one read.
    expect(census(all, CATALOGUE_ROWS)).toEqual({ [TAGS]: 1, [SEED]: 3 })

    // Both are on the list of scripts a server's package carries, so both run on a server.
    expect([...SCRIPT_ALLOW_LIST]).toEqual(expect.arrayContaining(['assign-din-tags', 'seed-din-catalog']))

    // The one that writes takes its rows from a file it imports, so a bundle of it holds the catalogue:
    // a server gets the rows with its release and asks nobody for them.
    const text = new Map(all)
    expect(text.get(SEED)).toMatch(/^import catalogRows from '\.\/data\/din-catalog\.json' with \{ type: 'json' \}\r?$/m)
    const rows: unknown = JSON.parse(readFileSync(join(ROOT, 'scripts/data/din-catalog.json'), 'utf8'))
    expect(Array.isArray(rows) && rows.length > 0).toBe(true)

    // The one that reads refuses an empty catalogue with a line that names the other.
    expect(text.get(TAGS)).toMatch(/if \(!catalog\.length\) \{\s*console\.error\('[^'\r\n]*seed-din-catalog[^'\r\n]*'\)\s*process\.exit\(1\)\s*\}/)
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

  it('the one route that writes a rate writes it into the organisation of its path, whatever its body names', async () => {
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
