/**
 * FR-20.16 / FR-20.18 / FR-20.23 (plan step P1-3, AC 47 and 48) — the API behind the supervisor,
 * end to end: a real master process with a front secret and a control socket, sent what the
 * supervisor's ingresses would and would not send it.
 *
 * The supervisor's own half (stripping the client's `X-LGR-*`, stamping, TLS on the LAN) is Rust,
 * and is tested there. This file holds the API to its contract: it serves nothing that does not
 * come stamped through the front, and its control socket is its only way to stop on Windows.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { startNode, type Node } from '../two-node/harness'

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const SECRET = random()
const DESKTOP_KEY = random()
const LAN_NAME = 'kasa-1.local'

let scratch: string
let socket: string
let clockFile: string
let node: Node

/**
 * B44: an OCR sidecar that holds each draft it is asked for until the test lets it go, so a document's analysis runs
 * as a background task for as long as the test needs one running.
 */
function heldOcr() {
  let asked!: () => void
  let release!: () => void
  const seen = new Promise<void>(r => { asked = r })
  const released = new Promise<void>(r => { release = r })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname !== '/draft') return new Response('not here', { status: 404 })
      asked()
      await released
      return new Response('let go', { status: 503 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, seen, release, stop: () => { release(); server.stop(true) } }
}
const ocr = heldOcr()

/** As the supervisor would send it: the secret, a source, and the client's own Host. */
function front(path: string, source: 'lan' | 'tunnel' | 'console', init: RequestInit & { headers?: Record<string, string> } = {}) {
  return fetch(`${node.url}${path}`, {
    ...init,
    headers: { 'x-lgr-front': SECRET, 'x-lgr-source': source, host: `${LAN_NAME}:4443`, ...init.headers },
  })
}

/** A desktop token signed with the node's own key, as `issueDesktopToken` makes them. */
function desktopToken(claims: { desktopId: string; orgId: string; keyEpoch: number }) {
  const iat = Math.floor(Date.now() / 1000)
  const b64u = (s: string) => Buffer.from(s).toString('base64url')
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = b64u(JSON.stringify({ ...claims, aud: 'lgr-desktop', iat, exp: iat + 600 }))
  const sig = createHmac('sha256', DESKTOP_KEY).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${sig}`
}

/** Insert a desktop row straight into the node's database (the native driver: no models here). */
async function desktopRow(status: 'active' | 'revoked', keyEpoch = 1) {
  const { ObjectId, MongoClient } = (await import('db/connection')).mongoose.mongo
  const c = await MongoClient.connect(node.mongoUri)
  try {
    const id = new ObjectId()
    const orgId = new ObjectId()
    await c.db().collection('desktops').insertOne({ _id: id, orgId, status, keyEpoch, name: 'Till 1', createdAt: new Date() })
    return { desktopId: String(id), orgId: String(orgId), keyEpoch }
  } finally {
    await c.close()
  }
}

/** Over the API's control socket, as the supervisor talks to it. */
function control(path: string, init: RequestInit & { secret?: string | null } = {}) {
  const { secret = SECRET, ...rest } = init
  return fetch(`http://lgr-api${path}`, {
    ...rest,
    unix: socket,
    headers: secret ? { 'x-lgr-front': secret } : {},
  } as any)
}

beforeAll(async () => {
  // Short: an AF_UNIX path is limited to 108 bytes, on Windows as everywhere.
  scratch = mkdtempSync(join(tmpdir(), 'lgr-front-'))
  socket = join(scratch, 'api.sock')
  // #1736: the machine's clock as this API reads it, moved by what the test writes into the file.
  clockFile = join(scratch, 'clock-ms')
  writeFileSync(clockFile, '0')
  const clockShift = join(scratch, 'clock-shift.ts')
  // FR-20.150: a backup is at work in this API while the file `backup-at-work` is there.
  const backups = Bun.resolveSync('services/biz/backup/backups-in-work', import.meta.dir)
  writeFileSync(clockShift, `import { existsSync, readFileSync } from 'fs'
import { backupBegins } from ${JSON.stringify(backups)}
let over
setInterval(() => {
  if (!existsSync(${JSON.stringify(join(scratch, 'backup-at-work'))})) over = void over?.()
  else over ??= backupBegins()
}, 20).unref()
const real = Date.now
Date.now = () => real() + (Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8')) || 0)
`)
  node = await startNode('master', scratch, {
    env: {
      LGR_FRONT_SECRET: SECRET,
      LGR_FRONT_HOSTS: LAN_NAME,
      LGR_CONTROL_SOCKET: socket,
      DESKTOP_TOKEN_SECRET: DESKTOP_KEY,
      LGR_STOP_WAIT_MS: '3000',
      BUN_OPTIONS: `--preload ${clockShift.replaceAll('\\', '/')}`,
      // B44: the sidecar a document's analysis waits on, held by the test.
      OCR_SERVER_URL: ocr.url,
      // What lgr-server gives every master (`state/node.json`): without it an org founded in setup
      // could not be homed here.
      LGR_NODE_ID: 'master-frontflowtest234',
    },
    probeHeaders: { 'x-lgr-front': SECRET, 'x-lgr-source': 'tunnel' },
  })
}, 180_000)

afterAll(async () => {
  ocr.stop()
  await node?.stop()
  rmSync(scratch, { recursive: true, force: true })
})

describe('the front (AC 47)', () => {
  test('a request without the front secret is refused, whatever else it carries', async () => {
    const none = await fetch(`${node.url}/api/health`)
    expect(none.status).toBe(403)
    expect((await none.json()).code).toBe('front_required')
    const wrong = await fetch(`${node.url}/api/health`, { headers: { 'x-lgr-front': random(), 'x-lgr-source': 'tunnel' } })
    expect(wrong.status).toBe(403)
  })

  test('a Host off the list is refused; a listed name, localhost and an address are not', async () => {
    const rebound = await front('/api/health', 'tunnel', { headers: { host: 'attacker.example' } })
    expect(rebound.status).toBe(403)
    expect((await rebound.json()).code).toBe('host_not_allowed')
    for (const host of [`${LAN_NAME}:4443`, 'KASA-1.LOCAL', 'localhost:4443', '192.168.1.20:4443', '[::1]:4443']) {
      expect((await front('/api/health', 'tunnel', { headers: { host } })).status).toBe(200)
    }
  })

  test('the secret without a source stamp is refused', async () => {
    const r = await fetch(`${node.url}/api/health`, { headers: { 'x-lgr-front': SECRET } })
    expect(r.status).toBe(403)
    expect((await r.json()).code).toBe('source_required')
    expect((await front('/api/health', 'everywhere' as any)).status).toBe(403)
  })

  test('/internal/* and /api/setup/* answer 404 over HTTP, through every ingress and in any spelling', async () => {
    for (const source of ['lan', 'tunnel', 'console'] as const) {
      for (const path of ['/internal/repl/page', '/internal', '/api/setup/complete', '/API/Setup/x', '//internal/x', '/api/%73etup/x']) {
        const r = await front(path, source)
        expect([path, source, r.status]).toEqual([path, source, 404])
      }
    }
  })

  test('a master creates orgs only during setup: through the console, never the LAN or the tunnel', async () => {
    for (const path of ['/api/auth/register', '/api/auth/orgs', '/api/oauth/pending/register', '/api/auth/register/']) {
      for (const source of ['lan', 'tunnel'] as const) {
        const r = await front(path, source, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        expect([path, source, r.status]).toEqual([path, source, 404])
      }
    }
    // Through the console it reaches the handler, which refuses the empty body for what it is.
    const r = await front('/api/auth/register', 'console', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(r.status).toBe(422)
  })
})

describe('the LAN needs a paired desktop (FR-20.32)', () => {
  test('without a desktop credential the LAN gets 401, except the three routes that produce one', async () => {
    const r = await front('/api/oauth/providers', 'lan')
    expect(r.status).toBe(401)
    expect((await r.json()).code).toBe('desktop_required')
    expect((await front('/api/health', 'lan')).status).toBe(200)
    // Reached, not gated: the handler refuses the empty body (422), not the gate (401).
    const enroll = await front('/api/desktop/v1/enroll', 'lan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(enroll.status).toBe(422)
    // An exemption is exact: a variant is gated.
    expect((await front('/api/health/', 'lan')).status).toBe(401)
    // The tunnel and the console are not LAN requests.
    expect((await front('/api/oauth/providers', 'tunnel')).status).toBe(200)
  })

  test('an active desktop passes; a revoked one and a rotated key do not', async () => {
    const active = await desktopRow('active')
    const ok = await front('/api/oauth/providers', 'lan', { headers: { 'x-lgr-desktop-token': desktopToken(active) } })
    expect(ok.status).toBe(200)

    const revoked = await desktopRow('revoked')
    const r = await front('/api/oauth/providers', 'lan', { headers: { 'x-lgr-desktop-token': desktopToken(revoked) } })
    expect(r.status).toBe(401)
    expect((await r.json()).code).toBe('desktop_revoked')

    const rotated = await front('/api/oauth/providers', 'lan', { headers: { 'x-lgr-desktop-token': desktopToken({ ...active, keyEpoch: 2 }) } })
    expect(rotated.status).toBe(401)
    expect((await rotated.json()).code).toBe('key_rotated')

    // A token another key signed is no token at all.
    const forged = desktopToken(active).replace(/\.[^.]+$/, '.' + random())
    expect((await front('/api/oauth/providers', 'lan', { headers: { 'x-lgr-desktop-token': forged } })).status).toBe(401)
  })
})

describe('WebSockets go through the front too (AC 48)', () => {
  const open = (headers: Record<string, string>) =>
    new Promise<string>(resolve => {
      const ws = new WebSocket(`${node.url.replace('http', 'ws')}/ws/tasks`, { headers } as any)
      const t = setTimeout(() => { resolve('timeout'); ws.close() }, 5000)
      ws.onopen = () => { clearTimeout(t); resolve('open'); ws.close() }
      ws.onerror = () => { clearTimeout(t); resolve('refused') }
    })

  test('an upgrade without the secret is refused before it upgrades; a stamped one opens', async () => {
    expect(await open({})).toBe('refused')
    expect(await open({ 'x-lgr-front': SECRET, 'x-lgr-source': 'tunnel', host: LAN_NAME })).toBe('open')
  })

  test('a LAN upgrade needs the desktop credential like any LAN request', async () => {
    const base = { 'x-lgr-front': SECRET, 'x-lgr-source': 'lan', host: LAN_NAME }
    expect(await open(base)).toBe('refused')
    const active = await desktopRow('active')
    expect(await open({ ...base, 'x-lgr-desktop-token': desktopToken(active) })).toBe('open')
  })
})

describe('the control socket (FR-20.16, FR-20.23)', () => {
  test('answers status with the front secret only', async () => {
    expect((await control('/status', { secret: null })).status).toBe(403)
    expect((await control('/status', { secret: random() })).status).toBe(403)
    const r = await control('/status')
    expect(r.status).toBe(200)
    const s = await r.json()
    expect(s).toMatchObject({ ok: true, stopping: false, role: 'master', fiscalInFlight: 0, posOpen: 0 })
    // B44: the background tasks this process runs, which a way back by a restart waits for.
    expect(s).toMatchObject({ backgroundTasks: 0, backgroundTaskSecs: [] })
    expect(Array.isArray(s.schedulers)).toBe(true)
    // B44: what the supervisor asks each second while the API stops: the count in memory, and nothing else.
    expect((await control('/fiscal', { secret: null })).status).toBe(403)
    const f = await control('/fiscal')
    expect(f.status).toBe(200)
    expect(await f.json()).toEqual({ fiscalInFlight: 0 })
  })

  test('#1736: its uptime counts on when the machine\'s clock is set back or forward: an update is confirmed by it', async () => {
    const up = async (): Promise<number> => (await (await control('/status')).json()).uptimeSecs
    const before = await up()
    try {
      for (const hours of [-1, 1]) {
        writeFileSync(clockFile, String(hours * 3600_000))
        const now = await up()
        expect(now).toBeGreaterThanOrEqual(before)
        expect(now).toBeLessThan(before + 60)
      }
    } finally {
      writeFileSync(clockFile, '0')
    }
  })

  test('the way back asked on its page: its status says the ask, and it answers whether one stands as the record has it (FR-20.152)', async () => {
    const { MongoClient } = (await import('db/connection')).mongoose.mongo
    const c = await MongoClient.connect(node.mongoUri)
    try {
      const records = c.db().collection<{ _id: string; value: any }>('node_state')
      const takeUp = async (ask: string) => {
        const r = await control(`/way-back/take-up?ask=${ask}`, { method: 'POST' })
        return [r.status, await r.json()]
      }
      expect(await takeUp('an-ask-1')).toEqual([200, { stands: false }])
      const open = { ask: 'an-ask-1', orgId: '000000000000000000000001', from: '0.1.20', to: '0.1.19', userId: '000000000000000000000002', name: 'Ivan', reason: 'A wrong total', askedAt: new Date(), up: uptime() * 1000 }
      await records.insertOne({ _id: 'wayBackAsk', value: { open, last: null } })
      expect((await (await control('/status')).json()).wayBackAsk).toEqual({ ask: 'an-ask-1', from: '0.1.20', by: 'Ivan', reason: 'A wrong total' })
      expect(await takeUp('another-ask')).toEqual([200, { stands: false }])
      expect(await takeUp('an-ask-1')).toEqual([200, { stands: true }])
      expect((await records.findOne({ _id: 'wayBackAsk' }))!.value.open.takenUpAt).toBeInstanceOf(Date)
      // Taken back by a person since the helper read it.
      await records.updateOne({ _id: 'wayBackAsk' }, { $set: { value: { open: null, last: { ...open, ended: { why: 'taken_back', at: new Date() } } } } })
      expect(await takeUp('an-ask-1')).toEqual([200, { stands: false }])
      await records.deleteOne({ _id: 'wayBackAsk' })
    } finally {
      await c.close()
    }
  })

  test('is not on the front port: no ingress can reach status or stop', async () => {
    const desktop = desktopToken(await desktopRow('active'))
    for (const source of ['lan', 'tunnel', 'console'] as const) {
      const headers = { 'x-lgr-desktop-token': desktop }
      // `/status` there is an SPA path at most (the shell, where the UIs are built), never the
      // control socket's answer.
      const status = await front('/status', source, { headers })
      expect(await status.text()).not.toContain('fiscalInFlight')
      await front('/stop', source, { method: 'POST', headers })
    }
    // ...and the POSTs to `/stop` stopped nothing.
    expect((await control('/status')).status).toBe(200)
  })

  test('backup (FR-20.20): the front secret only, and answered once done', async () => {
    expect((await control('/backup', { method: 'POST', secret: null })).status).toBe(403)
    expect((await control('/backup', { method: 'POST', secret: random() })).status).toBe(403)
    // Nothing is homed on this node, so nothing is backed up, and that is not a failure.
    const r = await control('/backup', { method: 'POST' })
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true, runs: [] })
    // Not on the front either.
    const desktop = desktopToken(await desktopRow('active'))
    const viaLan = await front('/backup', 'lan', { method: 'POST', headers: { 'x-lgr-desktop-token': desktop } })
    expect(await viaLan.text()).not.toContain('"runs"')
  }, 60_000)

  // FR-20.17, FR-20.18 (#350): after the backup test (which needs nothing homed here), before stop.
  const owner = { email: 'owner@setup.example', password: 'a-good-password-1' }

  test('setup: the first admin registered on the console is active at once, and signs in', async () => {
    const r = await front('/api/auth/register', 'console', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orgName: 'Setup Shop', orgSlug: 'setup-shop', firstName: 'Ana', lastName: 'Owner', email: owner.email, username: 'owner', password: owner.password }),
    })
    const made = await r.json()
    expect([r.status, made.message]).toEqual([200, 'Registered. Sign in now.'])
    expect(made.active).toBe(true)
    // No activation link was needed (an Air-gapped master has no mail): the password signs in at once.
    const login = await front('/api/auth/login', 'console', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: owner.email, password: owner.password }),
    })
    expect(login.status).toBe(200)
    const signedIn = await login.json()
    expect(signedIn.token).toBeTruthy()
    expect(signedIn.org.slug).toBe('setup-shop')
  }, 30_000)

  test('setup: the control socket says which orgs are homed here, their owner, and the desktops paired', async () => {
    expect((await control('/setup', { secret: null })).status).toBe(403)
    expect((await control('/setup', { secret: random() })).status).toBe(403)
    const r = await control('/setup')
    expect(r.status).toBe(200)
    const facts = await r.json()
    const org = facts.orgs.find((o: any) => o.slug === 'setup-shop')
    expect(org.owner).toEqual({ email: owner.email, active: true })
    expect(org.admins).toContainEqual({ email: owner.email, active: true })
    // The desktop rows the earlier tests made belong to orgs that are not homed here.
    expect(facts.desktops).toBe(0)
    // Addresses and flags only: nothing a page could replay.
    expect(JSON.stringify(facts)).not.toMatch(/password|\$argon2|\$2[aby]\$|token/i)
    // And it is the supervisor's alone: no ingress reaches it.
    const viaConsole = await front('/setup', 'console')
    expect(await viaConsole.text()).not.toContain('"desktops"')
  })

  // B44: after setup (an org and its owner), before stop.
  test('status: a background task that runs is counted with its age, and leaves the count when it ends', async () => {
    const login = await front('/api/auth/login', 'console', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: owner.email, password: owner.password }),
    })
    const { token, org } = await login.json()
    // A document's analysis is a background task, and it waits for the held sidecar.
    const r = await front(`/api/org/${org.id}/doc-import/analyze`, 'console', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ target: 'bill', items: [{ fileId: 'b44-task', filename: 'b44.pdf', text: 'ФАКТУРА № 0000000001' }] }),
    })
    expect(r.status).toBe(200)
    let during: any
    try {
      const reached = await Promise.race([ocr.seen.then(() => true), Bun.sleep(20_000).then(() => false)])
      expect(reached).toBe(true)
      await Bun.sleep(1_100)
      during = await (await control('/status')).json()
    } finally {
      // The sidecar lets go, the analysis ends, and the count with it (the stop that follows waits for none).
      ocr.release()
    }
    expect(during.backgroundTasks).toBe(1)
    expect(during.backgroundTaskSecs).toHaveLength(1)
    expect(during.backgroundTaskSecs[0]).toBeGreaterThanOrEqual(1)
    let after: any
    for (let i = 0; i < 100; i++) {
      after = await (await control('/status')).json()
      if (after.backgroundTasks === 0) break
      await Bun.sleep(100)
    }
    expect(after).toMatchObject({ backgroundTasks: 0, backgroundTaskSecs: [] })
  }, 60_000)

  test('status: the backups at work are said, which an update waits for before it begins (FR-20.150)', async () => {
    const said = async (n: number) => {
      let now: any
      for (let i = 0; i < 100 && now !== n; i++) {
        await Bun.sleep(50)
        now = (await (await control('/status')).json()).backupsInWorkSecs.length
      }
      return now
    }
    expect(await said(0)).toBe(0)
    writeFileSync(join(scratch, 'backup-at-work'), '')
    expect(await said(1)).toBe(1)
    rmSync(join(scratch, 'backup-at-work'))
    expect(await said(0)).toBe(0)
  }, 30_000)

  test('stop: answered at once, then the API stops cleanly, exits 0 and removes its socket', async () => {
    const r = await control('/stop', { method: 'POST' })
    expect(r.status).toBe(202)
    const code = await Promise.race([node.exited, Bun.sleep(15_000).then(() => 'still running')])
    expect(code).toBe(0)
    expect(node.log()).toContain('Stopped')
    expect(existsSync(socket)).toBe(false)
  }, 30_000)
})
