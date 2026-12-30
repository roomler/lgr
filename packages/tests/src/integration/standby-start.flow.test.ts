/**
 * B51 (FR-20.20, `docs/architecture/updates-without-a-gap.md`, "An API that starts beside the one that runs", the
 * handover's steps 4 and 5, rows 5 to 7): a real master process started as a STANDBY (`LGR_API_MODE=standby`), as the
 * supervisor starts the next version's API beside the one that serves, on a database the version before left.
 *
 * Proven on the database itself, by its change stream from before the start to after the stop: the standby writes
 * nothing (the database holds no marked step to run), builds no index and no collection, starts no scheduler (so takes
 * no lease), opens no device and accepts no bridge. And by what it answers: its status says standby, its version and a
 * check of itself that passed, and a step that waits and is not marked fails that check and is never run; so does a
 * declared index missing over documents, which its serve would build with no bound (B51 mend 1).
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import type { MongoMemoryReplSet } from 'mongodb-memory-server'
import { mongoose } from 'db/connection'
import { declaredIndexSpecs } from 'db/indexes/verify'
import { FiscalDevice, Org, OrgHome } from 'db/models'
import { checksumOf, COLLECTION } from 'migrations/runner'
import { MIGRATIONS } from 'migrations/registry'
import { startNode, startReplSet, type Node } from '../two-node/harness'
import { apiModeFromEnv, isStandby, serve, standbyRefusal, startAs, type ServeSteps } from '../../../api/src/front/standby'

const { MongoClient, ObjectId } = mongoose.mongo
type Client = InstanceType<typeof MongoClient>

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const SECRET = random()
const VERSION = '9.9.9'
const FRONT = { 'x-lgr-front': SECRET, 'x-lgr-source': 'console' }

let scratch: string
let mongo: MongoMemoryReplSet
let client: Client

beforeAll(async () => {
  // Short: an AF_UNIX path is limited to 108 bytes, on Windows as everywhere.
  scratch = mkdtempSync(join(tmpdir(), 'lgr-sb-'))
  mongo = await startReplSet()
  client = await MongoClient.connect(mongo.getUri())
}, 120_000)

afterAll(async () => {
  await client?.close()
  await mongo?.stop()
  rmSync(scratch, { recursive: true, force: true })
})

/**
 * A database as the version before left it: its migrations recorded (but `missing`), and an org, with the indexes its
 * model declares (as the version before built them), unless `indexes: false`: one this version's serve would build.
 */
async function versionBefore(name: string, missing: string[] = [], o: { indexes?: boolean } = {}): Promise<void> {
  const db = client.db(name)
  await db.collection(COLLECTION).insertMany(MIGRATIONS.filter(m => !missing.includes(m.id)).map(m => ({
    _id: m.id as any, description: m.description, appliedAt: new Date(), durationMs: 1, appVersion: '9.9.8', checksum: checksumOf(m),
  })))
  await db.collection('orgs').insertOne({ _id: new ObjectId(), name: 'Standby Shop', slug: 'standby-shop', createdAt: new Date(), updatedAt: new Date() })
  if (o.indexes !== false) await db.collection('orgs').createIndexes(declaredIndexSpecs(Org) as any)
}

/** The indexes these models declare, built in the database as the version before built them over its documents. */
async function builtAsBefore(name: string, ...models: Array<typeof FiscalDevice | typeof OrgHome>): Promise<void> {
  for (const m of models) await client.db(name).collection(m.collection.collectionName).createIndexes(declaredIndexSpecs(m) as any)
}

/** Each collection's index names, sorted. */
async function indexesOf(name: string): Promise<Record<string, string[]>> {
  const db = client.db(name)
  const out: Record<string, string[]> = {}
  for (const c of (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).sort()) {
    out[c] = (await db.collection(c).indexes()).map(i => String(i.name)).sort()
  }
  return out
}

/** Every change the database records from now until `stop()`: a write, a collection or an index made. */
async function watch(name: string): Promise<{ stop: () => Promise<string[]> }> {
  const stream = client.db(name).watch([], { showExpandedEvents: true })
  const seen: string[] = []
  // The cursor is made on the server now: nothing the standby writes after this is missed.
  const early: any = await stream.tryNext()
  if (early) seen.push(`before the start: ${early.operationType}`)
  return {
    async stop() {
      try {
        for (let quiet = 0; quiet < 3;) {
          const e: any = await stream.tryNext()
          if (e) seen.push(`${e.operationType} ${e.ns?.coll ?? ''}`.trim())
          else quiet++
        }
      } finally {
        await stream.close()
      }
      return seen
    },
  }
}

const NODE_ID = 'master-standbyflowtest23'

/** A master started as the supervisor starts a standby beside the API that serves. */
async function standby(name: string, socket: string, env: Record<string, string> = {}): Promise<Node> {
  return startNode('master', scratch, {
    mongoUri: mongo.getUri(name),
    env: {
      ...env,
      LGR_API_MODE: 'standby',
      LGR_FRONT_SECRET: SECRET,
      LGR_CONTROL_SOCKET: socket,
      LGR_MIGRATIONS_CONTRACT: 'hold',
      LGR_SERVER_VERSION: VERSION,
      LGR_NODE_ID: NODE_ID,
      LGR_STOP_WAIT_MS: '3000',
    },
    probeHeaders: FRONT,
  })
}

/** Over the API's control socket, as the supervisor talks to it. */
const control = (socket: string, path: string, init: RequestInit = {}) =>
  fetch(`http://lgr-api${path}`, { ...init, unix: socket, headers: { 'x-lgr-front': SECRET } } as any)

/** Stops it as the supervisor does, through its control socket (SIGTERM ends Bun at once on Windows). */
async function stopThrough(socket: string, node: Node): Promise<void> {
  expect((await control(socket, '/stop', { method: 'POST' })).status).toBe(202)
  await node.exited
}

describe('B51: an API started as a standby', () => {
  test('connected, it builds no index, starts no scheduler, takes no lease, accepts no bridge, and writes nothing; its status and its check say so', async () => {
    const name = 'standby'
    await versionBefore(name)
    // FR-20.152: an ask for the way back whose hour is over. The API that serves writes its end down, and a standby does not.
    await client.db(name).collection('node_state').insertOne({ _id: 'wayBackAsk' as any, value: { open: { ask: 'an-ask-1', orgId: String(new ObjectId()), from: '9.9.8', to: '9.9.7', askedAt: new Date(Date.now() - 2 * 3600_000), up: 0 }, last: null } })
    const indexesBefore = await indexesOf(name)
    const changes = await watch(name)
    const socket = join(scratch, 'a.sock')
    const node = await standby(name, socket)
    let stopped = false
    try {
      // The proof the supervisor makes on loopback: the health page and the web app's first page.
      expect((await fetch(`${node.url}/api/health`, { headers: FRONT })).status).toBe(200)
      expect((await fetch(`${node.url}/`, { headers: FRONT })).status).not.toBe(503)
      // Nothing else: a write, another read, a socket (a fiscal bridge's).
      for (const [method, path, headers] of [
        ['POST', '/api/auth/login', {}],
        ['GET', '/api/auth/me', {}],
        ['GET', '/api/org/000000000000000000000000/fiscal-devices', {}],
        ['GET', '/ws/fiscal-bridge', { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }],
        ['GET', '/ws/desktop', {}],
      ] as const) {
        const r = await fetch(`${node.url}${path}`, { method, headers: { ...FRONT, ...headers }, ...(method === 'POST' ? { body: '{}' } : {}) })
        expect({ path, status: r.status }).toEqual({ path, status: 503 })
        expect((await r.json()).code).toBe('standby')
      }

      // Its control socket: what reads, and the stop. Nothing that writes or hands out what it captured.
      for (const [method, path] of [['POST', '/backup'], ['POST', '/migrations/release'], ['GET', '/replication'], ['POST', '/replication/page']] as const) {
        expect({ path, status: (await control(socket, path, { method })).status }).toEqual({ path, status: 404 })
      }
      // A normal start begins its schedulers 100 ms after it listens, each first tick at once: give them time to show.
      await Bun.sleep(1500)
      const status = await (await control(socket, '/status')).json() as any
      expect(status.standby.mode).toBe('standby')
      expect(status.standby.version).toBe(VERSION)
      expect(status.standby.phase).toBe('ready')
      expect(status.standby.check.ok).toBe(true)
      expect(status.standby.check.problems).toEqual([])
      expect(status.standby.check.database).toBe(true)
      expect(status.standby.check.migrations).toEqual({ run: [], held: [], waiting: [] })
      expect(status.standby.check.models.failed).toEqual([])
      expect(status.standby.check.models.read).toBeGreaterThan(50)
      // The org the version before wrote, read through this version's model.
      expect(status.standby.check.models.found).toBeGreaterThanOrEqual(1)
      // Every declared index of a collection that holds documents is there: its serve builds none (B51 mend 1).
      expect(status.standby.check.indexes).toEqual({ missing: [] })
      expect(status.migrations.standby).toMatchObject({ applied: [], caughtUp: [], waiting: [] })
      expect(status.schedulers).toEqual([])
      expect(status.wayBackAsk).toBeNull()
      expect(status.indexes).toBeNull()
      expect(status.fiscalInFlight).toBe(0)

      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }

    // From before its start to after its stop: not one write, collection or index.
    expect(await changes.stop()).toEqual([])
    const db = client.db(name)
    const collections = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).sort()
    expect(collections).toEqual([COLLECTION, 'node_state', 'orgs'])
    expect(await indexesOf(name)).toEqual(indexesBefore)
    expect(await db.collection(COLLECTION).countDocuments()).toBe(MIGRATIONS.length)
  }, 240_000)

  test('a step that waits and is not marked fails its check, is said, and is never run (row 7)', async () => {
    const name = 'standby-waits'
    const last = MIGRATIONS[MIGRATIONS.length - 1].id
    await versionBefore(name, [last])
    const changes = await watch(name)
    const socket = join(scratch, 'b.sock')
    const node = await standby(name, socket)
    let stopped = false
    try {
      const status = await (await control(socket, '/status')).json() as any
      expect(status.standby.check.ok).toBe(false)
      expect(status.standby.check.migrations.waiting).toEqual([last])
      expect(status.standby.check.problems.join(' ')).toContain('switched to by a restart')
      expect(status.migrations.standby.waiting).toEqual([last])
      expect(status.migrations.standby.applied).toEqual([])
      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }
    expect(await changes.stop()).toEqual([])
    expect(await client.db(name).collection(COLLECTION).findOne({ _id: last as any })).toBeNull()
  }, 240_000)

  test('a declared index missing over documents, which no marked step built, fails its check: its serve would build it with no bound (row 7)', async () => {
    const name = 'standby-index'
    // The version before kept its org, and never built the index this version declares on it.
    await versionBefore(name, [], { indexes: false })
    const changes = await watch(name)
    const socket = join(scratch, 'e.sock')
    const node = await standby(name, socket)
    let stopped = false
    try {
      const status = await (await control(socket, '/status')).json() as any
      expect(status.standby.check.ok).toBe(false)
      expect(status.standby.check.migrations.waiting).toEqual([])
      expect(status.standby.check.indexes.missing).toEqual([{ model: 'Org', index: 'slug_1' }])
      expect(status.standby.check.problems.join(' ')).toContain('Org slug_1')
      expect(status.standby.check.problems.join(' ')).toContain('switched to by a restart')
      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }
    // Read only: the check built nothing.
    expect(await changes.stop()).toEqual([])
    expect((await client.db(name).collection('orgs').indexes()).map(i => i.name)).toEqual(['_id_'])
  }, 240_000)
})

/**
 * B51 step 3 (the design's step 10, rows 10 and 94): the supervisor's word to serve, on the control socket. A real master
 * started as a standby, beside a printer on the shop's network that the API before it held over TCP (a listener on
 * loopback, which a server that is not a production one may reach: `fiscal/tcp-target.ts`), and a printer of an org
 * whose home is another server.
 */
describe('B51: told to serve', () => {
  let printer: Server
  let port = 0
  let accepted = 0
  const sockets: Socket[] = []
  beforeAll(async () => {
    printer = createServer(s => { accepted++; sockets.push(s); s.on('error', () => undefined) })
    await new Promise<void>(resolve => printer.listen(0, '127.0.0.1', resolve))
    port = (printer.address() as any).port
  })
  afterAll(async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>(resolve => printer.close(() => resolve()))
  })

  test('it serves at its word, with no scheduler started and no device opened before it; then its schedulers, and the printer it held is opened again', async () => {
    const name = 'standby-serve'
    await versionBefore(name)
    const db = client.db(name)
    const here = new ObjectId()
    const away = new ObjectId()
    await db.collection('org_homes').insertMany([
      { orgId: here, home: NODE_ID, epoch: 1, state: 'active', since: new Date() },
      { orgId: away, home: 'master-anotherserver01', epoch: 1, state: 'active', since: new Date() },
    ])
    const tcp = (orgId: InstanceType<typeof ObjectId>, deviceNumber: string) => ({
      _id: new ObjectId(), orgId, deviceNumber, name: deviceNumber, manufacturer: 'datecs', connectionType: 'tcp', connectionParams: { ip: '127.0.0.1', tcpPort: port },
      warehouseId: new ObjectId(), status: 'online', isActive: true, serverHeldAt: new Date(Date.now() - 86_400_000), createdAt: new Date(), updatedAt: new Date(),
    })
    const held = tcp(here, 'DT000001')
    const theirs = tcp(away, 'DT000002')
    await db.collection('fiscaldevices').insertMany([held, theirs])
    // Over documents, the version before built what they declare (the serve refuses to build one there, #1448).
    await builtAsBefore(name, OrgHome, FiscalDevice)
    const socket = join(scratch, 'c.sock')
    const node = await standby(name, socket, { NODE_ENV: 'test', FISCAL_TCP_ALLOW_LOOPBACK: '1' })
    let stopped = false
    try {
      expect((await fetch(`${node.url}/api/auth/me`, { headers: FRONT })).status).toBe(503)
      await Bun.sleep(1500)
      const before = await (await control(socket, '/status')).json() as any
      expect(before.schedulers).toEqual([])
      expect(accepted).toBe(0)

      const told = Date.now()
      const res = await control(socket, '/serve', { method: 'POST' })
      const word = await res.json() as any
      // The design's budget is 30 s from the word to serve to the word that it serves (row 10).
      console.log(`B51 serve: it said that it serves ${Date.now() - told} ms after it was told (${JSON.stringify(word.took)})`)
      expect(Date.now() - told).toBeLessThan(30_000)
      expect(res.status).toBe(200)
      expect(word).toMatchObject({ serving: true, version: VERSION, migrations: { applied: [], caughtUp: [] } })
      // Nothing started and nothing opened before the word: an API ended before it holds no device and runs no job.
      expect(word.atWord).toEqual({ schedulers: 0, devicesOpen: 0 })
      // When it was told, the printer the server held is lost, so a sale waits for it; another home's is not touched.
      const lost = await db.collection('fiscaldevices').findOne({ _id: held._id }) as any
      expect(lost.bridgeLostAt.getTime()).toBeGreaterThanOrEqual(told - 1000)
      expect((await db.collection('fiscaldevices').findOne({ _id: theirs._id }) as any).bridgeLostAt).toBeUndefined()
      // The indexes its standby built none of: built before the word (a collection the version before never made).
      expect((await db.collection('vatregisterentries').indexes()).map(i => i.name)).toEqual(expect.arrayContaining(['vat_row_frozen_unique']))

      // After the word: it answers everything, its writers are given, its schedulers start, the printer opens.
      expect((await fetch(`${node.url}/api/auth/me`, { headers: FRONT })).status).not.toBe(503)
      expect((await control(socket, '/migrations/release', { method: 'POST' })).status).toBe(200)
      let status: any
      for (let i = 0; i < 100; i++) {
        status = await (await control(socket, '/status')).json()
        const d = await db.collection('fiscaldevices').findOne({ _id: held._id }) as any
        if (status.schedulers.length && d.lastCommunicationAt) break
        await Bun.sleep(100)
      }
      expect(status.standby).toBeUndefined()
      expect(status.schedulers.length).toBeGreaterThan(5)
      // Another home's printer is never opened: given the time it would take, still the one connection.
      await Bun.sleep(1500)
      expect(accepted).toBe(1)
      const opened = await db.collection('fiscaldevices').findOne({ _id: held._id }) as any
      expect(opened.serverHeldAt).toBeInstanceOf(Date)
      expect(opened.lastCommunicationAt.getTime()).toBeGreaterThanOrEqual(told)
      // Asked again: it serves.
      expect(await (await control(socket, '/serve', { method: 'POST' })).json()).toMatchObject({ serving: true })
      // B48: each ask under its own name. A helper from before the settle goes back for whatever stands under the way back's.
      for (const [kind, name, other] of [[undefined, 'wayBackAsk', 'settleAsk'], ['settle', 'settleAsk', 'wayBackAsk']] as const) {
        const open = { ...(kind ? { kind, waysBack: 0 } : {}), ask: `an-ask-${name}`, orgId: String(here), from: '9.9.8', to: '9.9.7', name: 'Ivan', reason: 'x', askedAt: new Date(), up: uptime() * 1000 }
        await db.collection('node_state').updateOne({ _id: 'wayBackAsk' as any }, { $set: { value: { open, last: null } } }, { upsert: true })
        const said = await (await control(socket, '/status')).json() as any
        expect([name, said[name]?.ask, said[other]]).toEqual([name, `an-ask-${name}`, null])
      }
      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }
  }, 240_000)

  test('with a step that waits and is not marked it does not serve: it stays a standby, and starts nothing', async () => {
    const name = 'standby-serve-waits'
    const last = MIGRATIONS[MIGRATIONS.length - 1].id
    await versionBefore(name, [last])
    // A printer the API before held over TCP, of an org whose home is here: a refused serve does not mark it lost.
    const db = client.db(name)
    const here = new ObjectId()
    await db.collection('org_homes').insertOne({ orgId: here, home: NODE_ID, epoch: 1, state: 'active', since: new Date() })
    const held = {
      _id: new ObjectId(), orgId: here, deviceNumber: 'DT000003', name: 'DT000003', manufacturer: 'datecs', connectionType: 'tcp', connectionParams: { ip: '127.0.0.1', tcpPort: port },
      warehouseId: new ObjectId(), status: 'online', isActive: true, serverHeldAt: new Date(Date.now() - 86_400_000), createdAt: new Date(), updatedAt: new Date(),
    }
    await db.collection('fiscaldevices').insertOne(held)
    const connections = accepted
    const changes = await watch(name)
    const socket = join(scratch, 'd.sock')
    const node = await standby(name, socket)
    let stopped = false
    try {
      const res = await control(socket, '/serve', { method: 'POST' })
      expect(res.status).toBe(500)
      const answer = await res.json() as any
      expect(answer.serving).toBe(false)
      expect(answer.error).toContain('switched to by a restart')
      await Bun.sleep(1000)
      const status = await (await control(socket, '/status')).json() as any
      expect(status.standby.mode).toBe('standby')
      expect(status.schedulers).toEqual([])
      expect((await fetch(`${node.url}/api/auth/me`, { headers: FRONT })).status).toBe(503)
      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }
    expect(await changes.stop()).toEqual([])
    expect((await db.collection('fiscaldevices').findOne({ _id: held._id }) as any).bridgeLostAt).toBeUndefined()
    expect(accepted).toBe(connections)
  }, 240_000)

  test('with a declared index missing over documents it does not serve, and writes nothing: no device marked lost (#1448)', async () => {
    const name = 'standby-serve-index'
    // The version before kept its org, and never built the index this version declares on it.
    await versionBefore(name, [], { indexes: false })
    const db = client.db(name)
    const here = new ObjectId()
    await db.collection('org_homes').insertOne({ orgId: here, home: NODE_ID, epoch: 1, state: 'active', since: new Date() })
    const held = {
      _id: new ObjectId(), orgId: here, deviceNumber: 'DT000004', name: 'DT000004', manufacturer: 'datecs', connectionType: 'tcp', connectionParams: { ip: '127.0.0.1', tcpPort: port },
      warehouseId: new ObjectId(), status: 'online', isActive: true, serverHeldAt: new Date(Date.now() - 86_400_000), createdAt: new Date(), updatedAt: new Date(),
    }
    await db.collection('fiscaldevices').insertOne(held)
    await builtAsBefore(name, OrgHome, FiscalDevice)
    const connections = accepted
    const changes = await watch(name)
    const socket = join(scratch, 'f.sock')
    const node = await standby(name, socket)
    let stopped = false
    try {
      // Told to serve however old the supervisor's last status was: the serve reads the indexes itself.
      const res = await control(socket, '/serve', { method: 'POST' })
      expect(res.status).toBe(500)
      const answer = await res.json() as any
      expect(answer.serving).toBe(false)
      expect(answer.error).toContain('Org slug_1')
      expect(answer.error).toContain('switched to by a restart')
      expect(Object.keys(answer.took)).toEqual(['database', 'migrate', 'indexCheck'])
      const status = await (await control(socket, '/status')).json() as any
      expect(status.standby.mode).toBe('standby')
      expect(status.schedulers).toEqual([])
      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }
    expect(await changes.stop()).toEqual([])
    expect((await db.collection('fiscaldevices').findOne({ _id: held._id }) as any).bridgeLostAt).toBeUndefined()
    expect((await db.collection('orgs').indexes()).map(i => i.name)).toEqual(['_id_'])
    expect(accepted).toBe(connections)
  }, 240_000)

  test('with a declared index whose name another index holds, its check passes and it serves: no build makes it, so it refuses nothing (#1448 mend 1)', async () => {
    const name = 'standby-serve-conflict'
    // The version before kept its org, and an operator's `slug_1` that is not unique: the declared one is not there, and
    // MongoDB refuses to build it under that name (error 85) and builds nothing. A restart would find it the same.
    await versionBefore(name, [], { indexes: false })
    const orgs = client.db(name).collection('orgs')
    await orgs.createIndex({ slug: 1 }, { name: 'slug_1' })
    const socket = join(scratch, 'g.sock')
    const node = await standby(name, socket)
    let stopped = false
    try {
      const status = await (await control(socket, '/status')).json() as any
      expect(status.standby.check.indexes).toEqual({ missing: [] })
      expect(status.standby.check.ok).toBe(true)
      const res = await control(socket, '/serve', { method: 'POST' })
      const answer = await res.json() as any
      expect({ status: res.status, serving: answer.serving, error: answer.error }).toEqual({ status: 200, serving: true, error: undefined })
      expect(Object.keys(answer.took)).toEqual(['database', 'migrate', 'indexCheck', 'markLost', 'checks', 'indexes', 'databaseStill'])
      await stopThrough(socket, node)
      stopped = true
    } finally {
      if (!stopped) await node.stop()
    }
    // Nothing built over it: still the operator's, for an operator to drop.
    expect((await orgs.indexes()).map(i => ({ name: i.name, unique: i.unique ?? false }))).toEqual([{ name: '_id_', unique: false }, { name: 'slug_1', unique: false }])
  }, 240_000)

  test('its order: the marked steps, the index check, lost, the checks, the indexes, the writers, the word; only then what follows it', async () => {
    const said: string[] = []
    const log = { info: () => undefined, error: () => undefined }
    let following!: () => void
    const followed = new Promise<void>(resolve => { following = resolve })
    const steps = (fail?: string): ServeSteps => ({
      database: async () => {
        said.push('database')
        if (fail === 'database' || (fail === 'database later' && said.includes('indexes'))) throw new Error('The database does not answer this API')
      },
      markLost: async () => { said.push(`lost ${isStandby()}`) },
      migrate: async () => { said.push('migrate'); return fail === 'waits' ? { applied: [], waiting: ['0099-x'] } : { applied: [], caughtUp: ['0098-y'] } },
      indexCheck: async () => { said.push('indexCheck'); return fail === 'index' ? [{ model: 'VatRegisterEntry', index: 'vat_row_frozen_unique' }] : [] },
      checks: async () => { said.push('checks'); if (fail === 'checks') throw new Error('the journal could not be read') },
      indexes: async () => { said.push('indexes') },
      handlers: () => { said.push(`handlers ${isStandby()}`) },
      atWord: async () => { said.push('atWord'); return { schedulers: 0, devicesOpen: 0 } },
      afterWord: async () => { said.push(`after the word ${isStandby()}`); following() },
    })
    try {
      for (const fail of ['database', 'waits', 'index', 'checks', 'database later']) {
        startAs({ LGR_API_MODE: 'standby' })
        said.length = 0
        const answer = await serve(steps(fail), log)
        expect(answer.serving).toBe(false)
        expect(isStandby()).toBe(true)
        expect(said).not.toContain('handlers true')
        expect(said.some(s => s.startsWith('after the word'))).toBe(false)
        // A serve refused for a step that waits writes nothing: no device marked lost (B51 mend 1).
        if (fail === 'database') expect(said).toEqual(['database'])
        if (fail === 'waits') expect(said).toEqual(['database', 'migrate'])
        // #1448: nor one refused for an index it would build.
        if (fail === 'index') {
          expect(said).toEqual(['database', 'migrate', 'indexCheck'])
          expect(answer.error).toContain('VatRegisterEntry vat_row_frozen_unique')
        }
      }
      startAs({ LGR_API_MODE: 'standby' })
      said.length = 0
      const asked = serve(steps(), log)
      // Asked again while it runs: the same serve.
      expect(serve(steps(), log)).toBe(asked)
      const answer = await asked
      expect(answer).toMatchObject({ serving: true, atWord: { schedulers: 0, devicesOpen: 0 }, migrations: { applied: [], caughtUp: ['0098-y'] } })
      // The answer is out before anything follows the word.
      expect(said).toEqual(['database', 'migrate', 'indexCheck', 'lost true', 'checks', 'indexes', 'database', 'atWord', 'handlers true'])
      await followed
      expect(said.at(-1)).toBe('after the word false')
      expect(await serve(steps(), log)).toMatchObject({ serving: true })
      expect(said.filter(s => s === 'migrate').length).toBe(1)
    } finally {
      startAs({})
    }
  })
})

/**
 * A way to the database that carries everything until the API's words hold `stallAt`, then nothing more: what the API
 * asked there is never answered, so its start stays at that point. '' stalls from the first byte, null at `stall()`.
 */
async function stallingDatabase(stallAt: string | null): Promise<{ port: number; stalled: () => boolean; stall: () => void; close: () => void }> {
  const to = new URL(mongo.getUri().replace('mongodb://', 'http://').split(',')[0]!)
  let stalled = false
  const open = new Set<Socket>()
  const keep = (s: Socket) => { open.add(s); s.on('error', () => {}); s.on('close', () => open.delete(s)) }
  const server = createServer(client => {
    keep(client)
    if (stallAt === '') { stalled = true; return }
    const db = connect(Number(to.port), '127.0.0.1')
    keep(db)
    client.on('data', d => {
      if (stallAt && d.includes(stallAt)) stalled = true
      if (!stalled) db.write(d)
    })
    db.on('data', d => { if (!stalled) client.write(d) })
    client.on('close', () => db.destroy())
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as { port: number }).port, stalled: () => stalled, stall: () => { stalled = true }, close: () => { for (const s of open) s.destroy(); server.close() } }
}

/** An API process that need not come up (`startNode` waits for its health page). */
function startsOnly(socket: string, mongoUri: string, env: Record<string, string>, preload: string[] = []) {
  return Bun.spawn([process.execPath, ...preload.flatMap(p => ['--preload', p]), 'src/unified.ts'], {
    cwd: join(import.meta.dir, '../../../api'),
    env: {
      ...process.env as Record<string, string>, NODE_ENV: 'production', LGR_NODE_ROLE: 'master', LGR_NODE_ID: NODE_ID, MONGODB_URI: mongoUri,
      HOST: '127.0.0.1', PORT: '0', JWT_SECRET: random(), DESKTOP_TOKEN_SECRET: random(), NODE_TOKEN_SECRET: random(), UPLOAD_DIR: join(scratch, 'up'),
      MIGRATIONS_AUTO: 'true', LGR_FRONT_SECRET: SECRET, LGR_CONTROL_SOCKET: socket, LGR_MIGRATIONS_CONTRACT: 'hold', LGR_SERVER_VERSION: VERSION, ...env,
    },
    stdout: 'ignore', stderr: 'ignore',
  })
}

async function until(what: string, cond: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await cond()) return
  throw new Error(`not within ${ms} ms: ${what}`)
}

const phaseOf = async (socket: string): Promise<string | null> =>
  control(socket, '/status').then(async r => (await r.json() as any).standby?.phase ?? null, () => null)

describe('the port of an API is its own (#1642)', () => {
  test('nobody shares it while it serves, and an API that finds its port taken ends, though the other one would share it', async () => {
    await versionBefore('port')
    const shares = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, reusePort: true, fetch: () => new Response('not this one') })
    const theirs = shares(0)
    const [socket, uri] = [join(scratch, 'p.sock'), mongo.getUri('port')]
    const late = startsOnly(socket, uri, { PORT: String(theirs.port) })
    try {
      await until('the one that came second ends', () => late.exitCode !== null)
      // Not 7 nor 8, which the supervisor leaves stopped: it starts it again, on another port.
      expect(late.exitCode).toBe(1)
      const port = theirs.port!
      theirs.stop(true)
      const api = startsOnly(socket, uri, { PORT: String(port) })
      try {
        await until('the API serves', () => fetch(`http://127.0.0.1:${port}/api/health`, { headers: FRONT }).then(r => r.status === 200, () => false))
        let code = 'shared'
        try { shares(port).stop(true) } catch (e: any) { code = e.code }
        expect(code).toBe('EADDRINUSE')
      } finally { api.kill(); await api.exited }
    } finally { theirs.stop(true); late.kill(); await late.exited }
  }, 180_000)
})

describe('B52: a standby answers its supervisor from before it is ready', () => {
  test('before the database answers: it says it starts, refuses the serve and takes the stop; an API with no word opens its control socket no sooner than before', async () => {
    const database = await stallingDatabase('')
    const uri = `mongodb://127.0.0.1:${database.port}/early?directConnection=true`
    const [socket, usual] = [join(scratch, 'e.sock'), join(scratch, 'u.sock')]
    const standing = startsOnly(socket, uri, { LGR_API_MODE: 'standby' })
    const normal = startsOnly(usual, uri, {})
    try {
      await until('the standby answers its status', async () => (await phaseOf(socket)) === 'starting')
      const status = await (await control(socket, '/status')).json() as any
      expect(status).toMatchObject({ ok: false, pid: standing.pid, standby: { mode: 'standby', version: VERSION, phase: 'starting', check: null } })
      const refused = await control(socket, '/serve', { method: 'POST' })
      expect(refused.status).toBe(500)
      expect(await refused.json()).toMatchObject({ serving: false, code: 'standby_starting', phase: 'starting' })
      // The one that starts as today is as far (both wait for the database), and has no socket yet.
      await until('the normal start waits for the database', () => database.stalled())
      await Bun.sleep(1500)
      expect(normal.exitCode).toBeNull()
      expect(existsSync(usual)).toBe(false)
      expect((await control(socket, '/stop', { method: 'POST' })).status).toBe(202)
      expect(await standing.exited).toBe(0)
    } finally {
      standing.kill()
      normal.kill()
      await Promise.all([standing.exited, normal.exited])
      database.close()
    }
  }, 120_000)

  test('while it reads which migrations ran it only starts: no marked step runs, so its three minutes go on', async () => {
    const name = 'standby-reads'
    await versionBefore(name)
    const database = await stallingDatabase(COLLECTION)
    const socket = join(scratch, 'r.sock')
    const node = startsOnly(socket, `mongodb://127.0.0.1:${database.port}/${name}?directConnection=true`, { LGR_API_MODE: 'standby' })
    try {
      await until('it reads the migrations', async () => database.stalled() && (await phaseOf(socket)) !== null)
      await Bun.sleep(1000)
      expect(await phaseOf(socket)).toBe('starting')
    } finally {
      node.kill()
      await node.exited
      database.close()
    }
  }, 120_000)

  test('told to serve while the database cannot be reached, it refuses in seconds, writes nothing, and stays a standby', async () => {
    const name = 'standby-db-away'
    await versionBefore(name)
    const database = await stallingDatabase(null)
    const socket = join(scratch, 'd.sock')
    const node = startsOnly(socket, `mongodb://127.0.0.1:${database.port}/${name}?directConnection=true`, { LGR_API_MODE: 'standby' })
    try {
      await until('it is ready', async () => (await phaseOf(socket)) === 'ready')
      database.stall()
      const asked = Date.now()
      const refused = await control(socket, '/serve', { method: 'POST', signal: AbortSignal.timeout(20_000) })
      expect(refused.status).toBe(500)
      const answer = await refused.json() as any
      expect(answer).toMatchObject({ serving: false, version: VERSION })
      expect(answer.error).toContain('The database does not answer this API')
      expect(Date.now() - asked).toBeLessThan(10_000)
    } finally {
      node.kill()
      await node.exited
      database.close()
    }
  }, 120_000)

  test('while its marked steps run it says so, refuses the serve, holds no lease and touches no fiscal device', async () => {
    const name = 'standby-steps'
    await versionBefore(name)
    await builtAsBefore(name, FiscalDevice)
    const device = { _id: new ObjectId(), orgId: new ObjectId(), name: 'Printer', serverHeldAt: new Date(), connectionType: 'tcp', isActive: true }
    await client.db(name).collection(FiscalDevice.collection.collectionName).insertOne(device)
    const changes = await watch(name)
    const ends = join(scratch, 'step-ends')
    const socket = join(scratch, 's.sock')
    const node = startsOnly(socket, mongo.getUri(name), { LGR_API_MODE: 'standby', LGR_TEST_STEP_ENDS_AT: ends }, [join(import.meta.dir, '../helpers/marked-step-preload.ts')])
    let seen: string[] = []
    try {
      await until('its marked steps run', async () => (await phaseOf(socket)) === 'steps')
      const refused = await control(socket, '/serve', { method: 'POST' })
      expect(refused.status).toBe(500)
      expect(await refused.json()).toMatchObject({ serving: false, code: 'standby_starting', phase: 'steps' })
      // Time for what a serve would start: its schedulers' leases, the devices it marks lost and opens.
      await Bun.sleep(1500)
      expect(await phaseOf(socket)).toBe('steps')
      writeFileSync(ends, '')
      await until('they ended', async () => (await phaseOf(socket)) === 'ready')
      expect((await control(socket, '/stop', { method: 'POST' })).status).toBe(202)
      expect(await node.exited).toBe(0)
    } finally {
      node.kill()
      await node.exited
      seen = await changes.stop()
    }
    // No lease, no device marked or opened: the step's lock and its record, not one other write.
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.filter(w => !w.endsWith(` ${COLLECTION}`))).toEqual([])
    expect(await client.db(name).collection(FiscalDevice.collection.collectionName).findOne({ _id: device._id })).toEqual(device)
  }, 120_000)

  test('a standby whose start fails ends by itself, though its control socket is open', async () => {
    const database = await stallingDatabase('')
    database.close()
    const node = startsOnly(join(scratch, 'f.sock'), `mongodb://127.0.0.1:${database.port}/away?directConnection=true&serverSelectionTimeoutMS=1500`, { LGR_API_MODE: 'standby' })
    try {
      const code = await Promise.race([node.exited, Bun.sleep(60_000).then(() => 'still runs')])
      expect(code).not.toBe('still runs')
      expect(code).not.toBe(0)
    } finally {
      node.kill()
      await node.exited
    }
  }, 90_000)
})

describe('B51: the word that makes a standby, and what it answers', () => {
  test('LGR_API_MODE=standby stands by; no word, or serve, is the start as before; a word it does not know stands by and is said', () => {
    expect(apiModeFromEnv({})).toEqual({ mode: 'serve' })
    expect(apiModeFromEnv({ LGR_API_MODE: '  ' })).toEqual({ mode: 'serve' })
    expect(apiModeFromEnv({ LGR_API_MODE: 'serve' })).toEqual({ mode: 'serve' })
    expect(apiModeFromEnv({ LGR_API_MODE: ' serve ' })).toEqual({ mode: 'serve' })
    expect(apiModeFromEnv({ LGR_API_MODE: 'standby' })).toEqual({ mode: 'standby' })
    expect(apiModeFromEnv({ LGR_API_MODE: 'serve-later' })).toEqual({ mode: 'standby', unknown: 'serve-later' })
  })

  test('a standby answers the proof only, GET or HEAD and no upgrade; an API that serves refuses nothing here', () => {
    const ask = (method: string, path: string, headers: Record<string, string> = {}) => standbyRefusal(new Request(`http://127.0.0.1${path}`, { method, headers }))
    try {
      startAs({ LGR_API_MODE: 'standby' })
      expect(isStandby()).toBe(true)
      for (const path of ['/', '/index.html', '/api/health', '/api/ready', '/API/Health/', '/ui/assets/index.js']) {
        expect({ path, refused: ask('GET', path)?.status ?? null }).toEqual({ path, refused: null })
      }
      expect(ask('HEAD', '/api/health')).toBeUndefined()
      for (const [method, path, headers] of [
        ['POST', '/api/health', {}], ['GET', '/api/auth/me', {}], ['GET', '/login', {}], ['GET', '/ws/tasks', {}],
        ['GET', '/', { upgrade: 'websocket' }], ['OPTIONS', '/api/health', {}], ['GET', '/api/health/../org/x', {}],
      ] as const) {
        expect({ method, path, refused: ask(method, path, headers)?.status }).toEqual({ method, path, refused: 503 })
      }
      startAs({})
      expect(isStandby()).toBe(false)
      expect(ask('POST', '/api/auth/login')).toBeUndefined()
      expect(ask('GET', '/ws/fiscal-bridge', { upgrade: 'websocket' })).toBeUndefined()
    } finally {
      startAs({})
    }
  })
})
