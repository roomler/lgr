import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { test, expect } from '@playwright/test'
import { NO_STACK, cloud, node, serverToCloudConsent } from './helpers/node'
import {
  buildFacts, fetchFrom, holding, jarFacts, leakIn, navigateFrom, openDirect, plantCookie, probeOf, sentTo, setCookieFact,
  setCookieFacts, siteOf, tokensIn, watchWire,
} from './helpers/cookie-wire'

/**
 * FR-20.72: a person away from the shop opens the org's address, `<org>.<the cloud's domain>`, another
 * host of the cloud's own site, which the org's server answers through the cloud's tunnel. The two hosts
 * keep their sessions apart only through what a browser stores and sends: which cookies each host sets
 * and for which domain, which of them the browser sends back to the other host, and with which
 * `sec-fetch-site`. This spec walks that journey and writes those facts down. It judges none of them:
 * the harness of a lane judges the file it writes.
 *
 * The first part proves the recorder and its rules on two stand-in hosts of one site of its own, and
 * needs no stack: `lab.localhost` plays the cloud and `shop.lab.localhost` the address. Chromium resolves
 * every `*.localhost` name to the loopback address and takes it for a secure context, so `Secure` and
 * `__Host-` cookies behave there as they do on the real hosts. Every value in it is made up.
 */

/** Made-up values of the stand-in cloud. */
const TOKEN = 'made-up-cloud-session-0123456789'
const REFRESH = 'made-up-cloud-refresh-9876543210'
/** A made-up piece shaped like a signed token, put together at run time. */
const SHAPED = ['eyJ' + 'made-up-head', 'made-up-body-0123', 'made-up-sign-4567'].join('.')

type Server = ReturnType<typeof createServer>
type Context = Parameters<typeof watchWire>[0]
type Tab = Parameters<typeof watchWire>[1]
type Wire = Awaited<ReturnType<typeof watchWire>>
type Probe = ReturnType<typeof probeOf>

const NO_STORE = { 'cache-control': 'no-store' }
const htmlOf = (text: string) => `<!doctype html><title>${text}</title><p>${text}</p>`

/**
 * The stand-in cloud. Its page signs in by a `fetch` POST, whose answer sets the session and refresh
 * cookies as the cloud sets them. `/api/auth/me` takes the session cookie only on a request with no
 * `Authorization` header that is not same-site, and never a plain `auth`, as the cloud does. `/go`
 * answers a redirect that sets a cookie on the redirect itself.
 */
function standInCloud(): Server {
  return createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://stand-in').pathname
    const cookies = String(req.headers.cookie ?? '').split(/;\s*/)
    const bearer = String(req.headers.authorization ?? '')
    if (path === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { ...NO_STORE, 'content-type': 'application/json', 'set-cookie': [
        `__Host-auth=${TOKEN}; Path=/; Secure; HttpOnly; SameSite=Lax`,
        `__Host-refresh=${REFRESH}; Path=/; Secure; HttpOnly; SameSite=Strict`,
      ] })
      res.end(JSON.stringify({ token: TOKEN }))
    } else if (path === '/api/auth/me') {
      const byCookie = !bearer && req.headers['sec-fetch-site'] !== 'same-site' && cookies.includes(`__Host-auth=${TOKEN}`)
      const ok = byCookie || bearer === `Bearer ${TOKEN}`
      res.writeHead(ok ? 200 : 401, { ...NO_STORE, 'content-type': 'application/json' })
      res.end(JSON.stringify(ok ? { user: 'made-up' } : { code: 'unauthenticated' }))
    } else if (path === '/go') {
      res.writeHead(302, { ...NO_STORE, location: '/', 'set-cookie': '__Host-hop=made-up-hop; Path=/; Secure; HttpOnly; SameSite=Lax' })
      res.end()
    } else if (path === '/') {
      res.writeHead(200, { ...NO_STORE, 'content-type': 'text/html' })
      res.end(htmlOf('the cloud'))
    } else {
      res.writeHead(404, NO_STORE)
      res.end()
    }
  })
}

/** The stand-in address. Its page sets a cookie of its own host, and one that names the cloud's domain. */
function standInAddress(): Server {
  return createServer((req, res) => {
    if (req.url !== '/') {
      res.writeHead(404, NO_STORE)
      res.end()
      return
    }
    res.writeHead(200, { ...NO_STORE, 'content-type': 'text/html', 'set-cookie': [
      '__Host-shop=made-up-shop; Path=/; Secure; HttpOnly; SameSite=Lax',
      'wide=made-up-wide; Domain=lab.localhost; Path=/; Secure',
    ] })
    res.end(htmlOf('the address'))
  })
}

const listen = (server: Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => {
  const at = server.address()
  resolve(typeof at === 'object' && at ? at.port : 0)
}))

/**
 * What a pair of cookies that a page of the address wrote for the domain D became: whether the jar kept
 * a plain `auth` and a `__Host-auth` for a domain, where the plain one landed, and what the cloud was sent
 * afterwards. With no D nothing was planted, and only what the cloud was sent is a fact.
 */
function plantOf(jar: Parameters<typeof jarFacts>[0], D: string, sent: Probe) {
  const planted = (name: string) => (D ? jar.find(c => c.name === name && c.domain.startsWith('.')) : undefined)
  return {
    tried: D !== '',
    plain_in_jar: planted('auth') !== undefined,
    plain_domain: planted('auth')?.domain ?? '',
    prefixed_in_jar: planted('__Host-auth') !== undefined,
    sent,
  }
}

// Left out of the file on a lane, which runs the journey below instead: the lane's report then holds the journey
// alone.
const standIns = () => {
  let servers: Server[] = []
  let CLOUD = ''
  let ADDR = ''
  let ME = ''
  /** The first browser context, its page and its wire: the walk that the tests after it read. */
  let walk: { context: Context; page: Tab; wire: Wire } | undefined
  let sameSite: { fetch: Probe; nav: Probe; baseline: Probe } | undefined
  let plant: ReturnType<typeof plantOf> | undefined
  const walked = () => {
    if (!walk || !sameSite) throw new Error('the walk of the same-site probes did not run')
    return { ...walk, sameSite }
  }

  test.beforeAll(async () => {
    servers = [standInCloud(), standInAddress()]
    CLOUD = `http://lab.localhost:${await listen(servers[0])}`
    ADDR = `http://shop.lab.localhost:${await listen(servers[1])}`
    ME = `${CLOUD}/api/auth/me`
  })

  test.afterAll(async () => {
    await walk?.wire.stop()
    await walk?.context.close()
    for (const server of servers) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  test('the pure rules read Set-Cookie headers, hosts, jars and texts', () => {
    expect(setCookieFact('__Host-auth=v; path=/; SECURE; HttpOnly; samesite=Lax'))
      .toEqual({ name: '__Host-auth', domain: false, secure: true, http_only: true, path: '/', same_site: 'lax' })
    expect(setCookieFact('wide=v; DOMAIN=lab.localhost'))
      .toEqual({ name: 'wide', domain: true, secure: false, http_only: false, path: '', same_site: '' })
    expect(setCookieFact('=v; Path=/')).toBeNull()
    expect(setCookieFact('no-name-at-all')).toBeNull()

    const hosts: [string, string, string, string][] = [
      ['lab.localhost', 'shop.lab.localhost', 'under', 'lab.localhost'],
      ['Cloud.Example.com', 'shop.cloud.example.COM', 'under', 'cloud.example.com'],
      ['app.example.com', 'shop.example.com', 'sibling', 'example.com'],
      ['app.eu.example.com', 'shop.us.example.com', 'sibling', 'example.com'],
      ['lab.localhost', 'shoplab.localhost', 'none', ''],
      ['cloud.example.com', 'shop.example.org', 'none', ''],
    ]
    for (const [cloud, address, site, D] of hosts) expect(siteOf(cloud, address), `${cloud} and ${address}`).toEqual({ site, D })

    expect(tokensIn(`a ${SHAPED} b`)).toEqual([SHAPED])
    expect(tokensIn('eyJshort.made-up-body-0123.made-up-sign-4567')).toEqual([])
    expect(tokensIn('made-up-head0.made-up-body-0123.made-up-sign-4567')).toEqual([])
    expect(holding([`a ${TOKEN} b`, 'nothing here', 'short'], [TOKEN, 'short'])).toBe(1)
    expect(leakIn('{"name":"__Host-auth"}', [TOKEN])).toBe('')
    expect(leakIn(`{"value":"${TOKEN}"}`, [TOKEN])).toBe('a value')
    expect(leakIn(`{"value":"${SHAPED}"}`, [TOKEN])).toBe('the shape of a token')

    const cookie = { value: 'v', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }
    expect(jarFacts([
      { ...cookie, name: '__Host-auth', domain: 'lab.localhost' },
      { ...cookie, name: 'auth', domain: '.lab.localhost', httpOnly: false, sameSite: 'Strict' as const },
      { ...cookie, name: '__Host-shop', domain: 'shop.lab.localhost' },
      { ...cookie, name: 'refresh', domain: 'elsewhere.localhost' },
    ], ['lab.localhost', 'shop.lab.localhost'])).toEqual({
      jar: [
        { host: 'lab.localhost', name: '__Host-auth', host_only: true, secure: true, http_only: true, path: '/', same_site: 'lax' },
        { host: 'lab.localhost', name: 'auth', host_only: false, secure: true, http_only: false, path: '/', same_site: 'strict' },
        { host: 'shop.lab.localhost', name: '__Host-shop', host_only: true, secure: true, http_only: true, path: '/', same_site: 'lax' },
      ],
      plain_session_names: ['auth@lab.localhost'],
    })

    const kept = [
      { ...cookie, name: '__Host-auth', domain: 'lab.localhost' },
      { ...cookie, name: 'wide', domain: '.lab.localhost' },
      { ...cookie, name: '__Host-auth', domain: 'shop.lab.localhost' },
      { ...cookie, name: 'far', domain: 'shoplab.localhost' },
    ]
    const sentNames = (host: string) => sentTo(kept, host).map(c => `${c.name}@${c.domain}`)
    expect(sentNames('shop.lab.localhost')).toEqual(['wide@.lab.localhost', '__Host-auth@shop.lab.localhost'])
    expect(sentNames('LAB.localhost')).toEqual(['__Host-auth@lab.localhost', 'wide@.lab.localhost'])
    expect(sentNames('elsewhere.localhost')).toEqual([])

    const sent = (url: string, setCookies: string[], cookieNames: string[] = []) =>
      ({ url, site: 'none', cookieNames, authorization: '', cookie: '', status: 200, setCookies })
    expect(setCookieFacts([
      sent('http://lab.localhost:1/api/auth/login?made=up', ['__Host-auth=v; Path=/', 'wide=v; Domain=lab.localhost']),
      sent('http://shop.lab.localhost:2/', ['=v', 'w=v; domain=lab.localhost']),
      sent('http://elsewhere.localhost/', ['z=v; Domain=localhost']),
    ], { cloud: 'lab.localhost', address: 'shop.lab.localhost' })).toEqual({
      cloud_n: 2, address_n: 2, unreadable: 1,
      with_domain: [{ from: 'lab.localhost', path: '/api/auth/login', name: 'wide' }, { from: 'shop.lab.localhost', path: '/', name: 'w' }],
    })
    expect(probeOf(null)).toEqual({ sent: false, site: '', cookie: false, plain: false, status: null })
    expect(probeOf(sent('http://lab.localhost/', [], ['auth', 'other'])))
      .toEqual({ sent: true, site: 'none', cookie: false, plain: true, status: 200 })
  })

  test('from a page of the address, the cloud gets same-site requests with its Lax cookie, and a direct one', async ({ browser }) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    const wire = await watchWire(context, page)
    walk = { context, page, wire }
    await page.goto(`${CLOUD}/`)
    const signedIn = await page.evaluate(() => fetch('/api/auth/login', { method: 'POST', credentials: 'include' })
      .then(r => r.status, () => 0))
    expect(signedIn, 'the stand-in cloud signs in by a fetch from its own page').toBe(200)
    await page.goto(`${CLOUD}/go`)
    await page.goto(`${ADDR}/`)

    const fetched = await fetchFrom(page, wire, ME)
    const navigated = await navigateFrom(page, wire, ME)
    await page.goto(`${ADDR}/`)
    const baseline = await openDirect(page, wire, ME)
    sameSite = { fetch: fetched, nav: navigated, baseline }
    expect(sameSite).toEqual({
      fetch: { sent: true, site: 'same-site', cookie: true, plain: false, status: 401 },
      nav: { sent: true, site: 'same-site', cookie: true, plain: false, status: 401 },
      baseline: { sent: true, site: 'none', cookie: true, plain: false, status: 200 },
    })
  })

  test('the wire reads every Set-Cookie: of a sign-in by fetch, of a redirect\'s own hop, a Domain from the address', () => {
    const requests = walked().wire.requests()
    const login = requests.find(r => r.url === `${CLOUD}/api/auth/login`)
    expect(login?.setCookies.map(v => setCookieFact(v))).toEqual([
      { name: '__Host-auth', domain: false, secure: true, http_only: true, path: '/', same_site: 'lax' },
      { name: '__Host-refresh', domain: false, secure: true, http_only: true, path: '/', same_site: 'strict' },
    ])
    const go = requests.findIndex(r => r.url === `${CLOUD}/go`)
    const after = requests.slice(go + 1).find(r => r.url === `${CLOUD}/`)
    expect([requests[go]?.status, requests[go]?.setCookies.map(v => setCookieFact(v)?.name), after?.status])
      .toEqual([302, ['__Host-hop'], 200])
    expect(setCookieFacts(requests, { cloud: 'lab.localhost', address: 'shop.lab.localhost' })).toEqual({
      cloud_n: 3, address_n: 4, unreadable: 0,
      with_domain: [{ from: 'shop.lab.localhost', path: '/', name: 'wide' }, { from: 'shop.lab.localhost', path: '/', name: 'wide' }],
    })
  })

  test('a page of the address writes cookies for the shared domain: a plain auth is kept and sent, a __Host-auth is not kept', async ({ browser }) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    const wire = await watchWire(context, page)
    await page.goto(`${ADDR}/`)
    const { D } = siteOf(new URL(CLOUD).hostname, new URL(ADDR).hostname)
    await plantCookie(page, 'auth', TOKEN, D)
    await plantCookie(page, '__Host-auth', TOKEN, D)
    const jar = await context.cookies([CLOUD, ADDR])
    plant = plantOf(jar, D, await openDirect(page, wire, ME))
    await wire.stop()
    await context.close()
    expect(plant).toEqual({
      tried: true, plain_in_jar: true, plain_domain: '.lab.localhost', prefixed_in_jar: false,
      sent: { sent: true, site: 'none', cookie: false, plain: true, status: 401 },
    })
  })

  test('the facts object holds the walk\'s facts and none of its values', async () => {
    const { context, wire, sameSite: same } = walked()
    if (!plant) throw new Error('the plant did not run')
    const hosts = { cloud: new URL(CLOUD).hostname, address: new URL(ADDR).hostname }
    const requests = wire.requests()
    const toAddress = requests.filter(r => new URL(r.url).hostname === hosts.address)
    const cloudSecrets = [TOKEN, REFRESH]
    const parts = {
      where: { cloud_host: hosts.cloud, address_host: hosts.address, ...siteOf(hosts.cloud, hosts.address) },
      set_cookie: setCookieFacts(requests, hosts),
      ...jarFacts(await context.cookies([CLOUD, ADDR]), [hosts.cloud, hosts.address]),
      tokens: {
        cloud_known: cloudSecrets.length, address_values: 0, in_address_values: 0,
        address_requests: toAddress.length,
        in_address_requests: holding(toAddress.flatMap(r => [r.authorization, r.cookie]), cloudSecrets),
        address_token_shaped: 0, address_valid_on_cloud: 0,
      },
      same_site: same,
      idp: { completed: false, me_status: null },
      plant,
      reached: 'end',
      unasked: 'made-up-unasked',
    }
    const facts = buildFacts(parts)
    const keys = (o: object) => Object.keys(o).join(' ')
    expect([keys(facts), keys(facts.where), keys(facts.set_cookie), keys(facts.tokens), keys(facts.same_site), keys(facts.idp), keys(facts.plant)]).toEqual([
      'ver where set_cookie jar plain_session_names tokens same_site idp plant reached',
      'cloud_host address_host site D',
      'cloud_n address_n unreadable with_domain',
      'cloud_known address_values in_address_values address_requests in_address_requests address_token_shaped address_valid_on_cloud',
      'fetch nav baseline',
      'completed me_status',
      'tried plain_in_jar plain_domain prefixed_in_jar sent',
    ])
    expect(facts.where).toEqual({ cloud_host: 'lab.localhost', address_host: 'shop.lab.localhost', site: 'under', D: 'lab.localhost' })
    expect([facts.plain_session_names, facts.tokens.in_address_requests]).toEqual([[], 0])
    const secrets = [...cloudSecrets, 'made-up-shop', 'made-up-wide', 'made-up-hop']
    expect(leakIn(JSON.stringify(facts), secrets)).toBe('')
    expect(leakIn(JSON.stringify({ ...facts, reached: SHAPED }), secrets)).toBe('the shape of a token')
    expect(leakIn(JSON.stringify({ ...facts, reached: TOKEN }), secrets)).toBe('a value')
  })
}
if (!node.supervisor) test.describe.serial('the recorder and its rules, on two stand-in hosts of one site', standIns)

/**
 * The journey, on a lane. The person opens the org's address and signs in there with "Sign in with LGR",
 * through the cloud's sign-in and consent pages and back. The facts are taken on the way: what the cloud
 * holds for the person, what the address holds afterwards and whether any of it is the cloud's, what a
 * page of the address gets the browser to send to the cloud, and, in a second browser, whether a page of
 * the address can write a cookie that the cloud's host receives. They are written to
 * `cookie-domain-facts.json`, and only once no value of the run is in the text.
 */
test.describe('the org\'s address and the cloud, as a browser keeps and sends their cookies', () => {
  test.skip(!node.cloudUrl, NO_STACK)
  test.skip(!node.supervisor || !node.addressUrl || !node.idpTrusted,
    'needs a lane: a real supervisor\'s tunnel and mirror, the org\'s address, a trusted sign-in (E2E_NODE_SUPERVISOR, E2E_NODE_ADDRESS_URL, E2E_NODE_IDP_TRUSTED)')

  test('signed in at the org\'s address through the cloud, what the browser kept and sent is written down', async ({ browser, context, page }, testInfo) => {
    test.setTimeout(300_000)
    const cloudOrigin = new URL(node.cloudUrl).origin
    const address = new URL(node.addressUrl).origin
    const hosts = { cloud: new URL(cloudOrigin).hostname, address: new URL(address).hostname }
    const where = { cloud_host: hosts.cloud, address_host: hosts.address, ...siteOf(hosts.cloud, hosts.address) }
    const ME = `${cloudOrigin}/api/auth/me`
    const wire = await watchWire(context, page)
    const toAddress = () => wire.requests().filter(r => new URL(r.url).hostname === hosts.address)

    const signedIn = await test.step('the address\'s sign-in, Sign in with LGR, the cloud\'s sign-in, to its consent page', async () => {
      await serverToCloudConsent(page, node.homed, node.addressUrl)
      const token = await page.evaluate(() => sessionStorage.getItem('lgr_token') || localStorage.getItem('lgr_token') || '')
      const held = sentTo(await context.cookies(), hosts.cloud).filter(c => c.name === '__Host-auth' || c.name === '__Host-refresh')
      return { token, secrets: [token, ...held.map(c => c.value)].filter(Boolean) }
    })

    const idp = await test.step('Continue: back at the address, past its sign-in pages, the org switcher shown', async () => {
      await page.locator('[data-test="idp-continue"]').click()
      await page.waitForURL(u => u.origin === address && !u.pathname.startsWith('/auth/'), { timeout: 60_000 })
      await expect(page.getByTestId('org-switcher')).toBeVisible({ timeout: 15_000 })
      const me_status = await page.evaluate(() => {
        const token = sessionStorage.getItem('lgr_token') || localStorage.getItem('lgr_token') || ''
        return fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }).then(r => r.status, () => 0)
      })
      return { completed: true, me_status }
    })

    const held = await test.step('what the address holds, and whether any of it is the cloud\'s', async () => {
      const stored = await page.evaluate(() => [localStorage, sessionStorage]
        .flatMap(s => Array.from({ length: s.length }, (_, i) => s.getItem(s.key(i) ?? '') ?? '')))
      const values = [...stored, ...sentTo(await context.cookies(), hosts.address).map(c => c.value)]
      const shaped = [...new Set(values.flatMap(v => tokensIn(v)))]
      let valid = 0
      for (const piece of shaped) if ((await cloud('/api/auth/me', { token: piece })).status === 200) valid++
      const requests = toAddress().map(r => `${r.authorization}\n${r.cookie}`)
      const tokens = {
        cloud_known: signedIn.secrets.length,
        address_values: values.length,
        in_address_values: holding(values, signedIn.secrets),
        address_requests: requests.length,
        in_address_requests: holding(requests, signedIn.secrets),
        address_token_shaped: shaped.length,
        address_valid_on_cloud: valid,
      }
      return { values, tokens }
    })

    const same_site = await test.step('from the address\'s page, the cloud\'s session: a fetch, the page\'s own navigation, a direct one', async () => {
      const fetched = await fetchFrom(page, wire, ME)
      const nav = await navigateFrom(page, wire, ME)
      await page.goto(node.addressUrl, { waitUntil: 'domcontentloaded' })
      return { fetch: fetched, nav, baseline: await openDirect(page, wire, ME) }
    })

    const jar = await context.cookies([cloudOrigin, address])
    const set_cookie = setCookieFacts(wire.requests(), hosts)

    const planted = await test.step('in a second browser, a page of the address writes cookies for the domain the hosts share', async () => {
      const second = await browser.newContext({ ignoreHTTPSErrors: true })
      const tab = await second.newPage()
      const secondWire = await watchWire(second, tab)
      await tab.goto(node.addressUrl, { waitUntil: 'domcontentloaded' })
      if (where.D) {
        await plantCookie(tab, 'auth', signedIn.token, where.D)
        await plantCookie(tab, '__Host-auth', signedIn.token, where.D)
      }
      const kept = await second.cookies([cloudOrigin, address])
      const sent = await openDirect(tab, secondWire, ME)
      await secondWire.stop()
      await second.close()
      return { plant: plantOf(kept, where.D, sent), kept }
    })

    await test.step('the facts, written once no value of the run is in them', async () => {
      const facts = buildFacts({
        where, set_cookie, ...jarFacts(jar, [hosts.cloud, hosts.address]), tokens: held.tokens, same_site, idp,
        plant: planted.plant, reached: 'end',
      })
      const text = JSON.stringify(facts, null, 2)
      const cookieValues = [...jar, ...planted.kept].map(c => c.value)
      const seen = [...held.values, ...signedIn.secrets, ...cookieValues, ...wire.requests().flatMap(r => [r.authorization, r.cookie, ...r.setCookies])]
      const secrets = [...signedIn.secrets, ...cookieValues, ...new Set(seen.flatMap(v => tokensIn(v))), node.homed.password]
      expect(leakIn(text, secrets), 'the facts hold no value of the run').toBe('')
      writeFileSync(testInfo.outputPath('cookie-domain-facts.json'), text)
    })
    await wire.stop()
  })
})
