/**
 * B52 (FR-20.127): a versioned install with TWO versions, run by the real supervisor: `lgr-server run`, its own `mongod`,
 * its ingresses, and each version's API from the built package, as a shop's server runs them.
 *
 * ⚠ Both versions are the same package under another number. So it shows how one real API follows another on one database,
 * and nothing of what a release changes: no marked step, no new index, no field the version before does not know.
 *
 * The test is the update helper (B53 is not built): it marks the attempt, asks for the standby and the handover
 * (`packages/server/src/two_real.rs`, only in a debug build with the feature `two-real`), and moves the pointer.
 *
 * Needs `cargo build --features two-real` (packages/server), `bun run build` and `bun run build:server`.
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, closeSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MongoBinary } from 'mongodb-memory-server'
import { mongoose } from 'db/connection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { IslResponseCollector } from 'ui-shared/composables/fiscalIslResponse'

const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
const WIN = process.platform === 'win32'
export const EXE = join(REPO, 'packages', 'server', 'target', 'debug', WIN ? 'lgr-server.exe' : 'lgr-server')
export const BEFORE = '0.9.8'
export const NEXT = '0.9.9'

/**
 * A port nobody has now, and nobody is given before the server binds it, seconds later: from BELOW the range the system takes the ports
 * of outgoing connections from (32768 up on Linux, 49152 on Windows and a Mac). One asked for as `port: 0` comes from that range, and a
 * connection of a mongod beside it had it by then: "the setup console cannot listen (Address already in use)", 2026-12-31.
 */
const given = new Set<number>()
function freePort(): number {
  for (let tries = 0; tries < 200; tries++) {
    const port = 20_000 + Math.floor(Math.random() * 12_000)
    if (given.has(port)) continue
    try {
      Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true)
    } catch { continue }
    given.add(port)
    return port
  }
  throw new Error('no free port between 20000 and 32000')
}

export async function until<T>(what: string, f: () => Promise<T | false | null | undefined> | T | false | null | undefined, ms = 60_000, every = 50): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(every)
  }
}

export interface Asked { ok: boolean; fault?: string; kind?: string | null; reason?: string; held?: Array<{ what: string; name: string }> }

/** One write the database was sent, and by which process. */
export interface Write { at: number; pid: number | null; port: number; what: string }

const WRITES = ['insert', 'update', 'delete', 'findAndModify', 'findandmodify', 'createIndexes', 'create', 'drop', 'dropIndexes', 'collMod']

export class Supervised {
  readonly scratch = mkdtempSync(join(tmpdir(), 'lgrho-'))
  readonly root = join(this.scratch, 'r')
  readonly data = join(this.scratch, 'd')
  readonly mongodPort = freePort()
  readonly consolePort = freePort()
  /** The one way in this test uses: the setup console's ingress, on loopback. The LAN's listens on every address. */
  readonly url = `http://127.0.0.1:${this.consolePort}`
  private proc: ReturnType<typeof Bun.spawn> | null = null
  private env: Record<string, string> = {}
  private cookie = ''
  /** Which process held each local port towards the database, as the system said. */
  private owners = new Map<number, number>()
  log = ''

  /**
   * `soonMs`: how soon after its start an API that ends by itself keeps its leases (`instance.rs#SOON`), whose ten minutes no
   * test waits for. Left out, the ten minutes.
   */
  constructor(private o: { soonMs?: number } = {}) {}

  private home(version: string): string {
    return join(this.root, 'versions', version)
  }

  private install(version: string, pkg: string): void {
    const home = this.home(version)
    mkdirSync(join(home, 'bin'), { recursive: true })
    symlinkSync(pkg, join(home, 'package'), WIN ? 'junction' : 'dir')
    const bun = join(home, 'bin', WIN ? 'bun.exe' : 'bun')
    try { linkSync(process.execPath, bun) } catch { copyFileSync(process.execPath, bun) } // another disk
    writeFileSync(join(home, 'HOME.json'), JSON.stringify({
      name: 'lgr-server', version, target: WIN ? 'windows-x64' : process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64', supto: '1',
      apiKnowsStandby: true, oldestSupervisor: BEFORE, oldestApi: BEFORE, readsBack: BEFORE, oldestDesktop: null, files: 1, bytes: 1,
    }))
  }

  /** The update state, as the helper writes it. The attempt marked: before a handover, until it is confirmed. */
  state(of: { current: string; attempting: boolean }): void {
    const file = join(this.root, 'update', 'state.json')
    mkdirSync(join(this.root, 'update'), { recursive: true })
    writeFileSync(`${file}.t`, JSON.stringify({
      current: of.current, lastKnownGood: BEFORE, previous: '', failed: [],
      attempting: of.attempting ? { version: NEXT, from: BEFORE, at: Math.floor(Date.now() / 1000), by: 'helper' } : null,
    }))
    renameSync(`${file}.t`, file)
  }

  async create(): Promise<void> {
    if (!existsSync(EXE)) throw new Error(`no ${EXE}: cargo build --features two-real`)
    const pkg = resolve(REPO, process.env.LGR_SERVER_PACKAGE ?? join('dist', 'lgr-server'))
    for (const v of [BEFORE, NEXT]) this.install(v, pkg)
    this.state({ current: BEFORE, attempting: false })
    mkdirSync(join(this.data, 'config'), { recursive: true })
    writeFileSync(join(this.data, 'config', 'api.env'), [
      `MONGOD_PORT=${this.mongodPort}`, `SETUP_PORT=${this.consolePort}`, 'MONGOD_CACHE_GB=0.25', `OAUTH_FRONTEND_URL=${this.url}`, '',
    ].join('\n'))
    for (const k of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'ProgramData', 'LANG']) if (process.env[k]) this.env[k] = process.env[k]!
    Object.assign(this.env, {
      LGR_SERVER_ROOT: this.root,
      LGR_SERVER_DATA: this.data,
      LGR_SERVER_MONGOD: process.env.LGR_SERVER_MONGOD ?? await MongoBinary.getPath(),
      LGR_SERVER_PIPE: `\\\\.\\pipe\\lgrho-${process.pid}-${this.mongodPort}`,
      LGR_SERVER_SOCKET: join(this.scratch, 's.sock'),
      ...(this.o.soonMs === undefined ? {} : { LGR_TWO_REAL_SOON_MS: String(this.o.soonMs) }),
    })
  }

  /** `lgr-server run` of `version`, as the service manager starts what the pointer names, until its API serves. */
  async start(version: string): Promise<void> {
    this.env.LGR_SERVER_HOME = this.home(version)
    const proc = Bun.spawn([EXE, 'run'], { env: this.env, stdout: 'ignore', stderr: 'pipe' })
    this.proc = proc
    void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) this.log = (this.log + new TextDecoder().decode(c)).slice(-60_000) })()
    await until('the server to serve', async () => {
      if (proc.exitCode !== null) throw new Error(`lgr-server exited with ${proc.exitCode}:\n${this.log.slice(-4000)}`)
      return existsSync(join(this.data, 'keys', 'setup-token')) && (await this.open().catch(() => false)) && (await this.call('GET', '/api/health').then(r => r.status === 200, () => false))
    }, 120_000, 200).catch(e => { throw new Error(`${e.message}\n${this.log.slice(-4000)}\n${this.apiLog().slice(-3000)}`) })
  }

  apiLog(): string {
    try { return readFileSync(join(this.data, 'logs', 'api.log'), 'utf8') } catch { return '' }
  }

  /** The console's session: what every request through it carries. */
  private async open(): Promise<boolean> {
    const token = readFileSync(join(this.data, 'keys', 'setup-token'), 'utf8').trim()
    const r = await fetch(`${this.url}/__lgr/setup/session`, { method: 'POST', body: JSON.stringify({ token }) })
    this.cookie = r.headers.get('set-cookie')?.split(';')[0] ?? ''
    return r.status === 204
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { cookie: this.cookie, ...extra }
  }

  call(method: string, path: string, o: { token?: string; body?: unknown; key?: string; ms?: number } = {}): Promise<Response> {
    return fetch(`${this.url}${path}`, {
      method,
      headers: this.headers({
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.key ? { 'idempotency-key': o.key } : {}),
        ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
      }),
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      signal: AbortSignal.timeout(o.ms ?? 60_000),
    })
  }

  /** ⚠ Never `spawnSync`: the printer and the till's bridge run in this process. */
  async cli(...args: string[]): Promise<string> {
    const p = Bun.spawn([EXE, ...args], { env: this.env, stdout: 'pipe', stderr: 'pipe' })
    const [out] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return out
  }

  async status(): Promise<any> {
    return JSON.parse(await this.cli('status', '--json'))
  }

  /** Asks the supervisor's driver, and waits for its answer. */
  async ask(what: { do: 'standBy'; version: string } | { do: 'handOver'; waits?: number }, ms = 120_000): Promise<Asked> {
    const [ask, answer] = [join(this.data, 'two-real.ask'), join(this.data, 'two-real.answer')]
    rmSync(answer, { force: true })
    writeFileSync(`${ask}.t`, JSON.stringify(what))
    renameSync(`${ask}.t`, ask)
    return until(`the answer to ${what.do}`, () => existsSync(answer) && JSON.parse(readFileSync(answer, 'utf8')) as Asked, ms, 10)
  }

  /** NEXT's API started beside the one that serves, proven, and the attempt at it marked. Its process. */
  async standBy(): Promise<number> {
    const asked = await this.ask({ do: 'standBy', version: NEXT })
    if (!asked.ok) throw new Error(`no standby: ${asked.reason}`)
    const proven = await until('the standby to be proven', async () => {
      const { standby } = await this.status()
      if (['ended', 'refused'].includes(standby.state)) throw new Error(`the standby: ${JSON.stringify(standby)}\n${this.apiLog().slice(-3000)}`)
      return standby.state === 'proven' && standby
    }, 180_000, 200)
    this.state({ current: BEFORE, attempting: true })
    return proven.pid
  }

  /** The process of the API that serves. */
  async pid(): Promise<number> {
    return until('the API to run', async () => {
      const s = await this.status()
      return s.api?.ok === true && (s.api.pid as number)
    })
  }

  async stop(): Promise<void> {
    if (!this.proc) return
    await this.cli('stop')
    const ended = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(60_000).then(() => false)])
    if (!ended) { this.proc.kill('SIGKILL'); await this.proc.exited }
    this.proc = null
  }

  /** The supervisor, its API and its database end at one moment, none of them told. */
  async powerCut(): Promise<void> {
    const { children } = await this.status()
    this.proc!.kill('SIGKILL')
    // On Windows they end with it, by its jobs; on Linux nothing here takes them with it, as the service's cgroup does.
    for (const { pid } of children) if (pid) try { process.kill(pid, 'SIGKILL') } catch { /* it has ended */ }
    await this.proc!.exited
    this.proc = null
  }

  async remove(): Promise<void> {
    await this.stop().catch(() => undefined)
    // Windows lets go of a process's files a moment after it.
    for (let i = 0; i < 20; i++) { try { rmSync(this.scratch, { recursive: true, force: true }); return } catch { await Bun.sleep(250) } }
  }

  secret(file: 'mongo.env' | 'api-secrets.env', name: string): string {
    const line = readFileSync(join(this.data, 'keys', file), 'utf8').split(/\r?\n/).find(l => l.startsWith(`${name}=`))
    if (!line) throw new Error(`${file} has no ${name}`)
    return line.slice(name.length + 1)
  }

  mongoUri(db = 'lgr'): string {
    return `mongodb://lgr-admin:${encodeURIComponent(this.secret('mongo.env', 'MONGO_ADMIN_PASSWORD'))}@127.0.0.1:${this.mongodPort}/${db}?directConnection=true&authSource=admin`
  }

  get nodeId(): string {
    return JSON.parse(readFileSync(join(this.data, 'state', 'node.json'), 'utf8')).nodeId
  }

  /** Which process holds each port towards the database now: added to what was seen before. */
  async lookAtPorts(): Promise<void> {
    const p = Bun.spawn(WIN ? ['netstat', '-ano', '-p', 'TCP'] : ['ss', '-tnpH'], { stdout: 'pipe', stderr: 'ignore' })
    for (const line of (await new Response(p.stdout).text()).split('\n')) {
      const m = WIN ? line.match(/^\s*TCP\s+127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:(\d+)\s+\S+\s+(\d+)/) : line.match(/127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:(\d+)\s+.*pid=(\d+)/)
      if (m && Number(m[2]) === this.mongodPort && Number(m[3]) > 0) this.owners.set(Number(m[1]), Number(m[3]))
    }
  }

  /**
   * Everything the database is sent from now on, by the process that sent it: mongod writes each operation in its log with
   * the port it came from. Watched from outside both APIs, so neither has to say what it did.
   */
  async watchWrites(): Promise<{ stop: () => Promise<Write[]> }> {
    const db = mongoose.connection.getClient().db('admin')
    await db.command({ profile: 0, slowms: -1, sampleRate: 1 })
    const file = join(this.data, 'logs', 'mongod.log')
    const from = statSync(file).size
    let looking = true
    const looks = (async () => { while (looking) { await this.lookAtPorts(); await Bun.sleep(150) } })()
    return {
      stop: async () => {
        await db.command({ profile: 0, slowms: 100, sampleRate: 1 })
        looking = false
        await looks
        const size = statSync(file).size
        const bytes = Buffer.alloc(size - from)
        const fd = openSync(file, 'r')
        try { for (let read = 0; read < bytes.length;) { const n = readSync(fd, bytes, read, bytes.length - read, from + read); if (!n) break; read += n } } finally { closeSync(fd) }
        const out: Write[] = []
        for (const line of bytes.toString('utf8').split('\n')) {
          if (!line.includes('"Slow query"')) continue
          let e: any
          try { e = JSON.parse(line) } catch { continue }
          const { command = {}, remote = '', ns = '', type } = e.attr ?? {}
          const cmd = WRITES.find(w => w in command) ?? (['insert', 'update', 'remove'].includes(type) ? type : null)
          if (!cmd || /^(local|config|admin)\./.test(ns)) continue
          const port = Number(String(remote).split(':').at(-1))
          out.push({ at: new Date(e.t.$date).getTime(), pid: this.owners.get(port) ?? null, port, what: `${cmd} ${ns}` })
        }
        return out
      },
    }
  }
}

/** A till's bridge, as the web app keeps one (`useFiscalBridge.ts`): it relays each command to its device, and comes back. */
export class TillBridge {
  readonly sim = new EltradeSimulator()
  /** When each registration was answered, and how each socket closed. */
  readonly registered: number[] = []
  readonly closed: Array<{ at: number; code: number }> = []
  private ws: WebSocket | null = null
  private over = false
  private away = false

  constructor(private server: Supervised, private orgId: string, private token: string, serial: string) {
    this.sim.serial = serial
  }

  async open(): Promise<void> {
    const before = this.registered.length
    this.connect(0)
    await until(`the bridge of ${this.sim.serial} to register`, () => this.registered.length > before, 30_000)
  }

  private connect(attempt: number): void {
    const ws = new WebSocket(`${this.server.url.replace('http', 'ws')}/ws/fiscal-bridge`, { headers: this.server.headers() } as any)
    this.ws = ws
    let answered = false
    ws.onopen = () => ws.send(JSON.stringify({ type: 'fiscal:bridge:register', deviceNumber: this.sim.serial, orgId: this.orgId, token: this.token, instanceId: `tab-${this.sim.serial}` }))
    ws.onmessage = async (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.type === 'fiscal:bridge:registered') { answered = true; this.registered.push(Date.now()) }
      if (msg.type !== 'fiscal:command') return
      const frame = Buffer.from(msg.frame, 'base64')
      const collector = new IslResponseCollector(frame[2])
      const answer = await this.sim.exchange(frame).catch(() => null)
      if (!answer || ws.readyState !== WebSocket.OPEN) return
      collector.push(new Uint8Array(answer))
      ws.send(JSON.stringify({ type: 'fiscal:response', commandId: msg.commandId, frame: Buffer.from(collector.bytes()).toString('base64') }))
    }
    ws.onclose = (e: any) => {
      this.closed.push({ at: Date.now(), code: e.code })
      if (this.over) return
      // 1012, a server that starts again: at once (FR-24.44).
      const next = answered ? 0 : attempt + 1
      setTimeout(() => { if (!this.over && !this.away) this.connect(next) }, e.code === 1012 ? 0 : Math.min(1000 * 2 ** next, 30_000))
    }
    ws.onerror = () => undefined // its close follows
  }

  /** From its next close on it does not come back, until {@link comesBack}. */
  staysAway(): void {
    this.away = true
  }

  comesBack(): void {
    this.away = false
    this.connect(0)
  }

  close(): void {
    this.over = true
    this.ws?.close()
  }

  /** The receipts the device closed. */
  get receipts() {
    return this.sim.receipts.filter(r => !r.voided)
  }
}
