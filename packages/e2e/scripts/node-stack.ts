/**
 * FR-20 Part F.3, the e2e `node` project: a cloud and a shop server of its own, as the org's people
 * use them, and Playwright's `node` project run against the two.
 *
 *   bun run build                                   # the web app both serve
 *   bun packages/e2e/scripts/node-stack.ts [playwright args]
 *
 * - **The cloud** is the API in its global role (`tests/src/two-node/harness.ts#startNode`) behind
 *   the harness's TLS front with a per-run CA, as lgrai.app is reached over HTTPS. It holds two
 *   synthetic field-test orgs (`scripts/seed-fieldtest.ts`, preset `small`), seeded through the
 *   product's own paths: the one the journeys move (`E2E_ORG_SLUG`), and the one that lives on the
 *   server when they start (`E2E_HOMED_ORG_SLUG`).
 * - **The server** is the API in its master role on its own replica set, registered for both orgs at
 *   Full with a code each org's admin minted, as `lgr-server register --code` does it. The second
 *   org's admin sets a local password for it, and the org is moved there through the API (FR-20.79)
 *   before Playwright starts: the cloud says it lives on the server, or nothing runs.
 * - **The supervisor is a stand-in.** It does what `lgr-server` does for the API and nothing more: it
 *   keeps `state/node-token.json` fresh (an assertion by the server's key, its seal key as a claim),
 *   and holds the two uplink sockets with a health frame, so lgrai.app sees the server live, and hands
 *   the server's API an ask lgrai.app says down them (FR-20.153); no update helper takes one. It
 *   carries no mirror pages and no tunnel: a journey that needs those says so and skips here
 *   (`E2E_NODE_SUPERVISOR`); the field lanes run it against a real `lgr-server`. While the cut file
 *   exists (`E2E_NODE_CUT_FILE`), it holds no socket, and the cloud sees the server offline.
 * - **The EU VAT service is a stand-in too** (`tests/helpers/vat-stand-in.ts`, `E2E_NODE_VAT_URL`): only
 *   the cloud gets its address and a made-up key, as only lgrai.app holds the service's key. The server
 *   has neither and asks the cloud, which it does at Full only: the supervisor's status file says so.
 * - **The server's LAN, as a person in the shop opens it** (`E2E_NODE_MASTER_URL`): HTTPS with the
 *   run's CA, every request stamped as the supervisor's LAN ingress stamps it (`ingress.rs#stamp`),
 *   with the credential of a till paired to the org that lives there, as the desktop's proxy adds it.
 *   The API answers nothing else on its LAN (FR-20.32).
 *
 * Playwright gets the two addresses and the names the cells select by (`E2E_NODE_*`, `E2E_ORG_SLUG`,
 * `E2E_HOMED_*`: the contract is `tests/helpers/node.ts`), and trusts the run's CA through
 * `NODE_EXTRA_CA_CERTS`. The exit code is Playwright's, and
 * everything stops whatever it says. ⚠ Loopback only: every listener here is on 127.0.0.1.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { startNode, type Node } from '../../tests/src/two-node/harness'
import { makeTestCa, type TestCa } from '../../tests/src/two-node/tls-front'
import { makeNodeStub, nodeEnrollBody } from '../../tests/src/helpers/node-stub'
import { enrollBody, makeDesktopStub } from '../../tests/src/helpers/desktop-stub'
import { VAT_STAND_IN } from '../tests/helpers/vat-stand-in'

const ROOT = join(import.meta.dir, '..', '..', '..')
/** A field-test slug: the only kind `seed-fieldtest.ts` writes. */
const SLUG = `lgr-fieldtest-e2e${Date.now().toString(36)}`
const EMAIL = `admin@${SLUG}.invalid`
const PASSWORD = `fx-${randomBytes(12).toString('hex')}`
/** The second org, moved to the server by this script before the journeys start. */
const HOMED_SLUG = `lgr-fieldtest-e2h${Date.now().toString(36)}`
const HOMED_EMAIL = `admin@${HOMED_SLUG}.invalid`
const HOMED_PASSWORD = `fx-${randomBytes(12).toString('hex')}`
/** Its admin's local password for the server (FR-20.40): 12 characters at least, never the cloud one. */
const HOMED_LOCAL_PASSWORD = `lp-${randomBytes(12).toString('hex')}`
const NODE_NAME = 'E2E shop server'
/** What the server says it runs: a release past every minimum lgrai.app holds a move to. */
const APP_VERSION = '0.1.99'
const BEFORE_VERSION = '0.1.98'
const SUPTO = String(JSON.parse(readFileSync(join(ROOT, 'packages', 'config', 'src', 'supto.json'), 'utf8')).version)

const scratch = mkdtempSync(join(tmpdir(), 'lgr-e2e-node-'))
const STATE = join(scratch, 'state')
const CONTROL_SOCKET = join(scratch, 'api.sock')
const TOKEN_FILE = join(STATE, 'node-token.json')
const SEAL_PUB_FILE = join(STATE, 'seal.pub')
const CA_FILE = join(scratch, 'ca', 'ca.crt')
/** The cut (`E2E_NODE_CUT_FILE`): while it exists the stand-in supervisor holds no socket to the cloud. */
const CUT_FILE = join(STATE, 'cut')
/**
 * Everything the cloud prints, as it arrives (`E2E_NODE_CLOUD_LOG`): with no mail key it logs the links
 * it would have mailed, and `node-invite` reads a newcomer's activation link there.
 */
const CLOUD_LOG = join(STATE, 'cloud.log')
/** What the supervisor stamps on every request it passes to the server's API (FR-20.32). */
const FRONT_SECRET = randomBytes(36).toString('base64url')

type Pipe = { target: string; headers: Record<string, string>; up?: WebSocket; queue: (string | Buffer)[] }

/**
 * HTTPS as a browser meets it: TLS with the run's CA, requests and WebSockets passed to the plain API
 * behind it. Unlike the harness's `tlsFront` (made for the uplink, whose client is Bun), a body is
 * asked for plain and passed on without its encoding headers: Bun hands a fetched body over DECODED,
 * and a browser told it is still gzip cannot start the app.
 *
 * With `stamps` it is the server's LAN ingress (`packages/server/src/ingress.rs#stamp`): whatever
 * `x-lgr-*` the client sent is dropped, and the stamps are added to every request, upgrades included.
 */
function httpsFront(target: string, tls: TestCa, stamps?: () => Promise<Record<string, string>>) {
  return Bun.serve<Pipe>({
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: tls.cert, key: tls.key },
    async fetch(req, server) {
      const url = new URL(req.url)
      const headers = new Headers()
      req.headers.forEach((v, k) => { if (!(stamps && k.toLowerCase().startsWith('x-lgr-'))) headers.set(k, v) })
      if (stamps) for (const [k, v] of Object.entries(await stamps())) headers.set(k, v)
      headers.set('x-forwarded-proto', 'https')
      headers.set('accept-encoding', 'identity')
      if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const h: Record<string, string> = {}
        headers.forEach((v, k) => { if (!['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions'].includes(k)) h[k] = v })
        return server.upgrade(req, { data: { target: `${target.replace(/^http/, 'ws')}${url.pathname}${url.search}`, headers: h, queue: [] } })
          ? undefined
          : new Response('upgrade refused', { status: 400 })
      }
      const res = await fetch(`${target}${url.pathname}${url.search}`, {
        method: req.method, headers, redirect: 'manual',
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      })
      const out = new Headers(res.headers)
      out.delete('content-encoding')
      out.delete('content-length')
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
    },
    websocket: {
      open(ws) {
        const up = new WebSocket(ws.data.target, { headers: ws.data.headers } as any)
        ws.data.up = up
        up.binaryType = 'nodebuffer' as any
        up.onopen = () => { for (const m of ws.data.queue.splice(0)) up.send(m) }
        up.onmessage = (e) => { ws.send(e.data as any) }
        up.onclose = (e) => { ws.close(e.code === 1005 ? 1000 : e.code, e.reason) }
        up.onerror = () => { ws.close(1011, 'upstream error') }
      },
      message(ws, m) {
        const up = ws.data.up
        if (up?.readyState === WebSocket.OPEN) up.send(m as any)
        else ws.data.queue.push(m as any)
      },
      close(ws) { ws.data.up?.close() },
    },
  })
}

let cloud: Node | undefined
let master: Node | undefined
let front: ReturnType<typeof Bun.serve> | undefined
/** The server's LAN front, for a browser in the shop. */
let lan: ReturnType<typeof Bun.serve> | undefined
/** The stand-in for the EU VAT service (B37). */
let vat: ReturnType<typeof Bun.serve> | undefined
let playwright: ReturnType<typeof Bun.spawn> | undefined
const timers: Array<ReturnType<typeof setInterval>> = []
const sockets: WebSocket[] = []
let stopping = false

/** `check` once a second until it holds; after `ms`, fail with what `why` says. */
async function until(check: () => Promise<boolean>, ms: number, why: () => string) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(why())
    await Bun.sleep(1000)
  }
}

async function stopAll() {
  stopping = true
  for (const t of timers) clearInterval(t)
  for (const s of sockets) s.close()
  playwright?.kill()
  front?.stop(true)
  lan?.stop(true)
  vat?.stop(true)
  await Promise.all([master?.stop().catch(() => {}), cloud?.stop().catch(() => {})])
  rmSync(scratch, { recursive: true, force: true })
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void stopAll().then(() => process.exit(1)) })

try {
  mkdirSync(STATE, { recursive: true })
  const ca = makeTestCa(join(scratch, 'ca'))
  // B37: the EU VAT service, as only the cloud calls it. A stand-in on loopback that knows the made-up
  // numbers of `helpers/vat-stand-in.ts` and keeps each call for the journeys to count; the cloud gets its
  // address and a made-up key, the server neither (below). And the supervisor's status beside the token
  // file, as `lgr-server` writes it: the link at Full, which the server reads before it asks the cloud.
  const vatKey = `e2e-vat-${randomBytes(12).toString('hex')}`
  const vatAsked: Array<{ id: string; keyed: boolean }> = []
  vat = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/calls') return Response.json(vatAsked)
      if (req.method !== 'POST' || path !== '/v1/verify') return new Response('not here', { status: 404 })
      const id = String(((await req.json()) as { id?: unknown }).id ?? '')
      vatAsked.push({ id, keyed: req.headers.get('x-api-key') === vatKey })
      if (id === VAT_STAND_IN.failing) return Response.json({ success: false, message: 'the stand-in fails' }, { status: 500 })
      if (id !== VAT_STAND_IN.known) return Response.json({ success: false, message: 'Not found' })
      const c = VAT_STAND_IN.company
      return Response.json({
        success: true,
        data: {
          entity: {
            names: [{ kind: 'legal', value: c.name }],
            addresses: [{ kind: 'legal', components: { street: c.street, locality: c.city, postcode: c.postalCode, countryCode: c.country } }],
          },
          process: { output: { outcome: 'confirmed' } },
        },
      })
    },
  })
  const VAT_URL = `http://127.0.0.1:${vat.port}`
  // FR-20.153: the way back as `way_back_page.rs#said` says it, in the status file and up the link.
  const goBack = { from: APP_VERSION, to: BEFORE_VERSION, by: 'restart', confirmedAt: new Date().toISOString(), refused: null, goingBack: null, last: null, returned: null, waysBack: 0, asksTaken: [] }
  const writeSupervisorStatus = () => writeFileSync(join(STATE, 'status.json'), JSON.stringify({
    registration: { linkLevel: 'full' }, goBack, writtenAt: new Date().toISOString(),
  }))
  writeSupervisorStatus()
  timers.push(setInterval(writeSupervisorStatus, 20_000))

  // ⚠ The cloud alone runs outside production: only there does a cloud with no mail key log the links it
  // would have mailed (`auth.service.ts`), and `node-invite` opens a newcomer's activation link from that
  // log. What else differs on it: swagger is served, CORS admits the local dev ports, and a key left unset
  // (personal data, licence and IdP signing) takes its development stand-in. `test`, not `development`,
  // keeps the log one JSON object a line. The server stays in production.
  cloud = await startNode('global', scratch, {
    logFile: CLOUD_LOG,
    env: { NODE_ENV: 'test', VERIFYVAT_TOKEN: vatKey, VERIFYVAT_URL: `${VAT_URL}/v1/verify` },
  })
  front = httpsFront(cloud.url, ca)
  const CLOUD_URL = `https://127.0.0.1:${front.port}`
  /** As the server calls the cloud: through the front, trusting the run's CA. */
  const toCloud = async (path: string, body?: unknown, token?: string, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`${CLOUD_URL}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      tls: { ca: ca.ca },
    } as any)
    const json: any = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${JSON.stringify(json).slice(0, 300)}`)
    return json
  }

  // The orgs: synthetic field-test orgs, through the product's own paths (database, then API), side by
  // side. Each with a seed of its own: the generator's ids follow the seed, and two orgs share a database.
  const seedOrg = async (slug: string, seed: number, password: string) => {
    const run = Bun.spawn(['bun', 'scripts/seed-fieldtest.ts', '--org', slug, '--seed', String(seed), '--preset', 'small', '--server', cloud!.url, '--execute'], {
      cwd: ROOT,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, MONGODB_URI: cloud!.mongoUri, FIELDTEST_ADMIN_PASSWORD: password },
    })
    if ((await run.exited) !== 0) throw new Error(`the field-test org ${slug} was not seeded`)
    const signedIn = await toCloud('/api/auth/login', { orgSlug: slug, username: 'admin', password })
    const orgId = String(signedIn.org?.id ?? '')
    if (!orgId) throw new Error(`${slug}'s admin did not sign in: ${JSON.stringify(signedIn).slice(0, 300)}`)
    return { orgId, token: String(signedIn.token) }
  }
  const [admin, homed] = await Promise.all([seedOrg(SLUG, 1, PASSWORD), seedOrg(HOMED_SLUG, 2, HOMED_PASSWORD)])

  // The server, and its registration at Full with a code the org's admin minted.
  const stub = makeNodeStub()
  master = await startNode('master', scratch, {
    // Behind its front, as the supervisor runs it: a request without the secret is answered by nothing.
    probeHeaders: { 'x-lgr-front': FRONT_SECRET, 'x-lgr-source': 'lan' },
    env: {
      LGR_FRONT_SECRET: FRONT_SECRET,
      LGR_CONTROL_SOCKET: CONTROL_SOCKET,
      LGR_NODE_ID: stub.nodeId,
      LGR_NODE_TOKEN_FILE: TOKEN_FILE,
      LGR_NODE_SEAL_PUB_FILE: SEAL_PUB_FILE,
      // What the supervisor exports for the API's own calls to the cloud (`LGR_SERVER_EXTRA_CA`).
      NODE_EXTRA_CA_CERTS: CA_FILE,
      MOVE_WORKER_MS: '2000',
      // The people's local passwords arrive on the identity feed's tick: every 2 s here, not 30.
      IDENTITY_FEED_INTERVAL_MS: '2000',
      // No key for the EU VAT service and no address of it, whatever this shell holds: it asks the cloud.
      VERIFYVAT_TOKEN: '',
      VERIFYVAT_URL: '',
    },
  })
  // For the second org with the same key, as `lgr-server register` run again with another org's code.
  for (const org of [admin, homed]) {
    const code = await toCloud(`/api/org/${org.orgId}/nodes/enrollment-codes`, {}, org.token)
    await toCloud('/api/node/v1/enroll', nodeEnrollBody(stub, `${CLOUD_URL}/api/node/v1/enroll`, {
      code: code.code, name: NODE_NAME, linkLevel: 'full',
      versions: { app: APP_VERSION, protocol: 1, supto: SUPTO },
    }))
  }

  // The supervisor's token file, as `node_token.rs` keeps it: refreshed well before it expires, with
  // the seal key the API publishes once it has made one (FR-20.40) as a claim.
  let token = ''
  let expiresAt = 0
  let sealSent = false
  const refreshToken = async () => {
    // `{ v: 1, seal: <key> }`, written by the API (`node-seal-key.ts#publishSealKey`): the key is the claim.
    let seal = ''
    try {
      if (existsSync(SEAL_PUB_FILE)) seal = String(JSON.parse(readFileSync(SEAL_PUB_FILE, 'utf8')).seal ?? '')
    } catch { /* half written: the next round reads it */ }
    if (token && Date.now() < expiresAt - 5 * 60_000 && (sealSent || !seal)) return
    const t = await toCloud('/api/node/v1/token', {
      assertion: stub.assertion({ sub: stub.nodeId, audience: `${CLOUD_URL}/api/node/v1/token`, ...(seal ? { claims: { seal } } : {}) }),
    })
    token = String(t.accessToken)
    expiresAt = Date.parse(t.expiresAt)
    sealSent = !!seal
    writeFileSync(TOKEN_FILE, JSON.stringify({ server: CLOUD_URL, token, expiresAt: Math.floor(expiresAt / 1000) }))
  }
  await refreshToken()
  timers.push(setInterval(() => { refreshToken().catch(e => console.error(`node-stack: token: ${e.message}`)) }, 5_000))

  // The two uplink sockets, so the cloud sees the server live: hello, a ping well inside the 75 s a
  // silent socket has, and on the interactive one a health frame (FR-20.57).
  const bootNonce = randomBytes(12).toString('hex')
  const started = Date.now()
  const health = () => ({
    t: 'health',
    versions: { app: APP_VERSION, protocol: 1 },
    uptimeSecs: Math.round((Date.now() - started) / 1000),
    children: [{ name: 'mongod', state: 'running' }, { name: 'api', state: 'running' }],
    disk: { freeBytes: 50e9, totalBytes: 100e9 },
    clock: new Date().toISOString(),
    goBack,
    api: { ok: true, posOpen: 0, fiscalInFlight: 0, clockTrusted: true, lastBackupAt: new Date().toISOString(), fenced: 0, outboxQueued: 0 },
  })
  // A socket the cloud closes after its welcome is opened again a second later, as the supervisor does:
  // the cloud closes the bulk one when an org's home changes (4410), so the welcome names it anew.
  // While the cut file exists, none is opened: the line is down.
  const uplink = (ch: 'interactive' | 'bulk') => new Promise<void>((resolve, reject) => {
    let first = true
    const open = () => {
      if (stopping) return
      if (existsSync(CUT_FILE)) return void setTimeout(open, 1000)
      const ws = new WebSocket(`${cloud!.url.replace(/^http/, 'ws')}/api/node/v1/uplink?ch=${ch}`)
      sockets.push(ws)
      const own: Array<ReturnType<typeof setInterval>> = []
      let welcomed = false
      ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, ch, bootNonce, token, versions: { app: APP_VERSION, protocol: 1 } }))
      ws.onmessage = (e) => {
        const msg = JSON.parse(String(e.data))
        if (msg.t === 'welcome' && !welcomed) {
          welcomed = true
          let n = 0
          own.push(setInterval(() => ws.send(JSON.stringify({ t: 'ping', n: n++ })), 20_000))
          if (ch === 'interactive') {
            ws.send(JSON.stringify(health()))
            own.push(setInterval(() => ws.send(JSON.stringify(health())), 25_000))
          }
          if (first) {
            first = false
            resolve()
          }
        } else if (msg.t === 'server-ask') {
          fetch('http://lgr-api/way-back/cloud', { method: 'POST', unix: CONTROL_SOCKET, headers: { 'x-lgr-front': FRONT_SECRET, 'content-type': 'application/json' }, body: String(e.data) } as any)
            .then(async r => { if (r.ok) ws.send(JSON.stringify({ t: 'server-ask-answer', ...(await r.json() as object) })) })
            .catch(err => console.error(`node-stack: ask: ${err.message}`))
        } else if (msg.t === 'error') {
          console.error(`node-stack: uplink ${ch}: ${msg.code} ${msg.message ?? ''}`)
        }
      }
      ws.onclose = (e) => {
        for (const t of own) clearInterval(t)
        if (stopping) return
        if (first) return reject(new Error(`uplink ${ch} closed before its welcome: ${e.code} ${e.reason}`))
        console.error(`node-stack: uplink ${ch} closed (${e.code} ${e.reason}): opening it again`)
        setTimeout(open, 1000)
      }
    }
    open()
  })
  await Promise.all([uplink('interactive'), uplink('bulk')])
  // The cut, as a dead line: the sockets close at once, and open again once the file is gone. Only the
  // two sockets: the API's own calls to the cloud (its feeds, a move) still pass, which a real cut stops.
  timers.push(setInterval(() => {
    if (!existsSync(CUT_FILE)) return
    for (const s of sockets) if (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING) s.close(1000, 'cut')
  }, 250))

  // The second org to the server. Its admin's local password first, so it travels sealed with the org
  // and the admin can sign in there; then the move as the Servers page makes it (FR-20.79): its checks
  // until they pass (the cloud learns the seal key with the first token after the server made one),
  // the move, until it is done.
  await toCloud(`/api/auth/onprem/${homed.orgId}/password`, { secret: HOMED_LOCAL_PASSWORD, currentPassword: HOMED_PASSWORD }, homed.token, 'PUT')
  const moves = `/api/org/${homed.orgId}/moves`
  let checks: any
  await until(async () => (checks = await toCloud(`${moves}/preflight`, { nodeId: stub.nodeId }, homed.token)).ok === true, 90_000,
    () => `the move's checks did not pass: ${JSON.stringify((checks?.checks ?? []).filter((c: any) => !c.ok))}`)
  await toCloud(`${moves}/`, { nodeId: stub.nodeId }, homed.token)
  let move: any
  await until(async () => ['done', 'aborted'].includes((move = (await toCloud(`${moves}/current`, undefined, homed.token)).move)?.state), 180_000,
    () => `the move did not end: ${JSON.stringify(move)}`)
  if (move.state !== 'done') throw new Error(`the move ended ${move.state}: ${move.error}`)
  // Proven before any browser: the cloud says the org lives on the server now, and sees the server
  // online again (the home's change closed its bulk socket, which the uplink double opens again).
  let home: any
  await until(async () => {
    home = await toCloud(`/api/org/${homed.orgId}/home`, undefined, homed.token)
    return home.home === 'master' && home.server?.id === stub.nodeId && home.state === 'active' && home.online === true
  }, 30_000, () => `the cloud does not say ${HOMED_SLUG} lives on the server, online: ${JSON.stringify(home)}`)

  // The server's LAN: every request there carries a paired till's credential (FR-20.32), so a till of
  // the org that lives there is paired first, as in the shop. Its admin signs in through the setup
  // console with the local password that travelled with the move, and mints the till's code.
  const toServer = async (source: 'console' | 'lan', path: string, body?: unknown, bearer?: string) => {
    const res = await fetch(`${master!.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-lgr-front': FRONT_SECRET, 'x-lgr-source': source, 'x-lgr-client-ip': '127.0.0.1',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json: any = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`the server's ${source} ${path} answered ${res.status}: ${JSON.stringify(json).slice(0, 300)}`)
    return json
  }
  const onServer = await toServer('console', '/api/auth/login', { orgSlug: HOMED_SLUG, username: 'admin', password: HOMED_LOCAL_PASSWORD })
  const till = makeDesktopStub()
  // The server learns that the move ended on its own tick: until then the org is frozen there (409).
  let tillCode: any
  await until(async () => {
    try {
      tillCode = await toServer('console', `/api/org/${homed.orgId}/desktops/enrollment-codes`, {}, String(onServer.token))
      return true
    } catch (e) {
      if (/ answered 409: .*org_home_elsewhere/.test((e as Error).message)) return false
      throw e
    }
  }, 60_000, () => `the server does not write ${HOMED_SLUG} yet: the org is still frozen there`)
  const enrolled = await toServer('lan', '/api/desktop/v1/enroll', enrollBody(till, { code: tillCode.code, name: 'E2E till' }))
  const tillId = String(enrolled.desktopId || '')
  if (!tillId) throw new Error(`the till did not pair with the server: ${JSON.stringify(enrolled).slice(0, 300)}`)
  // Its credential, minted from its assertion as the shell mints it, renewed before it expires.
  let tillToken = ''
  let tillExpiresAt = 0
  const tillCredential = async () => {
    if (tillToken && Date.now() < tillExpiresAt - 120_000) return tillToken
    const t = await toServer('lan', '/api/desktop/v1/token', { assertion: till.assertion({ sub: tillId, audience: `${master!.url}/api/desktop/v1/token` }) })
    tillToken = String(t.accessToken)
    tillExpiresAt = Date.parse(t.expiresAt)
    return tillToken
  }
  await tillCredential()
  lan = httpsFront(master.url, ca, async () => ({
    'x-lgr-front': FRONT_SECRET, 'x-lgr-source': 'lan', 'x-lgr-client-ip': '127.0.0.1', 'x-lgr-desktop-token': await tillCredential(),
  }))
  const MASTER_URL = `https://127.0.0.1:${lan.port}`

  console.log(`node-stack: cloud ${CLOUD_URL} (${cloud.url}), server ${MASTER_URL} (${master.url}, ${stub.nodeId}), orgs ${SLUG} and ${HOMED_SLUG} (on the server)`)
  playwright = Bun.spawn(['bunx', 'playwright', 'test', '--project=node', ...process.argv.slice(2)], {
    cwd: join(ROOT, 'packages', 'e2e'),
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      PLAYWRIGHT_HTML_OPEN: 'never',
      // `BASE_URL` keeps the config's webServer from starting a server of its own.
      BASE_URL: CLOUD_URL,
      NODE_EXTRA_CA_CERTS: CA_FILE,
      E2E_NODE_CLOUD_URL: CLOUD_URL,
      E2E_NODE_MASTER_URL: MASTER_URL,
      E2E_NODE_CUT_FILE: CUT_FILE,
      E2E_NODE_CLOUD_LOG: CLOUD_LOG,
      E2E_NODE_VAT_URL: VAT_URL,
      E2E_ORG_SLUG: SLUG,
      E2E_NODE_NAME: NODE_NAME,
      E2E_NODE_ADMIN_EMAIL: EMAIL,
      E2E_NODE_ADMIN_PASSWORD: PASSWORD,
      E2E_HOMED_ORG_SLUG: HOMED_SLUG,
      E2E_HOMED_ADMIN_EMAIL: HOMED_EMAIL,
      E2E_HOMED_ADMIN_PASSWORD: HOMED_PASSWORD,
      E2E_HOMED_LOCAL_PASSWORD: HOMED_LOCAL_PASSWORD,
    },
  })
  const exit = await playwright.exited
  if (exit !== 0) {
    // What the two said while a journey failed: the pages show only what reached them.
    console.error(`--- cloud ---\n${cloud.log().slice(-3000)}\n--- server ---\n${master.log().slice(-3000)}`)
  }
  await stopAll()
  process.exit(exit)
} catch (e) {
  console.error(`node-stack: ${(e as Error).message}`)
  if (cloud) console.error(`--- cloud ---\n${cloud.log().slice(-3000)}`)
  if (master) console.error(`--- server ---\n${master.log().slice(-3000)}`)
  await stopAll()
  process.exit(1)
}
