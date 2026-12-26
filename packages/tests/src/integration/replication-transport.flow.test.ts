import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestContact, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { OrgHome, ReplJournal, ServerNode } from 'db/models'
import { forgetAllHomes, homeNewOrg, homeOf } from 'db/home/home'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode, nodeSelf, revokeNodeForOrg } from 'services/biz/node/node.service'
import { preflightReseed } from 'services/biz/move/reseed.service'
import { enableOrgs } from 'services/biz/replication/capture'
import { captureOn, forgetLink } from 'services/biz/replication/engine'
import { pageFor, readPageAsk, readResendAsk, replicationStatus, resendFor } from 'services/biz/replication/control'
import { BSON, buildPage, chainHash, decodePage, encodePage, rejournal, type Page } from 'services/biz/replication/pages'
import { applyPage } from 'services/biz/replication/apply'
import { startControlSocket } from '../../../api/src/front/control-socket'
import { handleUplinkClose, handleUplinkMessage, handleUplinkOpen } from '../../../api/src/websocket/uplink'

/**
 * The mirror's transport (FR-20.64, FR-20.67, plan step P3-2b): the API builds a page over its
 * control socket, the supervisor sends it on the bulk socket, and global applies it and says where
 * the mirror stands. The supervisor's half is Rust (`packages/server/src/replication.rs`); here are
 * the two ends it connects.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const SECRET = 'replication-transport-secret'
const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const saved = {
  role: config.node.role,
  id: (config.node as any).id,
  capture: config.replication.capture,
  registrationFile: config.replication.registrationFile,
}
let n = 0

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.replication as any).capture = saved.capture
  ;(config.replication as any).registrationFile = saved.registrationFile
  forgetLink()
  forgetAllHomes()
  await clearCollections()
}, 60_000)

describe('the capture follows the link (FR-20.54)', () => {
  it('on at Full, off at Control or unregistered, and LGR_REPLICATION overrides either way', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lgr-link-'))
    try {
      const file = join(dir, 'registration.json')
      ;(config.node as any).role = 'master'
      ;(config.replication as any).capture = undefined
      ;(config.replication as any).registrationFile = file
      const now = (write?: string) => {
        if (write !== undefined) writeFileSync(file, write)
        forgetLink()
        return captureOn()
      }
      expect(now()).toBe(false) // unregistered
      expect(now(JSON.stringify({ nodeId: 'master-x', linkLevel: 'full' }))).toBe(true)
      expect(now(JSON.stringify({ nodeId: 'master-x', linkLevel: 'control' }))).toBe(false)
      expect(now('{"linkLev')).toBe(false) // half written: not Full until it reads
      ;(config.replication as any).capture = true
      expect(now()).toBe(true)
      ;(config.replication as any).capture = false
      expect(now(JSON.stringify({ linkLevel: 'full' }))).toBe(false)
      ;(config.node as any).role = 'global'
      ;(config.replication as any).capture = true
      expect(now()).toBe(false)
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("the master's control socket (P3-2b)", () => {
  let dir = ''
  let socket = ''
  let ctl: { close: () => void } | null = null

  beforeEach(() => {
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = 'master-transporttest0000'
    ;(config.replication as any).capture = true
    // Short: an AF_UNIX path is limited to 108 bytes, on Windows as everywhere.
    dir = mkdtempSync(join(tmpdir(), 'lgr-rc-'))
    socket = join(dir, 'api.sock')
    ctl = startControlSocket(socket, SECRET, {
      status: () => ({ ok: true }),
      stop: () => {},
      replication: { status: replicationStatus, page: body => pageFor(readPageAsk(body)), resend: text => resendFor(readResendAsk(text)) },
    })
  })

  afterEach(() => {
    ctl?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  /** As the supervisor asks. */
  const call = (path: string, body?: string, secret: string | null = SECRET) =>
    fetch(`http://lgr-api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      unix: socket,
      headers: { ...(secret ? { 'x-lgr-front': secret } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    } as any)
  const ask = (orgId: unknown, after = 0, afterHash = '') => call('/replication/page', JSON.stringify({ orgId: String(orgId), after, afterHash }))

  async function homed() {
    const org = await createTestOrg({ slug: `transport-${++n}` } as any)
    await homeNewOrg(String(org._id))
    const contact = await createTestContact(org._id as any, { companyName: 'Paged Ltd' })
    await enableOrgs(mongoose.connection.db as any, [org._id])
    return { orgId: org._id, contact }
  }

  it('a page is its bytes and where it ends; from there, nothing; from a hash it never built, a refusal', async () => {
    const { orgId } = await homed()
    const r = await ask(orgId)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('application/x-lgr-page')
    const page = decodePage(new Uint8Array(await r.arrayBuffer()))
    expect(page.rows.map(x => x.coll).sort()).toEqual(['contacts', 'orgs'])
    expect(String(page.toSeq)).toBe(r.headers.get('x-lgr-page-to')!)
    expect(page.chainHash).toBe(r.headers.get('x-lgr-page-hash')!)
    expect(r.headers.get('x-lgr-page-rows')).toBe('2')

    expect((await ask(orgId, page.toSeq, page.chainHash)).status).toBe(204)
    const unknown = await ask(orgId, page.toSeq, 'a'.repeat(64))
    expect(unknown.status).toBe(409)
    expect(await unknown.json()).toMatchObject({ refused: 'chain_unknown' })
  }, 60_000)

  it('a paced supervisor asks for pieces: a page of at most maxBytes, the rest in the next (P3-2c)', async () => {
    const { orgId } = await homed()
    // Two documents (the org and a contact): a byte bound below their sum takes one a page.
    const one = await call('/replication/page', JSON.stringify({ orgId: String(orgId), after: 0, afterHash: '', maxBytes: 64 }))
    expect(one.status).toBe(200)
    const first = decodePage(new Uint8Array(await one.arrayBuffer()))
    expect(first.rows).toHaveLength(1)
    const two = decodePage(new Uint8Array(await (await call('/replication/page', JSON.stringify({ orgId: String(orgId), after: first.toSeq, afterHash: first.chainHash, maxBytes: 64 }))).arrayBuffer()))
    expect(two.rows).toHaveLength(1)
    expect([...first.rows, ...two.rows].map(x => x.coll).sort()).toEqual(['contacts', 'orgs'])
    for (const bad of [0, -1, 1.5, 5 * 1024 * 1024]) {
      expect((await call('/replication/page', JSON.stringify({ orgId: String(orgId), after: 0, afterHash: '', maxBytes: bad }))).status).toBe(400)
    }
  }, 60_000)

  it('a malformed ask is a 400, no secret a 403, and a master not linked at Full sends no page', async () => {
    const { orgId } = await homed()
    expect((await call('/replication/page', JSON.stringify({ orgId: 'nope', after: 0, afterHash: '' }))).status).toBe(400)
    expect((await call('/replication/page', JSON.stringify({ orgId: String(orgId), after: 5, afterHash: '' }))).status).toBe(400)
    expect((await call('/replication/page', JSON.stringify({ orgId: String(orgId), after: 0, afterHash: '' }), null)).status).toBe(403)
    expect((await call('/replication/resend', JSON.stringify({ orgId: String(orgId), coll: 'emaillogs', ids: [1] }))).status).toBe(400)
    ;(config.replication as any).capture = false
    const off = await ask(orgId)
    expect(off.status).toBe(409)
    expect(await off.json()).toMatchObject({ refused: 'not_full' })
  }, 60_000)

  it("global's resend journals a document again, its id keeping its type, and the next page carries it", async () => {
    const { orgId, contact } = await homed()
    const first = decodePage(new Uint8Array(await (await ask(orgId)).arrayBuffer()))
    const before: any = await ReplJournal.findOne({ orgId, coll: 'contacts', docId: contact._id }).lean()
    // As global sends it in a page-ack, passed through by the supervisor untouched.
    const resend = { orgId: String(orgId), coll: 'contacts', ids: BSON.EJSON.serialize([contact._id], { relaxed: false }) }
    const r = await call('/replication/resend', JSON.stringify(resend))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ journaled: 1 })
    const after: any = await ReplJournal.findOne({ orgId, coll: 'contacts', docId: contact._id }).lean()
    expect(after.seq).toBeGreaterThan(before.seq)
    const next = decodePage(new Uint8Array(await (await ask(orgId, first.toSeq, first.chainHash)).arrayBuffer()))
    expect(next.rows.map(x => [x.coll, String(x.id)])).toEqual([['contacts', String(contact._id)]])
  }, 60_000)

  it('the status names each captured org and whether its journal is whole', async () => {
    const { orgId } = await homed()
    const r = await call('/replication')
    expect(r.status).toBe(200)
    const st: any = await r.json()
    expect(st).toMatchObject({ capture: true, journalEpoch: 1 })
    expect(st.orgs).toEqual([expect.objectContaining({ orgId: String(orgId), ready: true })])
  }, 60_000)
})

describe("global's bulk socket (P3-2b)", () => {
  // Global is this process's own database; the master's is a second one on the same replica set.
  let master: any
  beforeAll(() => {
    master = mongoose.connection.getClient().db(`${mongoose.connection.db!.databaseName}-master`)
  })
  beforeEach(async () => {
    ;(config.node as any).role = 'global'
    await master.dropDatabase()
  })
  afterAll(async () => {
    await master.dropDatabase().catch(() => {})
  })

  function fakeWs() {
    const sent: any[] = []
    const closed: Array<{ code?: number; reason?: string }> = []
    return {
      raw: { id: Math.random() },
      send: (s: string) => { sent.push(JSON.parse(s)) },
      close: (code?: number, reason?: string) => { closed.push({ code, reason }) },
      sent,
      closed,
      last: (t: string) => [...sent].reverse().find(m => m.t === t),
    }
  }

  /** A master registered for an org at `linkLevel`, home of it, with its own database journaled. */
  async function linkedMaster(linkLevel: 'full' | 'control' = 'full') {
    const stub = makeNodeStub()
    const org = await createTestOrg({ slug: `bulk-${++n}` } as any)
    const admin = await createTestUser(org._id, { role: 'admin' } as any)
    const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
    await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel }), code } as any, [ENROLL])
    const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
    // The org is homed on the master now: global's copy is the mirror.
    await OrgHome.collection.insertOne({ orgId: org._id, home: stub.nodeId, epoch: 1, state: 'active', since: new Date() } as any)
    forgetAllHomes()
    await master.collection('orgs').insertOne(await mongoose.connection.db!.collection('orgs').findOne({ _id: org._id }))
    const contactId = new mongoose.Types.ObjectId()
    await master.collection('contacts').insertOne({ _id: contactId, orgId: org._id, companyName: 'Mirrored Ltd', type: 'customer' })
    await master.collection('org_homes').insertOne({ orgId: org._id, home: stub.nodeId, epoch: 1, state: 'active' })
    await enableOrgs(master, [org._id])
    return { stub, orgId: org._id, token, contactId }
  }

  async function socket(token: string, ch: 'bulk' | 'interactive' = 'bulk') {
    const ws = fakeWs()
    handleUplinkOpen(ws, ch)
    await handleUplinkMessage(ws, JSON.stringify({ t: 'hello', v: 1, ch, token, bootNonce: 'boot-transport', versions: { app: '0.1.0', protocol: 1 } }))
    return ws
  }

  const pageOf = async (m: { stub: { nodeId: string }; orgId: unknown }, after = 0, afterHash = '') => {
    const built = await buildPage(mongoose.connection.getClient() as any, master, m.orgId, { after, afterHash, nodeId: m.stub.nodeId })
    if (!('bytes' in built)) throw new Error(`no page: ${JSON.stringify(built)}`)
    return built
  }

  /** `p`, or a failure that names what did not come within `ms`: a test that waits on it never hangs (a timeout costs the file its database). */
  const within = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> =>
    Promise.race([p, Bun.sleep(ms).then((): never => { throw new Error(`${what} did not come within ${ms} ms`) })])

  /** `db`, calling `read` each time an apply reads a node's registry row through it: a page's sender once before the org's queue, once in it. */
  const watchingRegistry = (db: any, read: () => void) => new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (prop !== 'collection') return typeof v === 'function' ? v.bind(target) : v
      return (name: string, ...rest: unknown[]) => {
        const coll = target.collection(name, ...rest)
        if (name !== 'nodes') return coll
        return new Proxy(coll, {
          get(c, p) {
            const f = Reflect.get(c, p, c)
            if (p !== 'findOne') return typeof f === 'function' ? f.bind(c) : f
            return async (...args: unknown[]) => {
              const row = await f.apply(c, args)
              read()
              return row
            }
          },
        })
      }
    },
  })

  it('the bulk welcome says where the mirror stands; a page is applied and acknowledged, and the next socket told', async () => {
    const m = await linkedMaster()
    const ws = await socket(m.token)
    const welcome = ws.last('welcome')
    expect(welcome.orgs[0]).toMatchObject({ orgId: String(m.orgId), home: m.stub.nodeId, linkLevel: 'full' })
    expect(welcome.orgs[0].mirror).toEqual({ watermark: 0, chainHash: '', journalEpoch: null, instanceEpoch: null })

    const built = await pageOf(m)
    await handleUplinkMessage(ws, built.bytes)
    expect(ws.last('page-ack')).toMatchObject({ orgId: String(m.orgId), fromSeq: 0, toSeq: built.page.toSeq, watermark: built.page.toSeq, chainHash: built.page.chainHash, applied: 2, resend: [] })
    expect(await mongoose.connection.db!.collection('contacts').findOne({ _id: m.contactId })).toMatchObject({ companyName: 'Mirrored Ltd' })

    // Sent again (the ack was lost): acknowledged, nothing written.
    await handleUplinkMessage(ws, built.bytes)
    expect(ws.last('page-ack')).toMatchObject({ duplicate: true, watermark: built.page.toSeq })

    await handleUplinkClose(ws)
    const again = await socket(m.token)
    expect(again.last('welcome').orgs[0].mirror).toMatchObject({ watermark: built.page.toSeq, chainHash: built.page.chainHash, journalEpoch: 1 })
    await handleUplinkClose(again)
  }, 60_000)

  it('a page is refused before hello, on the interactive socket, at Control, and under a clone alarm', async () => {
    const m = await linkedMaster()
    const built = await pageOf(m)

    const anon = fakeWs()
    handleUplinkOpen(anon, 'bulk')
    await handleUplinkMessage(anon, built.bytes)
    expect(anon.closed[0]?.reason).toBe('unauthenticated')

    const interactive = await socket(m.token, 'interactive')
    await handleUplinkMessage(interactive, built.bytes)
    expect(interactive.last('error')).toMatchObject({ code: 'bad_channel' })
    await handleUplinkClose(interactive)

    const control = await linkedMaster('control')
    const cws = await socket(control.token)
    await handleUplinkMessage(cws, (await pageOf(control)).bytes)
    expect(cws.last('page-refused')).toMatchObject({ orgId: String(control.orgId), reason: 'not_full' })
    await handleUplinkClose(cws)

    await ServerNode.updateOne({ _id: m.stub.nodeId }, { $set: { cloneAlarm: { at: new Date(), channel: 'bulk', bootNonces: ['a', 'b'] } } })
    const cloned = await socket(m.token)
    await handleUplinkMessage(cloned, built.bytes)
    expect(cloned.last('page-refused')).toMatchObject({ reason: 'clone_alarm' })
    await handleUplinkClose(cloned)

    // Nothing reached the mirror.
    expect(await mongoose.connection.db!.collection('contacts').countDocuments({ _id: m.contactId })).toBe(0)
  }, 60_000)

  it('a frame that is not a page is said so, and a page from behind the mirror is told where it is', async () => {
    const m = await linkedMaster()
    const ws = await socket(m.token)
    const first = await pageOf(m)
    await handleUplinkMessage(ws, first.bytes)
    // zstd magic, then garbage.
    await handleUplinkMessage(ws, new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]))
    expect(ws.last('page-refused')).toMatchObject({ reason: 'malformed' })

    await master.collection('contacts').updateOne({ _id: m.contactId }, { $set: { companyName: 'Renamed Ltd' } })
    await rejournal(mongoose.connection.getClient() as any, master, m.orgId, 'contacts', [m.contactId])
    const behind = await pageOf(m) // from 0 again: behind the mirror
    await handleUplinkMessage(ws, behind.bytes)
    expect(ws.last('page-refused')).toMatchObject({ reason: 'behind', watermark: first.page.toSeq, chainHash: first.page.chainHash })
    // From where global says: applied.
    await handleUplinkMessage(ws, (await pageOf(m, first.page.toSeq, first.page.chainHash)).bytes)
    expect(ws.last('page-ack')).toMatchObject({ applied: 1 })
    expect(await mongoose.connection.db!.collection('contacts').findOne({ _id: m.contactId })).toMatchObject({ companyName: 'Renamed Ltd' })
    await handleUplinkClose(ws)
  }, 60_000)

  it('a page from a node not registered for the org is refused before any other check, and tells it nothing of where that org\'s mirror stands; a later refusal does (#1262)', async () => {
    const a = await linkedMaster()
    const b = await linkedMaster()
    // b's own master gives b's mirror a chain, and builds the page that continues it.
    const bws = await socket(b.token)
    const first = await pageOf(b)
    await handleUplinkMessage(bws, first.bytes)
    expect(bws.last('page-ack')).toMatchObject({ watermark: first.page.toSeq, chainHash: first.page.chainHash })
    await master.collection('contacts').updateOne({ _id: b.contactId }, { $set: { companyName: 'Renamed Ltd' } })
    await rejournal(mongoose.connection.getClient() as any, master, b.orgId, 'contacts', [b.contactId])
    const next = await pageOf(b, first.page.toSeq, first.page.chainHash)
    expect([next.page.fromSeq, next.page.prevHash]).toEqual([first.page.toSeq, first.page.chainHash])

    // Node a is registered for its own org only. Each page names b's org and continues b's chain. Whatever else is wrong
    // with it (it names another sender, its hash is forged), the registration is checked first: before b's queue and
    // before the page's hash is computed.
    const ws = await socket(a.token)
    const asA: Page = { ...next.page, nodeId: a.stub.nodeId }
    const [reason, detail] = ['not_registered', 'the node is not registered for this org']
    const cases: Array<[string, Page]> = [
      ['not registered', asA],
      ['another sender', next.page],
      ['forged', { ...asA, chainHash: 'f'.repeat(64) }],
    ]
    for (const [name, page] of cases) {
      await handleUplinkMessage(ws, encodePage(page))
      const frame = ws.last('page-refused')
      expect({ name, frame }).toMatchObject({ name, frame: { orgId: String(b.orgId), reason, detail } })
      expect({ name, keys: Object.keys(frame).filter(k => k === 'watermark' || k === 'chainHash') }).toEqual({ name, keys: [] })
      expect({ name, shows: JSON.stringify(frame).includes(first.page.chainHash) }).toEqual({ name, shows: false })
      // The result the frame is made of says no more.
      const r: any = await applyPage(mongoose.connection.getClient() as any, mongoose.connection.db as any, page, { nodeId: a.stub.nodeId })
      expect({ name, r }).toMatchObject({ name, r: { ok: false, refused: reason, detail } })
      expect({ name, keys: Object.keys(r).filter(k => k === 'watermark' || k === 'chainHash') }).toEqual({ name, keys: [] })
    }
    // b's mirror stands where b's own page left it.
    expect(await mongoose.connection.db!.collection('mirror_state').findOne({ orgId: b.orgId })).toMatchObject({ watermark: first.page.toSeq, chainHash: first.page.chainHash })

    // The home check comes after the registration check: a's own page at another epoch is told where a's mirror stands.
    const own = (await pageOf(a)).page
    const head = { ...own, epoch: own.epoch + 1 }
    await handleUplinkMessage(ws, encodePage({ ...head, chainHash: chainHash(head, head.rows) }))
    const home = ws.last('page-refused')
    expect(home).toMatchObject({ orgId: String(a.orgId), reason: 'not_home', watermark: 0, chainHash: '' })
    expect(home.detail).toStartWith('the org\'s home is ')
    await handleUplinkClose(ws)

    // So is a page from behind, on b's own socket: b's master starts again from there.
    await handleUplinkMessage(bws, next.bytes)
    expect(bws.last('page-ack')).toMatchObject({ watermark: next.page.toSeq, chainHash: next.page.chainHash })
    await handleUplinkMessage(bws, first.bytes)
    expect(bws.last('page-refused')).toMatchObject({ orgId: String(b.orgId), reason: 'behind', watermark: next.page.toSeq, chainHash: next.page.chainHash })
    await handleUplinkClose(bws)
  }, 60_000)

  it('a page from a node that is not registered for the org writes nothing on that org\'s mirror: it is counted on the sender\'s own row (#1262)', async () => {
    const a = await linkedMaster()
    const b = await linkedMaster()
    const db = mongoose.connection.db!
    const bws = await socket(b.token)
    const first = await pageOf(b)
    await handleUplinkMessage(bws, first.bytes)
    await handleUplinkClose(bws)
    // b's mirror holds what its own master's history left there: a went-back reason, a refused count, a full list of alarms.
    const wentBack = { reason: 'diverged', at: new Date(Date.now() + 60_000), detail: 'b\'s own history went back' }
    const alarms = Array.from({ length: 20 }, (_, i) => ({ kind: i % 2 ? 'diverged' : 'dead_letter', at: new Date(Date.now() - i * 1000), detail: `b-${i}` }))
    await db.collection('mirror_state').updateOne({ orgId: b.orgId }, { $set: { lastRefusal: wentBack, refused: 3, alarms } })
    const before = await db.collection('mirror_state').findOne({ orgId: b.orgId })
    const rows = await db.collection('mirror_state').countDocuments({})
    expect((await preflightReseed(String(b.orgId))).wentBack).toMatchObject({ reason: 'diverged' })

    // Node a, registered for its own org only, sends pages naming b and one naming an org that does not exist.
    const nowhere = new mongoose.Types.ObjectId()
    const asA: Page = { ...first.page, nodeId: a.stub.nodeId }
    const elsewhere = { ...asA, orgId: nowhere as any }
    // Each is refused as not registered, the check that comes first, whatever else is wrong with it.
    const cases: Array<[Page, string]> = [
      [asA, 'not_registered'],
      [{ ...asA, chainHash: 'f'.repeat(64) }, 'not_registered'],
      [first.page, 'not_registered'], // names b's node as its sender
      [{ ...elsewhere, chainHash: chainHash(elsewhere, elsewhere.rows) }, 'not_registered'],
    ]
    const ws = await socket(a.token)
    for (let i = 0; i < 6; i++) {
      for (const [page, reason] of cases) {
        await handleUplinkMessage(ws, encodePage(page))
        expect(ws.last('page-refused')).toMatchObject({ orgId: String(page.orgId), reason })
      }
    }

    // b's mirror is as it was: its went-back reason, its count and every alarm; and no org that does not exist got a row.
    expect(await db.collection('mirror_state').findOne({ orgId: b.orgId })).toEqual(before)
    expect(await db.collection('mirror_state').countDocuments({ orgId: nowhere })).toBe(0)
    expect(await db.collection('mirror_state').countDocuments({})).toBe(rows)
    // So the re-seed and b's own server still read b's own went-back reason.
    expect((await preflightReseed(String(b.orgId))).wentBack).toMatchObject({ reason: 'diverged', detail: wentBack.detail })
    const self = await nodeSelf((await ServerNode.findById(b.stub.nodeId).lean()) as any)
    expect(self.wentBack).toEqual([{ orgId: String(b.orgId), reason: 'diverged', at: wentBack.at }])
    // The sender's own row counts them, with the last one's reason and time.
    const sender: any = await ServerNode.findById(a.stub.nodeId).lean()
    expect(sender.pagesRefused).toEqual({ count: 24, last: { reason: 'not_registered', at: expect.any(Date), detail: 'the node is not registered for this org' } })

    // A page node a sends for its own org, refused, is recorded on a's mirror as before, and not on its row.
    const own = (await pageOf(a)).page
    const head = { ...own, epoch: own.epoch + 1 }
    await handleUplinkMessage(ws, encodePage({ ...head, chainHash: chainHash(head, head.rows) }))
    expect(ws.last('page-refused')).toMatchObject({ orgId: String(a.orgId), reason: 'not_home' })
    const mine: any = await db.collection('mirror_state').findOne({ orgId: a.orgId })
    expect([mine.refused, mine.lastRefusal.reason, mine.alarms.map((x: any) => x.kind)]).toEqual([1, 'not_home', ['not_home']])
    expect(((await ServerNode.findById(a.stub.nodeId).lean()) as any).pagesRefused.count).toBe(24)
    // So is a forged one: its sender is registered for the org.
    await handleUplinkMessage(ws, encodePage({ ...own, chainHash: 'e'.repeat(64) }))
    expect(ws.last('page-refused')).toMatchObject({ orgId: String(a.orgId), reason: 'forged' })
    expect(((await db.collection('mirror_state').findOne({ orgId: a.orgId })) as any).alarms.map((x: any) => x.kind)).toEqual(['not_home', 'forged'])
    expect(((await ServerNode.findById(a.stub.nodeId).lean()) as any).pagesRefused.count).toBe(24)
    await handleUplinkClose(ws)
  }, 60_000)

  it('a page from a node not registered for the org waits in no queue of that org: it is refused while a page of the org\'s own is being applied (#1262)', async () => {
    const a = await linkedMaster()
    const b = await linkedMaster()
    const client = mongoose.connection.getClient() as any
    const db = mongoose.connection.db as any
    const own = (await pageOf(b)).page
    // b's own page holds b's queue: its home check waits until the test lets it go.
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    let reached!: () => void
    const inQueue = new Promise<void>(r => { reached = r })
    const applying = applyPage(client, db, own, { nodeId: b.stub.nodeId, home: async id => { reached(); await held; return homeOf(id, { fresh: true }) } })
    await inQueue
    // Node a's page for b, sent while b's own is being applied: answered at once, not after it.
    const stranger = applyPage(client, db, { ...own, nodeId: a.stub.nodeId }, { nodeId: a.stub.nodeId })
    const first = await Promise.race([stranger.then(r => ({ r })), Bun.sleep(3000).then(() => 'it waited behind b\'s own page')])
    release()
    await stranger
    expect(first).toMatchObject({ r: { ok: false, refused: 'not_registered', detail: 'the node is not registered for this org' } })
    // b's own page is applied as if nothing had come, and the stranger's is counted on its own row only.
    expect(await applying).toMatchObject({ ok: true, watermark: own.toSeq, chainHash: own.chainHash })
    const st: any = await db.collection('mirror_state').findOne({ orgId: b.orgId })
    expect([st.watermark, st.chainHash, st.refused, st.lastRefusal, st.alarms]).toEqual([own.toSeq, own.chainHash, 0, undefined, undefined])
    expect(((await ServerNode.findById(a.stub.nodeId).lean()) as any).pagesRefused).toMatchObject({ count: 1, last: { reason: 'not_registered' } })
  }, 60_000)

  it('a page that waits in the org\'s queue while its node is taken off the org, or revoked, is refused in its turn: nothing of it applies, it is told nothing of where the mirror stands, and its sender\'s own row counts it (#1262)', async () => {
    const client = mongoose.connection.getClient() as any
    const db = mongoose.connection.db as any
    const cases = [
      { name: 'taken off the org', outcome: 'removed', detail: 'the node is not registered for this org' },
      { name: 'revoked', outcome: 'revoked', detail: 'the node is not registered' },
    ]
    for (const { name, outcome, detail } of cases) {
      const b = await linkedMaster()
      // Taken off one of its two orgs, the node stays active for the other; taken off its only one, it is revoked.
      if (outcome === 'removed') await ServerNode.updateOne({ _id: b.stub.nodeId }, { $addToSet: { orgIds: (await createTestOrg({ slug: `bulk-${++n}` } as any))._id } })
      const first = (await pageOf(b)).page
      await master.collection('contacts').updateOne({ _id: b.contactId }, { $set: { companyName: 'Renamed Ltd' } })
      await rejournal(client, master, b.orgId, 'contacts', [b.contactId])
      const next = (await pageOf(b, first.toSeq, first.chainHash)).page
      // b's first page holds b's queue: its home check waits until the test lets it go.
      let release!: () => void
      const held = new Promise<void>(r => { release = r })
      let reached!: () => void
      const inQueue = new Promise<void>(r => { reached = r })
      const applying = applyPage(client, db, first, { nodeId: b.stub.nodeId, home: async id => { reached(); await held; return homeOf(id, { fresh: true }) } })
      // The page that continues it passes the check before the queue, and waits there behind it.
      let reads = 0
      let checked!: () => void
      const passed = new Promise<void>(r => { checked = r })
      let waiting!: Promise<any>
      try {
        await within(inQueue, 10_000, 'b\'s first page in b\'s queue')
        waiting = applyPage(client, watchingRegistry(db, () => { if (++reads === 1) checked() }), next, { nodeId: b.stub.nodeId })
        await within(passed, 10_000, 'a read of the next page\'s sender before b\'s queue')
        const taken = await revokeNodeForOrg(String(b.orgId), b.stub.nodeId, String(new mongoose.Types.ObjectId()))
        expect({ name, outcome: taken.outcome }).toEqual({ name, outcome })
        expect({ name, answered: await Promise.race([waiting.then(() => true), Bun.sleep(100).then(() => false)]) }).toEqual({ name, answered: false })
      } finally {
        release()
      }
      // b's first page had passed its registry check before the change: it applies.
      expect({ name, r: await applying }).toMatchObject({ name, r: { ok: true, watermark: first.toSeq, chainHash: first.chainHash } })
      // The waiting one is refused when its turn comes, and its answer has no position.
      const r: any = await waiting
      expect({ name, reads, r }).toMatchObject({ name, reads: 2, r: { ok: false, refused: 'not_registered', detail } })
      expect({ name, keys: Object.keys(r).filter(k => k === 'watermark' || k === 'chainHash') }).toEqual({ name, keys: [] })
      // Nothing of it reached b's mirror, which records no refusal of it: its sender's own row counts it.
      const st: any = await db.collection('mirror_state').findOne({ orgId: b.orgId })
      expect({ name, st: [st.watermark, st.chainHash, st.refused, st.lastRefusal, st.alarms] }).toEqual({ name, st: [first.toSeq, first.chainHash, 0, undefined, undefined] })
      expect({ name, contact: (await db.collection('contacts').findOne({ _id: b.contactId }))?.companyName }).toEqual({ name, contact: 'Mirrored Ltd' })
      const sender: any = await ServerNode.findById(b.stub.nodeId).lean()
      expect({ name, refused: sender.pagesRefused }).toEqual({ name, refused: { count: 1, last: { reason: 'not_registered', at: expect.any(Date), detail } } })
    }
  }, 60_000)

  it('a went-back reason on the mirror stays until a page of the org applies: a refusal of another reason, a forged page of the org\'s own node among them, is counted beside it (#1262)', async () => {
    const b = await linkedMaster()
    const db = mongoose.connection.db!
    const bws = await socket(b.token)
    const first = await pageOf(b)
    await handleUplinkMessage(bws, first.bytes)
    await master.collection('contacts').updateOne({ _id: b.contactId }, { $set: { companyName: 'Renamed Ltd' } })
    await rejournal(mongoose.connection.getClient() as any, master, b.orgId, 'contacts', [b.contactId])
    const next = await pageOf(b, first.page.toSeq, first.page.chainHash)
    /** What the mirror answered a page of b's own node: `applied`, or the reason it was refused. */
    const sent = async (page: Page) => {
      await handleUplinkMessage(bws, encodePage(page))
      const said = bws.sent.at(-1)
      return said.t === 'page-ack' ? 'applied' : said.reason
    }
    const rehash = (page: Page): Page => ({ ...page, chainHash: chainHash(page, page.rows) })
    /** The page moved past the mirror's watermark: pages are missing. */
    const ahead = (page: Page): Page => {
      const fromSeq = page.fromSeq + 100
      const rows = page.rows.map((r, i) => ({ ...r, seq: fromSeq + i + 1 }))
      return rehash({ ...page, fromSeq, rows, toSeq: rows[rows.length - 1].seq })
    }
    const record = async () => (await db.collection('mirror_state').findOne({ orgId: b.orgId })) as any
    /** What the re-seed and b's own server read as gone back. */
    const wentBack = async () => [(await preflightReseed(String(b.orgId))).wentBack?.reason ?? null, (await nodeSelf((await ServerNode.findById(b.stub.nodeId).lean()) as any)).wentBack.map((w: any) => w.reason)]

    // b's server went back: its next page continues another chain.
    expect(await sent(rehash({ ...next.page, prevHash: 'a'.repeat(64) }))).toBe('diverged')
    const diverged = (await record()).lastRefusal
    expect(diverged.reason).toBe('diverged')
    // A forged page of b's own node, and one past a gap, are counted and alarmed as before; the went-back reason stays.
    expect(await sent({ ...next.page, chainHash: 'f'.repeat(64) })).toBe('forged')
    expect(await sent(ahead(next.page))).toBe('gap')
    let st = await record()
    expect([st.refused, st.lastRefusal, st.alarms.map((x: any) => x.kind)]).toEqual([3, diverged, ['diverged', 'forged']])
    expect(await wentBack()).toEqual(['diverged', ['diverged']])
    // Another went-back reason takes its place: a journal older than the mirror's.
    expect(await sent(rehash({ ...next.page, journalEpoch: next.page.journalEpoch - 1 }))).toBe('stale_journal')
    expect((await record()).lastRefusal.reason).toBe('stale_journal')
    expect(await wentBack()).toEqual(['stale_journal', ['stale_journal']])

    // A page of the org that applies ends it: the next refusal of another reason is the last one, and nothing went back.
    expect(await sent(next.page)).toBe('applied')
    expect(await sent(first.page)).toBe('behind')
    st = await record()
    expect([st.refused, st.lastRefusal.reason]).toEqual([1, 'behind'])
    expect(await wentBack()).toEqual([null, []])
    await handleUplinkClose(bws)
  }, 60_000)

  it('a page refused because the mirror has no such org makes no mirror row for that org: its sender\'s own row counts it (#1262)', async () => {
    const b = await linkedMaster()
    const db = mongoose.connection.db!
    const ws = await socket(b.token)
    const rows = await db.collection('mirror_state').countDocuments({})
    // Global's copy has lost the org's own document: the page that brings it has nothing to write it on.
    await db.collection('orgs').deleteOne({ _id: b.orgId })
    const first = await pageOf(b)
    expect(first.page.rows.some(r => r.coll === 'orgs')).toBe(true)
    await handleUplinkMessage(ws, first.bytes)
    expect(ws.last('page-refused')).toMatchObject({ orgId: String(b.orgId), reason: 'org_missing', detail: 'the mirror has no such org' })
    expect(await db.collection('mirror_state').countDocuments({ orgId: b.orgId })).toBe(0)
    expect(await db.collection('mirror_state').countDocuments({})).toBe(rows)
    expect(((await ServerNode.findById(b.stub.nodeId).lean()) as any).pagesRefused).toEqual({ count: 1, last: { reason: 'org_missing', at: expect.any(Date), detail: 'the mirror has no such org' } })
    await handleUplinkClose(ws)
  }, 60_000)
})
