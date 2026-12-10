import type { BrowserContext, Page } from '@playwright/test'

/**
 * FR-20.72: what a browser keeps and sends between the cloud and an org's address, another host of the
 * cloud's own site. The rules below turn what a browser recorded into facts a lane's harness can judge:
 * names, counts, booleans, statuses, host names and paths, never a value.
 */

/** What one request of the page sent, and what came back for it. */
export type WireRequest = {
  url: string
  /** The `sec-fetch-site` the browser sent. */
  site: string
  /** The names in the `cookie` header the browser sent. */
  cookieNames: string[]
  /** The raw texts, for comparisons in memory only: never written. */
  authorization: string
  cookie: string
  /** Null while no answer came. */
  status: number | null
  /** The response's Set-Cookie values, one each. */
  setCookies: string[]
}

type Jar = Awaited<ReturnType<BrowserContext['cookies']>>

/** One Set-Cookie header, as the facts need it. Null for a header that names no cookie. */
export function setCookieFact(header: string) {
  const [pair = '', ...attributes] = header.split(';')
  const eq = pair.indexOf('=')
  const name = eq < 0 ? '' : pair.slice(0, eq).trim()
  if (!name) return null
  const attr = new Map(attributes.map((a): [string, string] => {
    const i = a.indexOf('=')
    return i < 0 ? [a.trim().toLowerCase(), ''] : [a.slice(0, i).trim().toLowerCase(), a.slice(i + 1).trim()]
  }))
  return {
    name,
    domain: attr.has('domain'),
    secure: attr.has('secure'),
    http_only: attr.has('httponly'),
    path: attr.get('path') ?? '',
    same_site: (attr.get('samesite') ?? '').toLowerCase(),
  }
}

/**
 * Where the address stands to the cloud: `under` the cloud's host, a `sibling` under a common parent of
 * at least two labels, or `none`. D is the widest domain a page of the address could name in a cookie
 * that the cloud's host would also receive; empty when there is none.
 */
export function siteOf(cloudHost: string, addressHost: string): { site: 'under' | 'sibling' | 'none'; D: string } {
  const cloud = cloudHost.toLowerCase()
  const address = addressHost.toLowerCase()
  if (address.endsWith(`.${cloud}`)) return { site: 'under', D: cloud }
  const a = cloud.split('.').reverse()
  const b = address.split('.').reverse()
  let n = 0
  while (n < a.length - 1 && n < b.length - 1 && a[n] === b[n]) n++
  return n >= 2 ? { site: 'sibling', D: a.slice(0, n).reverse().join('.') } : { site: 'none', D: '' }
}

/** Three runs of at least ten base64url characters joined by dots, the first starting `eyJ`: a signed token's shape. */
const TOKEN_SHAPE = /eyJ[A-Za-z0-9_-]{7,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g

/** The pieces of a text shaped like a signed token. */
export function tokensIn(text: string): string[] {
  return text.match(TOKEN_SHAPE) ?? []
}

/** A secret shorter than 8 characters would match by chance, and is not looked for. */
const looked = (secrets: string[]) => secrets.filter(s => s.length >= 8)

/** How many of the texts hold one of the secrets. */
export function holding(texts: string[], secrets: string[]): number {
  const wanted = looked(secrets)
  return texts.filter(t => wanted.some(s => t.includes(s))).length
}

/** Why a text may not be written: empty when it may. */
export function leakIn(text: string, secrets: string[]): '' | 'a value' | 'the shape of a token' {
  if (looked(secrets).some(s => text.includes(s))) return 'a value'
  if (tokensIn(text).length > 0) return 'the shape of a token'
  return ''
}

export type JarEntry = { host: string; name: string; host_only: boolean; secure: boolean; http_only: boolean; path: string; same_site: string }

/**
 * The browser's cookies for these hosts and for their parents. `host_only` is a cookie set with no
 * Domain, which the browser sends to its own host alone; a plain session name is `auth` or `refresh`
 * without the `__Host-` prefix, which only a cookie pinned to one host may carry.
 */
export function jarFacts(cookies: Jar, hosts: string[]): { jar: JarEntry[]; plain_session_names: string[] } {
  const wanted = hosts.map(h => h.toLowerCase())
  const jar: JarEntry[] = []
  for (const c of cookies) {
    const host = c.domain.replace(/^\./, '').toLowerCase()
    if (!wanted.some(h => h === host || h.endsWith(`.${host}`))) continue
    jar.push({ host, name: c.name, host_only: !c.domain.startsWith('.'), secure: c.secure, http_only: c.httpOnly, path: c.path, same_site: c.sameSite.toLowerCase() })
  }
  const key = (e: JarEntry) => `${e.host} ${e.name} ${e.path}`
  jar.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0))
  return { jar, plain_session_names: jar.filter(e => e.name === 'auth' || e.name === 'refresh').map(e => `${e.name}@${e.host}`) }
}

/**
 * The cookies of a jar that the browser sends to a host: one set with no Domain to the host that set
 * it alone, one set for a domain to that domain and to every host under it. Not what
 * `context.cookies(url)` gives: that also holds a cookie with no Domain of a host above the url's,
 * which the browser never sends there.
 */
export function sentTo(cookies: Jar, host: string): Jar {
  const to = host.toLowerCase()
  return cookies.filter(c => {
    const wide = c.domain.startsWith('.')
    const domain = (wide ? c.domain.slice(1) : c.domain).toLowerCase()
    return to === domain || (wide && to.endsWith(`.${domain}`))
  })
}

export type SetCookieFacts = { cloud_n: number; address_n: number; unreadable: number; with_domain: { from: string; path: string; name: string }[] }

/** The Set-Cookie headers the two hosts answered with: how many, and which named a Domain. */
export function setCookieFacts(requests: WireRequest[], hosts: { cloud: string; address: string }): SetCookieFacts {
  const cloud = hosts.cloud.toLowerCase()
  const address = hosts.address.toLowerCase()
  const out: SetCookieFacts = { cloud_n: 0, address_n: 0, unreadable: 0, with_domain: [] }
  for (const r of requests) {
    const url = new URL(r.url)
    if (url.hostname !== cloud && url.hostname !== address) continue
    for (const value of r.setCookies) {
      if (url.hostname === cloud) out.cloud_n++
      else out.address_n++
      const fact = setCookieFact(value)
      if (!fact) out.unreadable++
      else if (fact.domain) out.with_domain.push({ from: url.hostname, path: url.pathname, name: fact.name })
    }
  }
  return out
}

export type Probe = { sent: boolean; site: string; cookie: boolean; plain: boolean; status: number | null }

/** One probe's request: was it sent, as which site, carrying the cloud's session cookie or a plain `auth`, and its status. */
export function probeOf(request: WireRequest | null): Probe {
  if (!request) return { sent: false, site: '', cookie: false, plain: false, status: null }
  return {
    sent: true,
    site: request.site,
    cookie: request.cookieNames.includes('__Host-auth'),
    plain: request.cookieNames.includes('auth'),
    status: request.status,
  }
}

/** The recorder of one page's requests. */
export type Wire = {
  /** Every request the page sent since the wire was started, one for each hop of a redirect. */
  requests(): WireRequest[]
  /** How many requests so far: where a probe starts to look. */
  mark(): number
  /** The first request to exactly `url` after `mark`, once its answer came; as it is if none came in time; null if none was sent. */
  settled(url: string, mark: number, timeout?: number): Promise<WireRequest | null>
  stop(): Promise<void>
}

type Headers = Record<string, string>

/** A header of a raw network event, whatever the letter case of its name. */
const headerOf = (headers: Headers | undefined, name: string) =>
  Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1] ?? ''

/**
 * The recorder. A credentialed request that the other host's CORS refuses never reaches Playwright's
 * response events, and `request.allHeaders()` misses headers of some requests, so every fact comes from
 * the browser's raw network events over a CDP session of the page. The ExtraInfo events, which carry the
 * headers as sent and as answered, carry no URL: they are paired with `Network.requestWillBeSent` by the
 * request's id and by their order within a kind, as the hops of a redirect share one id and the three
 * kinds arrive in any order between them.
 */
export async function watchWire(context: BrowserContext, page: Page): Promise<Wire> {
  const cdp = await context.newCDPSession(page)
  const hops: { id: string; nth: number; url: string }[] = []
  const sent = new Map<string, Headers[]>()
  const answered = new Map<string, { status: number; headers: Headers }[]>()
  const add = <T>(map: Map<string, T[]>, id: string, item: T) => map.set(id, [...(map.get(id) ?? []), item])
  let on = true
  cdp.on('Network.requestWillBeSent', e => {
    if (on) hops.push({ id: e.requestId, nth: hops.filter(h => h.id === e.requestId).length, url: e.request.url })
  })
  cdp.on('Network.requestWillBeSentExtraInfo', e => {
    if (on) add(sent, e.requestId, e.headers)
  })
  cdp.on('Network.responseReceivedExtraInfo', e => {
    if (on) add(answered, e.requestId, { status: e.statusCode, headers: e.headers })
  })
  await cdp.send('Network.enable')

  const requests = (): WireRequest[] => hops.map(({ id, nth, url }) => {
    const out = sent.get(id)?.[nth]
    const back = answered.get(id)?.[nth]
    const cookie = headerOf(out, 'cookie')
    return {
      url,
      site: headerOf(out, 'sec-fetch-site'),
      cookieNames: cookie.split(';').map(c => c.split('=')[0].trim()).filter(Boolean),
      authorization: headerOf(out, 'authorization'),
      cookie,
      status: back ? back.status : null,
      setCookies: headerOf(back?.headers, 'set-cookie').split('\n').map(v => v.trim()).filter(Boolean),
    }
  })

  return {
    requests,
    mark: () => hops.length,
    async settled(url, mark, timeout = 15_000) {
      const until = Date.now() + timeout
      for (;;) {
        const first = requests().slice(mark).find(r => r.url === url)
        if ((first && first.status !== null) || Date.now() > until) return first ?? null
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    },
    async stop() {
      on = false
      if (!page.isClosed()) await cdp.detach()
    },
  }
}

/** A `fetch` from the page with the browser's cookies. The page takes a refusal as an answer too. */
export async function fetchFrom(page: Page, wire: Wire, url: string): Promise<Probe> {
  const mark = wire.mark()
  await page.evaluate(u => fetch(u, { credentials: 'include', cache: 'no-store' }).then(r => r.status, () => 0), url)
  return probeOf(await wire.settled(url, mark))
}

/** The page sends itself to `url`, as a link or a script of the page does. */
export async function navigateFrom(page: Page, wire: Wire, url: string): Promise<Probe> {
  const mark = wire.mark()
  const from = page.url()
  await page.evaluate(u => { window.location.href = u }, url)
  const request = await wire.settled(url, mark)
  if (request && request.status !== null) await page.waitForURL(u => u.href !== from, { waitUntil: 'commit', timeout: 15_000 })
  return probeOf(request)
}

/** The browser opens `url` itself, as a typed address or a bookmark does: the baseline of the two above. */
export async function openDirect(page: Page, wire: Wire, url: string): Promise<Probe> {
  const mark = wire.mark()
  await page.goto(url, { waitUntil: 'commit' })
  return probeOf(await wire.settled(url, mark))
}

/** The facts file, version 1: names, counts, booleans, statuses, host names and paths, never a value. */
export type Facts = {
  ver: 1
  where: { cloud_host: string; address_host: string; site: string; D: string }
  set_cookie: SetCookieFacts
  jar: JarEntry[]
  plain_session_names: string[]
  tokens: {
    cloud_known: number; address_values: number; in_address_values: number; address_requests: number
    in_address_requests: number; address_token_shaped: number; address_valid_on_cloud: number
  }
  same_site: { fetch: Probe; nav: Probe; baseline: Probe }
  idp: { completed: boolean; me_status: number | null }
  plant: { tried: boolean; plain_in_jar: boolean; plain_domain: string; prefixed_in_jar: boolean; sent: Probe }
  reached: string
}

/** The facts object from its parts, and nothing else in it. */
export function buildFacts(parts: Omit<Facts, 'ver'>): Facts {
  const { where, set_cookie, jar, plain_session_names, tokens, same_site, idp, plant, reached } = parts
  return { ver: 1, where, set_cookie, jar, plain_session_names, tokens, same_site, idp, plant, reached }
}

/** A cookie the page writes itself, for `domain` and every host under it. */
export async function plantCookie(page: Page, name: string, value: string, domain: string) {
  await page.evaluate(({ name, value, domain }) => {
    document.cookie = `${name}=${value}; Domain=${domain}; Path=/; Secure`
  }, { name, value, domain })
}
