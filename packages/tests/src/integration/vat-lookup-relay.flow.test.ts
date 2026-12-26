import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, ServerNode } from 'db/models'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { sessionFor } from 'services/biz/auth.service'
import { resetLookupFetch } from 'services/biz/company-lookup.service'

/**
 * B37: the VAT lookup of a linked server goes through the cloud. The EU check needs a key for a
 * live service, and that key stays on the cloud: the server asks over its link, the cloud checks
 * with its own key and answers with the result only. A Bulgarian number is checked by the server
 * itself and never goes up. No case reaches the live service: the double is the lookup's own seam.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const RELAY = '/api/node/v1/relay/vat-lookup'
const VERIFY_URL = 'https://api.verifyvat.com/v1/verify'
const CLOUD_KEY = 'cloud-verifyvat-key-b37'
const OTHER_ORG = '0123456789abcdef01234567'
const FOUND = {
  companyName: 'Muster Handels GmbH',
  taxNumber: 'U12345678',
  vatNumber: 'ATU12345678',
  address: { street: 'Hauptstrasse 1', city: 'Wien', postalCode: '1010', country: 'AT' },
  isValid: true,
}

const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile, verifyVat: config.companyLookup.verifyVatToken, verifyVatUrl: config.companyLookup.verifyVatUrl }
/** What the live services were asked, as the double saw it. */
const seen: Array<{ url: string; key: string | null; id?: string }> = []
/** What a server sent up its line, and what the cloud answered it. */
const asked: Array<{ url: string; auth: string | null; body: any; status?: number }> = []
const realFetch = globalThis.fetch
let tmp = ''

/** The double at the lookup's seam: verifyvat.com (or what stands in at `at`) confirming FOUND (or not), nothing else answers. */
function verifyVat(found = true, at = VERIFY_URL) {
  return async (url: string, init?: RequestInit) => {
    const sent = init?.body ? JSON.parse(String(init.body)) : {}
    seen.push({ url, key: new Headers(init?.headers).get('x-api-key'), id: sent.id })
    if (url !== at) return new Response('not here', { status: 404 })
    if (!found) return Response.json({ success: false, message: 'Not found' })
    return Response.json({
      success: true,
      data: {
        entity: {
          names: [{ kind: 'legal', value: FOUND.companyName }],
          addresses: [{ kind: 'legal', components: { street: 'Hauptstrasse 1', locality: 'Wien', postcode: '1010', countryCode: 'AT' } }],
        },
        process: { output: { outcome: 'confirmed' } },
      },
    })
  }
}

/** The double, failing: verifyvat.com answering with `how` as its status, or the call throwing. */
function verifyVatFailing(how: number | 'throw') {
  return async (url: string, init?: RequestInit) => {
    const sent = init?.body ? JSON.parse(String(init.body)) : {}
    seen.push({ url, key: new Headers(init?.headers).get('x-api-key'), id: sent.id })
    if (how === 'throw') throw new TypeError('fetch failed')
    return Response.json({ success: false, message: `answered ${how}` }, { status: how })
  }
}

beforeAll(async () => {
  await setupTestDB()
})
afterAll(async () => {
  await teardownTestDB()
})
afterEach(async () => {
  globalThis.fetch = realFetch
  resetLookupFetch()
  seen.length = 0
  asked.length = 0
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  ;(config.companyLookup as any).verifyVatToken = saved.verifyVat
  ;(config.companyLookup as any).verifyVatUrl = saved.verifyVatUrl
  await clearCollections()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = ''
})

const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const call = (app: any, method: string, path: string, token?: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
}))

/**
 * The cloud, an org on it, its admin's session, and a server registered for that org with its token,
 * at the link level the cloud holds for it (Full unless a case says Control).
 */
async function aServer(level: 'control' | 'full' = 'full') {
  const org = await createTestOrg()
  const identity: any = await Identity.create({ email: `admin-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop' })
  const admin: any = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
  const nodeToken = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  await ServerNode.updateOne({ _id: stub.nodeId }, { $set: { linkLevel: level } })
  const session = await (await jwt()).sign({ ...(await sessionFor(admin, identity)), exp: Math.floor(Date.now() / 1000) + 3600 })
  const app = new Elysia().use(createApiApp())
  return { orgId: String(org._id), nodeId: stub.nodeId, nodeToken, session, app }
}
type Server = Awaited<ReturnType<typeof aServer>>

/** The relay asked as the server would, or with no token at all (`null`). */
const relay = (s: Server, vatNumber: string, token: string | null = s.nodeToken, orgId = s.orgId) => call(s.app, 'POST', RELAY, token ?? undefined, { orgId, vatNumber })

describe('P1: the cloud checks one EU VAT number for a linked server', () => {
  it('with its own key and its own clerk lookup, and answers the result and nothing of its configuration', async () => {
    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    resetLookupFetch(verifyVat())
    expect((await relay(s, 'ATU12345678', null)).status).toBe(401)
    expect(seen).toEqual([])

    const res = await relay(s, 'ATU12345678')
    expect(res.status).toBe(200)
    const text = await res.text()
    const body = JSON.parse(text)
    expect(Object.keys(body)).toEqual(['company'])
    expect(Object.keys(body.company).sort()).toEqual(['address', 'companyName', 'isValid', 'taxNumber', 'vatNumber'])
    expect(Object.keys(body.company.address).sort()).toEqual(['city', 'country', 'postalCode', 'street'])
    expect(body.company).toEqual(FOUND)
    expect(text).not.toContain(CLOUD_KEY)
    expect(seen).toEqual([{ url: VERIFY_URL, key: CLOUD_KEY, id: 'ATU12345678' }])

    // The cloud's own clerk gets the same answer from the same lookup.
    const clerk = await call(s.app, 'GET', `/api/org/${s.orgId}/invoicing/contact/lookup/ATU12345678`, s.session)
    expect([clerk.status, await clerk.json()]).toEqual([200, body])
  })

  it('answers a number the service does not confirm with a 200 that says so, never a 404 of its own', async () => {
    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    resetLookupFetch(verifyVat(false))
    const res = await relay(s, 'DE999999999')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ company: { companyName: '', taxNumber: '', vatNumber: '', isValid: false } })
  })

  it('refuses an org the server does not hold and a server under a clone alarm, as the other relays do', async () => {
    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    resetLookupFetch(verifyVat())
    const other = await relay(s, 'ATU12345678', s.nodeToken, OTHER_ORG)
    expect([other.status, (await other.json()).code]).toEqual([403, 'org_not_on_node'])
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { 'cloneAlarm.at': new Date() } })
    const clone = await relay(s, 'ATU12345678')
    expect([clone.status, (await clone.json()).code]).toEqual([409, 'clone_alarm'])
    expect(seen).toEqual([])
  })

  it('takes only the EU check: a Bulgarian number is refused and never looked up', async () => {
    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    resetLookupFetch(verifyVat())
    for (const bg of ['BG123456789', '123456789', ' bg 123 456 789 ']) {
      const r = await relay(s, bg)
      expect([bg, r.status, (await r.json()).code]).toEqual([bg, 422, 'not_eu_vat'])
    }
    expect(seen).toEqual([])
  })

  it('says so when its own lookup cannot run', async () => {
    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = ''
    resetLookupFetch(verifyVat())
    const r = await relay(s, 'ATU12345678')
    expect([r.status, (await r.json()).code]).toEqual([503, 'lookup_unavailable'])
    expect(seen).toEqual([])
  })

  it('carries a lookup only on a link at Full: a server at Control is refused after the clone alarm and the org, and nothing is looked up', async () => {
    const s = await aServer('control')
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    resetLookupFetch(verifyVat())
    const r = await relay(s, 'ATU12345678')
    const body = await r.json()
    expect([r.status, body.code]).toEqual([403, 'relay_disabled'])
    expect(body.message).toContain('level Full')
    expect(seen).toEqual([])

    // The org and the clone alarm are refused first, as the relays beside it do.
    const other = await relay(s, 'ATU12345678', s.nodeToken, OTHER_ORG)
    expect([other.status, (await other.json()).code]).toEqual([403, 'org_not_on_node'])
    await ServerNode.updateOne({ _id: s.nodeId }, { $set: { 'cloneAlarm.at': new Date() } })
    const clone = await relay(s, 'ATU12345678')
    expect([clone.status, (await clone.json()).code]).toEqual([409, 'clone_alarm'])
    expect(seen).toEqual([])
  })
})

/**
 * A linked server in this same process. Its clerk's route runs as a master with no key of its own;
 * what reaches lgrai.test runs as the cloud, with the cloud's key. `cloud` is what answers there: this
 * cloud, the same app as a cloud without the route (an older one), or nothing at all. `level` is the
 * link level the server knows it has (the supervisor's status beside its token; `null`: no status at
 * all), `cloudLevel` the one the cloud holds for it. Both are Full unless a case says otherwise.
 */
async function aLinkedServer(opts: { cloud?: 'current' | 'without-route' | 'down'; cloudKey?: string; level?: 'control' | 'full' | null; cloudLevel?: 'control' | 'full' } = {}) {
  const s = await aServer(opts.cloudLevel)
  tmp = mkdtempSync(join(tmpdir(), 'lgr-vat-'))
  const tokenFile = join(tmp, 'node-token.json')
  const writeToken = (expiresAt: number) => writeFileSync(tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: s.nodeToken, expiresAt }))
  writeToken(Math.floor(Date.now() / 1000) + 600)
  const statusFile = join(tmp, 'status.json')
  const writeLevel = (level: 'control' | 'full' | null) => {
    if (level === null) rmSync(statusFile, { force: true })
    else writeFileSync(statusFile, JSON.stringify({ writtenAt: new Date().toISOString(), registration: { linkLevel: level } }))
  }
  writeLevel(opts.level === undefined ? 'full' : opts.level)
  ;(config.outbox as any).tokenFile = tokenFile
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = s.nodeId
  ;(config.companyLookup as any).verifyVatToken = ''
  globalThis.fetch = (async (url: any, init: any) => {
    const u = new URL(String(url))
    if (u.host !== 'lgrai.test') throw new Error(`no line out of this test: ${u.host}`)
    const entry: (typeof asked)[number] = { url: String(url), auth: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined }
    asked.push(entry)
    if (opts.cloud === 'down') throw new TypeError('fetch failed')
    // An older cloud is this one without the route: it answers the request as a route it does not have.
    const path = opts.cloud === 'without-route' ? `${u.pathname}-absent` : u.pathname
    ;(config.node as any).role = 'global'
    ;(config.companyLookup as any).verifyVatToken = opts.cloudKey ?? CLOUD_KEY
    try {
      const res = await s.app.handle(new Request(`http://localhost${path}`, { method: init?.method ?? 'GET', headers: init?.headers, body: init?.body }))
      entry.status = res.status
      return res
    } finally {
      ;(config.node as any).role = 'master'
      ;(config.companyLookup as any).verifyVatToken = ''
    }
  }) as any
  /** The clerk's check at the server, with the clerk's session (or none: `null`). */
  const lookup = (vatNumber: string, session: string | null = s.session) => call(s.app, 'GET', `/api/org/${s.orgId}/invoicing/contact/lookup/${encodeURIComponent(vatNumber)}`, session ?? undefined)
  return { ...s, lookup, writeToken, writeLevel }
}

/** A 503 as the clerk gets it: its status, code and reason. */
async function unavailable(r: Response) {
  const body = await r.json()
  return [r.status, body.code, body.reason]
}

describe('P2: a clerk at a linked server checks an EU VAT number through the cloud', () => {
  it('gets the answer the cloud gives its own clerk; the clerk is checked at the server, a Bulgarian number never goes up', async () => {
    const m = await aLinkedServer()
    resetLookupFetch(verifyVat())
    expect((await m.lookup('ATU12345678', null)).status).toBe(401)
    expect(asked).toEqual([])

    const r = await m.lookup('ATU12345678')
    expect([r.status, await r.json()]).toEqual([200, { company: FOUND }])
    expect(asked).toEqual([{ url: 'https://lgrai.test/api/node/v1/relay/vat-lookup', auth: `Bearer ${m.nodeToken}`, body: { orgId: m.orgId, vatNumber: 'ATU12345678' }, status: 200 }])
    expect(seen).toEqual([{ url: VERIFY_URL, key: CLOUD_KEY, id: 'ATU12345678' }])

    // A number the service does not confirm reads as it does on the cloud.
    resetLookupFetch(verifyVat(false))
    const missing = await m.lookup('DE999999999')
    expect([missing.status, await missing.json()]).toEqual([404, { message: 'Company not found' }])

    // A Bulgarian number is the server's own: the public registry, never the line.
    asked.length = 0
    seen.length = 0
    for (const bg of ['BG123456789', '123456789']) expect((await m.lookup(bg)).status).toBe(404)
    expect(asked).toEqual([])
    expect(seen.map(x => x.url)).toEqual(['https://portal.registryagency.bg/CR/api/Deeds/123456789', 'https://portal.registryagency.bg/CR/api/Deeds/123456789'])
  })

  it('not_linked: a server that is not linked asks nothing; an org the cloud does not hold on it reads the same', async () => {
    const m = await aLinkedServer()
    resetLookupFetch(verifyVat())
    ;(config.outbox as any).tokenFile = ''
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'not_linked'])
    expect(asked).toEqual([])

    ;(config.outbox as any).tokenFile = join(tmp, 'node-token.json')
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { orgIds: [OTHER_ORG] } })
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'not_linked'])
    expect(asked.map(a => a.status)).toEqual([403])
    expect(seen).toEqual([])
  })

  it('cloud_unreachable: the line is down, or the token the supervisor keeps has run out', async () => {
    const m = await aLinkedServer({ cloud: 'down' })
    resetLookupFetch(verifyVat())
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'cloud_unreachable'])
    expect(asked.length).toBe(1)
    m.writeToken(Math.floor(Date.now() / 1000) - 60)
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'cloud_unreachable'])
    expect(asked.length).toBe(1)
    expect(seen).toEqual([])
  })

  it('cloud_too_old: a cloud without the route answers 404, and the server says so', async () => {
    const m = await aLinkedServer({ cloud: 'without-route' })
    resetLookupFetch(verifyVat())
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'cloud_too_old'])
    expect(asked.map(a => [a.url, a.status])).toEqual([['https://lgrai.test/api/node/v1/relay/vat-lookup', 404]])
    expect(seen).toEqual([])
  })

  it('cloud_lookup_unavailable: the cloud cannot run its own lookup', async () => {
    const m = await aLinkedServer({ cloudKey: '' })
    resetLookupFetch(verifyVat())
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'cloud_lookup_unavailable'])
    expect(asked.map(a => a.status)).toEqual([503])
    expect(seen).toEqual([])
  })

  it('link_not_full: a server whose own link is not at Full asks nothing, and one that cannot learn its level asks nothing either', async () => {
    const m = await aLinkedServer({ level: 'control' })
    resetLookupFetch(verifyVat())
    const r = await m.lookup('ATU12345678')
    const body = await r.json()
    expect([r.status, body.code, body.reason]).toEqual([503, 'lookup_unavailable', 'link_not_full'])
    expect(body.message).toContain('not at the level Full')
    expect(body.message).toContain("lgrai.app's Servers page")
    expect(asked).toEqual([])

    m.writeLevel(null)
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'not_linked'])
    expect(asked).toEqual([])
    expect(seen).toEqual([])
  })

  it('link_not_full: a cloud that holds the server at Control refuses it, and the server says so', async () => {
    const m = await aLinkedServer({ cloudLevel: 'control' })
    resetLookupFetch(verifyVat())
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'link_not_full'])
    expect(asked.map(a => a.status)).toEqual([403])
    expect(seen).toEqual([])
  })
})

describe('F: a call to the service that failed is "unavailable", never "not found"', () => {
  it("the cloud's clerk: a refused key, a quota, a failure of the service and a call that throws answer 503; the service's own no stays not found", async () => {
    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    const clerk = async (how: number | 'throw') => {
      resetLookupFetch(verifyVatFailing(how))
      const r = await call(s.app, 'GET', `/api/org/${s.orgId}/invoicing/contact/lookup/ATU12345678`, s.session)
      const body = await r.json()
      return [how, r.status, body.code ?? body.message]
    }
    for (const how of [500, 429, 'throw', 401, 403, 503] as const) expect(await clerk(how)).toEqual([how, 503, 'lookup_unavailable'])
    for (const how of [404, 400, 422]) expect(await clerk(how)).toEqual([how, 404, 'Company not found'])
    // An answer that says the number is not there is the service's own no.
    resetLookupFetch(verifyVat(false))
    const missing = await call(s.app, 'GET', `/api/org/${s.orgId}/invoicing/contact/lookup/ATU12345678`, s.session)
    expect([missing.status, await missing.json()]).toEqual([404, { message: 'Company not found' }])
    expect(seen.length).toBe(10)
  })

  it('a server: the same failure at the cloud arrives as cloud_lookup_unavailable', async () => {
    const m = await aLinkedServer()
    resetLookupFetch(verifyVatFailing(500))
    expect(await unavailable(await m.lookup('ATU12345678'))).toEqual([503, 'lookup_unavailable', 'cloud_lookup_unavailable'])
    expect(asked.map(a => a.status)).toEqual([503])
    expect(seen.map(x => [x.url, x.key])).toEqual([[VERIFY_URL, CLOUD_KEY]])
  })
})

describe('C: where the EU check is sent is a setting, VERIFYVAT_URL', () => {
  const STAND_IN = 'https://vat-lookup.example.test/v1/verify'
  /** The setting as a fresh process reads it from `env`. */
  async function settingWith(env: Record<string, string>) {
    const code = "import { config } from 'config'; console.log('URL=' + config.companyLookup.verifyVatUrl)"
    const p = Bun.spawn([process.execPath, '-e', code], { cwd: import.meta.dir, env, stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(p.stdout).text()
    await p.exited
    return /URL=(\S*)/.exec(out)?.[1]
  }

  it('set, the check goes to its address; unset, it goes where it went before', async () => {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (k !== 'VERIFYVAT_URL' && v !== undefined) env[k] = v
    expect(await settingWith({ ...env, VERIFYVAT_URL: STAND_IN })).toBe(STAND_IN)
    expect(await settingWith(env)).toBe(VERIFY_URL)
    expect(saved.verifyVatUrl).toBe(VERIFY_URL)

    const s = await aServer()
    ;(config.companyLookup as any).verifyVatToken = CLOUD_KEY
    const clerk = async () => {
      const r = await call(s.app, 'GET', `/api/org/${s.orgId}/invoicing/contact/lookup/ATU12345678`, s.session)
      return [r.status, (await r.json()).company?.companyName]
    }
    ;(config.companyLookup as any).verifyVatUrl = STAND_IN
    resetLookupFetch(verifyVat(true, STAND_IN))
    expect(await clerk()).toEqual([200, FOUND.companyName])
    ;(config.companyLookup as any).verifyVatUrl = saved.verifyVatUrl
    resetLookupFetch(verifyVat())
    expect(await clerk()).toEqual([200, FOUND.companyName])
    expect(seen.map(x => [x.url, x.key])).toEqual([[STAND_IN, CLOUD_KEY], [VERIFY_URL, CLOUD_KEY]])
  }, 60_000)
})
