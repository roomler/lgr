import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { randomBytes } from 'crypto'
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

const saved = { role: config.node.role, id: config.node.id, tokenFile: config.outbox.tokenFile, verifyVat: config.companyLookup.verifyVatToken }
/** What the live services were asked, as the double saw it. */
const seen: Array<{ url: string; key: string | null; id?: string }> = []

/** The double at the lookup's seam: verifyvat.com confirming FOUND (or not), nothing else answers. */
function verifyVat(found = true) {
  return async (url: string, init?: RequestInit) => {
    const sent = init?.body ? JSON.parse(String(init.body)) : {}
    seen.push({ url, key: new Headers(init?.headers).get('x-api-key'), id: sent.id })
    if (url !== VERIFY_URL) return new Response('not here', { status: 404 })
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

beforeAll(async () => {
  await setupTestDB()
})
afterAll(async () => {
  await teardownTestDB()
})
afterEach(async () => {
  resetLookupFetch()
  seen.length = 0
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  ;(config.companyLookup as any).verifyVatToken = saved.verifyVat
  await clearCollections()
})

const jwt = async () => ((new Elysia().use((await import('@elysiajs/jwt')).default({ name: 'jwt', secret: config.jwt.secret })) as any).decorator.jwt)
const call = (app: any, method: string, path: string, token?: string, body?: unknown) => app.handle(new Request(`http://localhost${path}`, {
  method,
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
}))

/** The cloud, an org on it, its admin's session, and a server registered for that org with its token. */
async function aServer() {
  const org = await createTestOrg()
  const identity: any = await Identity.create({ email: `admin-${randomBytes(3).toString('hex')}@shop.test`, firstName: 'Ana', lastName: 'Shop' })
  const admin: any = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL), code } as any, [ENROLL])
  const nodeToken = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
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
})
