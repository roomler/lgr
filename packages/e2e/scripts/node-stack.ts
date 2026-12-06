/**
 * FR-20 Part F.3, the e2e `node` project: a cloud and a shop server of its own, as the org's people
 * use them, and Playwright's `node` project run against the two.
 *
 *   bun run build                                   # the web app both serve
 *   bun packages/e2e/scripts/node-stack.ts [playwright args]
 *
 * - **The cloud** is the API in its global role (`tests/src/two-node/harness.ts#startNode`) behind
 *   the harness's TLS front with a per-run CA, as lgrai.app is reached over HTTPS. It holds the
 *   synthetic field-test org (`scripts/seed-fieldtest.ts`, preset `small`), seeded through the
 *   product's own paths.
 * - **The server** is the API in its master role on its own replica set, registered for that org at
 *   Full with a code its admin minted, as `lgr-server register --code` does it.
 * - **The supervisor is a stand-in.** It does what `lgr-server` does for the API and nothing more: it
 *   keeps `state/node-token.json` fresh (an assertion by the server's key, its seal key as a claim),
 *   and holds the two uplink sockets with a health frame, so lgrai.app sees the server live. It
 *   carries no mirror pages and no tunnel: a journey that needs those says so and skips here
 *   (`E2E_NODE_SUPERVISOR`); the field lanes run it against a real `lgr-server`.
 *
 * Playwright gets the two addresses and the names the cells select by (`E2E_NODE_*`, `E2E_ORG_SLUG`),
 * and trusts the run's CA through `NODE_EXTRA_CA_CERTS`. The exit code is Playwright's, and
 * everything stops whatever it says. ⚠ Loopback only: every listener here is on 127.0.0.1.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { startNode, type Node } from '../../tests/src/two-node/harness'
import { makeTestCa, type TestCa } from '../../tests/src/two-node/tls-front'
import { makeNodeStub, nodeEnrollBody } from '../../tests/src/helpers/node-stub'

const ROOT = join(import.meta.dir, '..', '..', '..')
/** A field-test slug: the only kind `seed-fieldtest.ts` writes. */
const SLUG = `lgr-fieldtest-e2e${Date.now().toString(36)}`
const EMAIL = `admin@${SLUG}.invalid`
const PASSWORD = `fx-${randomBytes(12).toString('hex')}`
const NODE_NAME = 'E2E shop server'
/** What the server says it runs: a release past every minimum lgrai.app holds a move to. */
const APP_VERSION = '0.1.99'
const SUPTO = String(JSON.parse(readFileSync(join(ROOT, 'packages', 'config', 'src', 'supto.json'), 'utf8')).version)

const scratch = mkdtempSync(join(tmpdir(), 'lgr-e2e-node-'))
const STATE = join(scratch, 'state')
const TOKEN_FILE = join(STATE, 'node-token.json')
const SEAL_PUB_FILE = join(STATE, 'seal.pub')
const CA_FILE = join(scratch, 'ca', 'ca.crt')
/** What the supervisor stamps on every request it passes to the server's API (FR-20.32). */
const FRONT_SECRET = randomBytes(36).toString('base64url')

type Pipe = { target: string; headers: Record<string, string>; up?: WebSocket; queue: (string | Buffer)[] }

/**
 * The cloud's HTTPS, as a browser meets lgrai.app: TLS with the run's CA, requests and WebSockets
 * passed to the plain API behind it. Unlike the harness's `tlsFront` (made for the uplink, whose
 * client is Bun), a body is asked for plain and passed on without its encoding headers: Bun hands a
 * fetched body over DECODED, and a browser told it is still gzip cannot start the app.
 */
function httpsFront(target: string, tls: TestCa) {
  return Bun.serve<Pipe>({
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: tls.cert, key: tls.key },
    async fetch(req, server) {
      const url = new URL(req.url)
      const headers = new Headers(req.headers)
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
let playwright: ReturnType<typeof Bun.spawn> | undefined
const timers: Array<ReturnType<typeof setInterval>> = []
const sockets: WebSocket[] = []
let stopping = false

async function stopAll() {
  stopping = true
  for (const t of timers) clearInterval(t)
  for (const s of sockets) s.close()
  playwright?.kill()
  front?.stop(true)
  await Promise.all([master?.stop().catch(() => {}), cloud?.stop().catch(() => {})])
  rmSync(scratch, { recursive: true, force: true })
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void stopAll().then(() => process.exit(1)) })

try {
  mkdirSync(STATE, { recursive: true })
  const ca = makeTestCa(join(scratch, 'ca'))
  cloud = await startNode('global', scratch)
  front = httpsFront(cloud.url, ca)
  const CLOUD_URL = `https://127.0.0.1:${front.port}`
  /** As the server calls the cloud: through the front, trusting the run's CA. */
  const toCloud = async (path: string, body?: unknown, token?: string) => {
    const res = await fetch(`${CLOUD_URL}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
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

  // The org: the synthetic field-test org, through the product's own paths (database, then API).
  const seed = Bun.spawn(['bun', 'scripts/seed-fieldtest.ts', '--org', SLUG, '--preset', 'small', '--server', cloud.url, '--execute'], {
    cwd: ROOT,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, MONGODB_URI: cloud.mongoUri, FIELDTEST_ADMIN_PASSWORD: PASSWORD },
  })
  if ((await seed.exited) !== 0) throw new Error('the field-test org was not seeded')
  const admin = await toCloud('/api/auth/login', { orgSlug: SLUG, username: 'admin', password: PASSWORD })
  const orgId = String(admin.org?.id ?? '')
  if (!orgId) throw new Error(`the org's admin did not sign in: ${JSON.stringify(admin).slice(0, 300)}`)

  // The server, and its registration at Full with a code the org's admin minted.
  const stub = makeNodeStub()
  master = await startNode('master', scratch, {
    // Behind its front, as the supervisor runs it: a request without the secret is answered by nothing.
    probeHeaders: { 'x-lgr-front': FRONT_SECRET, 'x-lgr-source': 'lan' },
    env: {
      LGR_FRONT_SECRET: FRONT_SECRET,
      LGR_NODE_ID: stub.nodeId,
      LGR_NODE_TOKEN_FILE: TOKEN_FILE,
      LGR_NODE_SEAL_PUB_FILE: SEAL_PUB_FILE,
      // What the supervisor exports for the API's own calls to the cloud (`LGR_SERVER_EXTRA_CA`).
      NODE_EXTRA_CA_CERTS: CA_FILE,
      MOVE_WORKER_MS: '2000',
    },
  })
  const code = await toCloud(`/api/org/${orgId}/nodes/enrollment-codes`, {}, String(admin.token))
  await toCloud('/api/node/v1/enroll', nodeEnrollBody(stub, `${CLOUD_URL}/api/node/v1/enroll`, {
    code: code.code, name: NODE_NAME, linkLevel: 'full',
    versions: { app: APP_VERSION, protocol: 1, supto: SUPTO },
  }))

  // The supervisor's token file, as `node_token.rs` keeps it: refreshed well before it expires, with
  // the seal key the API publishes once it has made one (FR-20.40) as a claim.
  let token = ''
  let expiresAt = 0
  let sealSent = false
  const refreshToken = async () => {
    const seal = existsSync(SEAL_PUB_FILE) ? readFileSync(SEAL_PUB_FILE, 'utf8').trim() : ''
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
    api: { ok: true, posOpen: 0, fiscalInFlight: 0, clockTrusted: true, lastBackupAt: new Date().toISOString(), fenced: 0, outboxQueued: 0 },
  })
  const uplink = (ch: 'interactive' | 'bulk') => new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(`${cloud!.url.replace(/^http/, 'ws')}/api/node/v1/uplink?ch=${ch}`)
    sockets.push(ws)
    let welcomed = false
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, ch, bootNonce, token }))
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data))
      if (msg.t === 'welcome' && !welcomed) {
        welcomed = true
        let n = 0
        timers.push(setInterval(() => ws.send(JSON.stringify({ t: 'ping', n: n++ })), 20_000))
        if (ch === 'interactive') {
          ws.send(JSON.stringify(health()))
          timers.push(setInterval(() => ws.send(JSON.stringify(health())), 25_000))
        }
        resolve()
      } else if (msg.t === 'error') {
        console.error(`node-stack: uplink ${ch}: ${msg.code} ${msg.message ?? ''}`)
      }
    }
    ws.onclose = (e) => {
      if (!welcomed) reject(new Error(`uplink ${ch} closed before its welcome: ${e.code} ${e.reason}`))
      else if (!stopping) console.error(`node-stack: uplink ${ch} closed: ${e.code} ${e.reason}`)
    }
  })
  await Promise.all([uplink('interactive'), uplink('bulk')])

  console.log(`node-stack: cloud ${CLOUD_URL} (${cloud.url}), server ${master.url} (${stub.nodeId}), org ${SLUG}`)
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
      E2E_ORG_SLUG: SLUG,
      E2E_NODE_NAME: NODE_NAME,
      E2E_NODE_ADMIN_EMAIL: EMAIL,
      E2E_NODE_ADMIN_PASSWORD: PASSWORD,
    },
  })
  const exit = await playwright.exited
  await stopAll()
  process.exit(exit)
} catch (e) {
  console.error(`node-stack: ${(e as Error).message}`)
  if (cloud) console.error(`--- cloud ---\n${cloud.log().slice(-3000)}`)
  if (master) console.error(`--- server ---\n${master.log().slice(-3000)}`)
  await stopAll()
  process.exit(1)
}
