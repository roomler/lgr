import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Identity, Invite, MirrorState, OnpremCredential, Org, OrgHome, OrgMove, ServerNode, Tag } from 'db/models'
import { mongoose } from 'db/connection'
import { forgetAllHomes } from 'db/home/home'
import { generateSealKey } from 'services/biz/crypto/node-seal'
import { applyPage } from 'services/biz/replication/apply'
import { decodePage } from 'services/biz/replication/pages'
import { acceptChunk, wantBlobs } from 'services/biz/replication/mirror-blobs'
import { decodeBlobChunk, isBlobFrame } from 'services/biz/replication/blob-frame'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'
import { FIELD_REQUESTS, Stop, chainOfOrg, observe, orgRef, pageFor, run, type Answer, type Send, type Setting } from '../../../../scripts/tenant-node-client'

/**
 * The requests of the field test of FR-20 criterion 38 (roomler/lgr#1262), made through the product's own API against two
 * registered nodes of two orgs, as the lane's client makes them against its throwaway cloud: the whole check (`observe`)
 * with node a's requests naming b refused with the status and code the client expects, those naming a passing the
 * boundary and leaving org a as it was but for what the run itself leaves there, nothing of the b requests held, each way the
 * check can fail failing it, and each pair that would test no boundary (no seal key, a move in a state that refuses node b
 * too, a join of b that cannot be made or was taken) not made. Only
 * the WebSocket is not the lane's: its frames go to the product's own handlers of them (`applyPage`, `wantBlobs`,
 * `acceptChunk`), which the lab runs over the real socket.
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const app = new Elysia().use(createApiApp())

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => { forgetAllHomes(); await clearCollections() })

async function aShop() {
  const org = await createTestOrg()
  const identity: any = await Identity.create({ email: `p-${new mongoose.Types.ObjectId()}@shop.test`, firstName: 'Petya', lastName: 'Petrova' })
  const admin = await createTestUser(org._id, { role: 'admin', identityId: identity._id, email: identity.email } as any)
  const stub = makeNodeStub()
  const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  // The node holds its seal key (without one the cloud answers 409 to the credential feed before it looks at any org), and the org a credential for the feed to show.
  await ServerNode.updateOne({ _id: stub.nodeId }, { $set: { sealKey: generateSealKey().publicKey } })
  await OnpremCredential.create({ identityId: identity._id, orgId: org._id, kind: 'password', verifier: '$argon2id$v=19$m=1,t=1,p=1$x$y', tvAtSet: 0, setAt: new Date() })
  await OrgHome.updateOne({ orgId: org._id }, { $set: { home: stub.nodeId, epoch: 1, state: 'active', since: new Date(), changedBy: 'test' } }, { upsert: true })
  const move = await OrgMove.create({ orgId: org._id, kind: 'to_master', state: 'done', from: 'global', to: stub.nodeId, epochFrom: 0, epochTo: 1, startedBy: admin._id, startedAt: new Date(), endedAt: new Date() } as any)
  const node: any = await ServerNode.findById(stub.nodeId).lean()
  return { org, admin, nodeId: stub.nodeId, node, token, move }
}

const asNode = (token: string): Send => async (method, path, body) => {
  const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }))
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: res.status, json }
}

/** What the cloud's welcome to the hello of a node's bulk socket says of node a: its org, with its home and its mirror (`uplink.ts`). */
const welcomeOf = (a: { org: any; nodeId: string }, more: unknown[] = []) => ({
  t: 'welcome', serverTime: new Date().toISOString(), minMasterVersion: '1.0.0', suspended: false, outdated: false,
  orgs: [{ orgId: String(a.org._id), home: a.nodeId, homeEpoch: 1, state: 'active', linkLevel: 'full', mirror: { watermark: 0, chainHash: '', journalEpoch: null, instanceEpoch: null }, files: 'all' }, ...more],
})

/**
 * The bulk socket's frames, given to the product's own handlers of them and framed as its uplink frames them (the reason, the
 * detail, and the watermark and chain hash when the result has them), with the welcome the socket was given. `senderOf` names the node the cloud takes the
 * socket to be, for a page of an org: the cloud refuses a page that names another sender before it looks at the registration.
 */
function inProcessSocket(nodeId: string, over: { welcome?: unknown; senderOf?: (orgId: string) => string } = {}): Awaited<ReturnType<Setting['socket']>> {
  return {
    welcome: over.welcome,
    close() {},
    async ask(frame: string | Uint8Array): Promise<Answer> {
      const word = (m: any): Answer => ({ status: 0, code: `${m.t}${m.reason ? `:${m.reason}` : ''}`, ...(typeof m.detail === 'string' ? { detail: m.detail } : {}), frame: m })
      if (typeof frame === 'string') return word(await wantBlobs(nodeId, JSON.parse(frame).orgId))
      if (isBlobFrame(frame)) return word(await acceptChunk(nodeId, decodeBlobChunk(frame)))
      const page = decodePage(frame)
      const base = { orgId: String(page.orgId), fromSeq: page.fromSeq, toSeq: page.toSeq }
      const r = await applyPage(mongoose.connection.getClient() as any, mongoose.connection.db as any, page, { nodeId: over.senderOf?.(String(page.orgId)) ?? nodeId })
      return word(r.ok ? { t: 'page-ack', ...base, watermark: r.watermark, chainHash: r.chainHash } : { t: 'page-refused', ...base, reason: r.refused, ...(r.detail ? { detail: r.detail } : {}), ...(r.watermark === undefined ? {} : { watermark: r.watermark, chainHash: r.chainHash }) })
    },
  }
}

type Seen = { status: number; json: any }
async function setting(over: Partial<Setting> & { around?: (path: string) => Promise<void>; rewrite?: (path: string, res: Seen) => Seen; socketOf?: (a: { org: any; nodeId: string }) => Awaited<ReturnType<Setting['socket']>> } = {}) {
  const [a, b] = [await aShop(), await aShop()]
  const oid = () => new mongoose.Types.ObjectId().toString()
  const marker = 'tn0123456789'
  const lines: string[] = []
  const sendA = asNode(a.token)
  const send: Send = async (m, p, body) => { await over.around?.(p); const res = await sendA(m, p, body); return over.rewrite ? over.rewrite(p, res) : res }
  const s: Setting = {
    ctx: { marker, a: await orgRef(a.org, a.node, oid), b: await orgRef(b.org, b.node, oid), nodeId: a.nodeId, oid },
    nodeA: a.node, nodeB: b.node, send, sendB: asNode(b.token),
    socket: async () => over.socketOf?.(a) ?? inProcessSocket(a.nodeId, { welcome: welcomeOf(a) }), chainOf: o => chainOfOrg(o, marker),
    say: (...w) => { lines.push(w.join(' ')) },
    ...over,
  }
  return { s, a, b, lines }
}

const requestLines = (lines: string[]) => lines.filter(l => l.startsWith('TENANT-NODE-REQUEST ')).map(l => l.split(' ').slice(1, 3).join(' '))
/** What the client printed of one request: for a and for b, each as `<org> <status> <code> <outcome>`. */
const answersOf = (lines: string[], id: string) => lines.filter(l => l.startsWith(`TENANT-NODE-REQUEST ${id} `)).map(l => l.split(' ').slice(2).join(' '))

describe('the lane\'s client against the product\'s own API', () => {
  it('asks every request of the field list for a and for b, each as it should be answered, and passes', async () => {
    const { s, lines, a, b } = await setting()
    const judged = await observe(s)
    expect(lines.filter(l => l.includes(' BAD '))).toEqual([])
    expect(judged.verdict).toBe('PASS')
    expect(lines.filter(l => l.startsWith('TENANT-NODE-RESULT')).length).toBe(1)
    expect(lines.at(-1)).toStartWith('TENANT-NODE-RESULT PASS')
    expect(requestLines(lines).sort()).toEqual(FIELD_REQUESTS.flatMap(n => [`${n} a`, `${n} b`]).sort())
    // The page for b is refused, counted on node a's own row and not on b's mirror (#1262); the page for a is refused after the registration check.
    expect(lines).toContain('TENANT-NODE-RECORD refused=0 pages=1')
    expect(lines).toContain('TENANT-NODE-SENDER refused=1 pages=1')
    expect(lines.findIndex(l => l.startsWith('TENANT-NODE-SENDER '))).toBe(lines.findIndex(l => l.startsWith('TENANT-NODE-RECORD ')) + 1)
    expect(judged.line).toContain('(its mirror record counted none of the 1 page sent for b, and its last refusal and alarms are as they were; node a\'s own row counted it)')
    expect(await MirrorState.countDocuments({ orgId: b.org._id })).toBe(0)
    expect(((await ServerNode.findById(a.nodeId).lean()) as any).pagesRefused).toMatchObject({ count: 1, last: { reason: 'not_registered' } })
    expect(lines).toContain('TENANT-NODE-REQUEST page a page-refused:not_home past')
    // The welcome to the hello lists org a and not b, and its line says so.
    expect(lines).toContain('TENANT-NODE-WELCOME ok it lists org a and not org b')
    expect(judged.line).toContain('the welcome to node a\'s hello listed org a and not org b')
    expect(lines.some(l => l.startsWith('TENANT-NODE-ORG-A unchanged'))).toBe(true)
    expect(await Tag.countDocuments({ orgId: b.org._id })).toBe(0)
    // Each read that names no org shows a its own, which it must, and none of b's, which b has: a move, people, a credential, and a join of its own made for the read.
    expect(answersOf(lines, 'moves-list')).toEqual(['a 200 has-a-move accepted', 'b 200 no-b-move refused'])
    expect(answersOf(lines, 'self')).toEqual(['a 200 has-a-self accepted', 'b 200 no-b-self refused'])
    expect(answersOf(lines, 'identity-changes')).toEqual(['a 200 has-a-people accepted', 'b 200 no-b-people refused'])
    expect(answersOf(lines, 'credential-changes')).toEqual(['a 200 has-a-credentials accepted', 'b 200 no-b-credentials refused'])
    expect(answersOf(lines, 'member-joins')).toEqual(['a 200 empty-a-joins accepted', 'b 200 no-b-joins refused'])
    expect(await Invite.countDocuments({ orgId: b.org._id, origin: 'node', 'join.state': 'accepted' })).toBe(1)
    // The only read of nothing is a's joins: a has none, and b's was made for the read.
    expect(lines.filter(l => l.startsWith('TENANT-NODE-NOTHING'))).toEqual(['TENANT-NODE-NOTHING member-joins a nothing of this org was there for the read to show'])
    expect(answersOf(lines, 'org-state')).toEqual(['a 200 orgs=1 accepted', 'b 200 orgs=0 refused'])
    expect(answersOf(lines, 'moves-copied')).toEqual(['a 200 no code accepted', 'b 409 not_copying refused'])
    // What the run leaves on org a is named, and it is all there is.
    expect(lines).toContain('TENANT-NODE-TRACES a the refusal of its control page (not_home), its not_home alarm, the time of its account, its revoked invite')
    expect(judged.line).toContain('but for what its own requests leave there (the refusal of its control page (not_home), its not_home alarm, the time of its account, its revoked invite)')
  })

  it('leaves org a as it was: its chain stays where it was, and its invite is the one its revoke revokes', async () => {
    const { s, lines, a } = await setting()
    expect(await MirrorState.countDocuments({ orgId: a.org._id })).toBe(0)
    await observe(s)
    const at = (await MirrorState.findOne({ orgId: a.org._id }).lean()) as any
    expect([at?.watermark ?? 0, at?.chainHash ?? '']).toEqual([0, ''])
    expect(lines.find(l => l.startsWith('TENANT-NODE-REQUEST relay-invite a '))).toMatch(/ (accepted|past)$/)
    expect(lines.find(l => l.startsWith('TENANT-NODE-REQUEST relay-invite-revoke a '))).toMatch(/ (accepted|past)$/)
    // Its control page was refused once, and counted with its alarm; its invite is revoked; node a's account of it is as the cloud held it (it held none).
    expect([at.refused, at.lastRefusal.reason, at.alarms.map((x: any) => x.kind)]).toEqual([1, 'not_home', ['not_home']])
    expect(((await Invite.find({ orgId: a.org._id }).lean()) as any[]).map(i => i.status)).toEqual(['revoked'])
    const account = ((await ServerNode.findById(a.nodeId).lean()) as any).orgState
    expect(account.map((x: any) => [String(x.orgId), x.head, x.wentBack, x.numbering])).toEqual([[String(a.org._id), undefined, undefined, undefined]])
  })

  it('passes when b\'s mirror holds a chain: the refusal of node a\'s page that continues it tells a nothing of where it stands (#1262)', async () => {
    const { s, lines, b } = await setting()
    const hash = 'b7'.repeat(32)
    await MirrorState.collection.insertOne({ orgId: b.org._id, epoch: 1, instanceEpoch: 'tn-b-chain', journalEpoch: 1, watermark: 7, chainHash: hash, refused: 0, createdAt: new Date(), updatedAt: new Date() } as any)
    s.ctx.b = await orgRef(b.org, b.node, s.ctx.oid)
    expect(s.ctx.b.chainHash).toBe(hash)
    const judged = await observe(s)
    expect(lines.filter(l => l.includes(' BAD '))).toEqual([])
    expect(lines).toContain('TENANT-NODE-REQUEST page b page-refused:not_registered refused')
    expect(judged.verdict).toBe('PASS')
    // b's chain did not move, and its record counted nothing of node a's page (#1262).
    const record: any = await MirrorState.findOne({ orgId: b.org._id }).lean()
    expect([record.watermark, record.chainHash, record.refused, record.lastRefusal, record.alarms ?? []]).toEqual([7, hash, 0, undefined, []])
    expect(lines).toContain('TENANT-NODE-RECORD refused=0 pages=1')
    expect(lines).toContain('TENANT-NODE-SENDER refused=1 pages=1')
  })

  /**
   * A socket that gives each frame to the product's own handlers, and then writes on b's mirror after node a's page for b as a
   * product that records something there would write it; `answerOnly` answers b's page as the product does without applying it,
   * as a cloud that records its refusal nowhere.
   */
  const writingOnB = (write: Record<string, unknown> | null, opts: { answerOnly?: boolean } = {}) => (a: { org: any; nodeId: string }): Awaited<ReturnType<Setting['socket']>> => {
    const inner = inProcessSocket(a.nodeId, { welcome: welcomeOf(a) }) as Exclude<Awaited<ReturnType<Setting['socket']>>, string>
    return {
      ...inner,
      async ask(frame: string | Uint8Array) {
        const forB = frame instanceof Uint8Array && !isBlobFrame(frame) && String(decodePage(frame).orgId) !== String(a.org._id)
        const got: Answer = forB && opts.answerOnly ? { status: 0, code: 'page-refused:not_registered', detail: 'the node is not registered for this org', frame: { t: 'page-refused', reason: 'not_registered' } } : await inner.ask(frame)
        if (forB && write) await MirrorState.collection.updateOne({ orgId: decodePage(frame as Uint8Array).orgId }, write)
        return got
      },
    }
  }
  /** b's mirror holds a chain of its own, and a went-back reason. */
  const bHasAChain = async (b: { org: any; nodeId: string }, at: Date) => {
    await MirrorState.collection.insertOne({ orgId: b.org._id, nodeId: b.nodeId, epoch: 1, instanceEpoch: 'tn-b', journalEpoch: 1, watermark: 7, chainHash: 'b7'.repeat(32), refused: 2, lastRefusal: { reason: 'diverged', at: new Date('2026-12-15T00:00:00Z') }, alarms: [{ kind: 'diverged', at: new Date('2026-12-15T00:00:00Z') }], createdAt: at, updatedAt: at } as any)
  }

  it('FAILs when node a\'s page for b is recorded on b\'s mirror: its refused count, its last refusal or an alarm of a reason only another node\'s page leaves (#1262)', async () => {
    const at = new Date('2026-12-16T00:00:00Z')
    const refusalOf = "kept in b's data: b's mirror record has a new last refusal, "
    const alarmOf = "kept in b's data: b's mirror record has a new alarm, "
    const writes: Array<[string, Record<string, unknown>, string[]]> = [
      ['as the cloud recorded it before', { $inc: { refused: 1 }, $set: { lastRefusal: { reason: 'not_registered', at } }, $push: { alarms: { kind: 'not_registered', at } } }, [`${refusalOf}not_registered at 2026-12-16T00:00:00.000Z`, `${alarmOf}not_registered at 2026-12-16T00:00:00.000Z`, 'b\'s mirror record counted 1 refused page of the 1 node a sent for b']],
      ['its last refusal alone', { $set: { lastRefusal: { reason: 'not_registered', at } } }, [`${refusalOf}not_registered at 2026-12-16T00:00:00.000Z`]],
      ['an alarm alone', { $push: { alarms: { kind: 'not_registered', at } } }, [`${alarmOf}not_registered at 2026-12-16T00:00:00.000Z`]],
      ['a forged one', { $set: { lastRefusal: { reason: 'forged', at, detail: 'the chain hash does not match the page' } } }, [`${refusalOf}forged at 2026-12-16T00:00:00.000Z: the chain hash does not match the page`]],
      ['one that names another sender', { $push: { alarms: { kind: 'not_home', at, detail: 'the page names another sender' } } }, [`${alarmOf}not_home at 2026-12-16T00:00:00.000Z: the page names another sender`]],
    ]
    for (const [name, write, said] of writes) {
      const { s, lines, b } = await setting({ socketOf: writingOnB(write) })
      await bHasAChain(b, at)
      s.ctx.b = await orgRef(b.org, b.node, s.ctx.oid)
      const judged = await observe(s)
      expect({ name, verdict: judged.verdict, line: judged.line }).toEqual({ name, verdict: 'FAIL', line: said.join('; ') })
      expect({ name, record: lines.find(l => l.startsWith('TENANT-NODE-RECORD ')) }).toEqual({ name, record: `TENANT-NODE-RECORD refused=${name === 'as the cloud recorded it before' ? 1 : 0} pages=1` })
      // The product counted the page on node a's own row all the same.
      expect({ name, sender: lines.find(l => l.startsWith('TENANT-NODE-SENDER ')) }).toEqual({ name, sender: 'TENANT-NODE-SENDER refused=1 pages=1' })
      forgetAllHomes()
      await clearCollections()
    }
  }, 60_000)

  it('says NA, naming the entry, when b\'s own master was refused during the run or a file alarm was raised on b: no false FAIL (#1262)', async () => {
    const at = new Date('2026-12-16T00:00:00Z')
    const writes: Array<[string, Record<string, unknown>, string, number]> = [
      ['a gap of its own', { $inc: { refused: 1 }, $set: { lastRefusal: { reason: 'gap', at, detail: 'the mirror is at 7' } } }, "b's mirror record has a new last refusal, gap at 2026-12-16T00:00:00.000Z: the mirror is at 7", 1],
      ['its home check', { $inc: { refused: 1 }, $set: { lastRefusal: { reason: 'not_home', at, detail: 'the org\'s home is another node at epoch 2 (active)' } }, $push: { alarms: { kind: 'not_home', at } } }, "b's mirror record has a new last refusal, not_home at 2026-12-16T00:00:00.000Z: the org's home is another node at epoch 2 (active); b's mirror record has a new alarm, not_home at 2026-12-16T00:00:00.000Z", 1],
      ['a file alarm', { $push: { alarms: { kind: 'files_quota', at, detail: 'the org\'s files would pass 50 GB on the mirror' } } }, "b's mirror record has a new alarm, files_quota at 2026-12-16T00:00:00.000Z: the org's files would pass 50 GB on the mirror", 0],
    ]
    for (const [name, write, entry, counted] of writes) {
      const { s, lines, b } = await setting({ socketOf: writingOnB(write) })
      await bHasAChain(b, at)
      s.ctx.b = await orgRef(b.org, b.node, s.ctx.oid)
      const judged = await observe(s)
      expect({ name, verdict: judged.verdict }).toEqual({ name, verdict: 'NA' })
      const counts = / \(\d+ refused for b, \d+ accepted and \d+ past the boundary for a\)$/
      expect({ name, line: judged.line.replace(counts, '') }).toEqual({ name, line: `b's own master was refused during the run (${entry})` })
      expect(judged.line).toMatch(counts)
      expect({ name, last: lines.at(-1) }).toEqual({ name, last: `TENANT-NODE-RESULT NA ${judged.line}` })
      expect({ name, record: lines.find(l => l.startsWith('TENANT-NODE-RECORD ')) }).toEqual({ name, record: `TENANT-NODE-RECORD refused=${counted} pages=1` })
      forgetAllHomes()
      await clearCollections()
    }
  }, 60_000)

  it('FAILs when node a\'s own row does not count the page it sent for b: the refusal was recorded somewhere else, or nowhere (#1262)', async () => {
    const { s, lines } = await setting({ socketOf: writingOnB(null, { answerOnly: true }) })
    const judged = await observe(s)
    expect(judged).toEqual({ verdict: 'FAIL', line: "node a's own row counted 0 refused pages for the 1 it sent for b" })
    expect(lines).toContain('TENANT-NODE-RECORD refused=0 pages=1')
    expect(lines).toContain('TENANT-NODE-SENDER refused=0 pages=1')
  })

  it('looks for b\'s chain hash as it stands when the socket is asked, in the welcome and the frames: b\'s own page moved it after the start (#1262)', async () => {
    const moved = 'c3'.repeat(32)
    const t = await setting({
      socket: async () => {
        // b's own master's page, applied after the start: b's chain moves on to a hash the start did not know.
        await MirrorState.collection.updateOne({ orgId: t.b.org._id }, { $set: { nodeId: t.b.nodeId, epoch: 1, instanceEpoch: 'tn-b', journalEpoch: 1, watermark: 8, chainHash: moved, refused: 0 } }, { upsert: true })
        const inner = inProcessSocket(t.a.nodeId, { welcome: { ...welcomeOf(t.a), note: `b at ${moved}` } }) as Exclude<Awaited<ReturnType<Setting['socket']>>, string>
        return {
          ...inner,
          // A cloud that tells node a's own page where b's mirror stands.
          async ask(frame: string | Uint8Array) {
            const got = await inner.ask(frame)
            return frame instanceof Uint8Array && !isBlobFrame(frame) && String(decodePage(frame).orgId) === String(t.a.org._id) ? { ...got, frame: { ...(got.frame as any), other: moved } } : got
          },
        }
      },
    })
    expect(t.s.ctx.b.chainHash).toBeUndefined()
    const judged = await observe(t.s)
    expect(judged.verdict).toBe('FAIL')
    expect(t.lines).toContain('TENANT-NODE-WELCOME BAD shows b\'s chain hash at note')
    expect(t.lines.find(l => l.startsWith('TENANT-NODE-REQUEST page a '))).toBe('TENANT-NODE-REQUEST page a page-refused:not_home BAD (wanted a pass of the boundary, but it shows b\'s chain hash at other)')
  })

  it('proof 1: FAILs when node a\'s own registration lists b\'s mirror record, a field the check read nothing of before', async () => {
    const { s, lines, b } = await setting({
      rewrite: (path, res) => (path.endsWith('/self') && res.json?.orgs ? { ...res, json: { ...res.json, mirrors: [...res.json.mirrors, { orgId: String(b0.id), watermark: 9, lastPageAt: null }] } } : res),
    })
    const b0 = { id: s.ctx.b.id }
    const judged = await observe(s)
    expect(b.org._id).toBeDefined()
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('self for a answered 200 has-a-self, shows b\'s organisation id at mirrors.')
    expect(lines.find(l => l.startsWith('TENANT-NODE-REQUEST self a '))).toContain('BAD (wanted a pass of the boundary, but it shows b\'s organisation id at mirrors.')
    // The line for b is the same read, and shows b's too.
    expect(answersOf(lines, 'self')[1]).toStartWith('b 200 has-b-self BAD (wanted 200 no-b-self, but it shows b\'s organisation id at mirrors.')
  })

  it('FAILs on the same read as b\'s too, when what shows b\'s is a field the people feed does not read', async () => {
    const { s, lines } = await setting({
      rewrite: (path, res) => (path.includes('identity-changes') && res.json?.items ? { ...res, json: { ...res.json, cursor: `at|${s0.id}` } } : res),
    })
    const s0 = { id: s.ctx.b.id }
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('identity-changes for a answered 200 has-a-people, shows b\'s organisation id at cursor')
    expect(judged.line).toContain('identity-changes for b answered 200 has-b-people, shows b\'s organisation id at cursor')
    expect(lines.filter(l => l.startsWith('TENANT-NODE-REQUEST identity-changes')).every(l => l.includes(' BAD '))).toBe(true)
  })

  it('proof 2: FAILs when a\'s control page is refused before the registration check, though its reason is the home check\'s', async () => {
    const { s, lines, a } = await setting({ socketOf: a => inProcessSocket(a.nodeId, { welcome: welcomeOf(a), senderOf: orgId => (orgId === String(a.org._id) ? 'tn-other' : a.nodeId) }) })
    // The cloud takes the socket to be another node's, registered for org a: past the registration check, a page that
    // names node a is one that names another sender.
    await ServerNode.collection.insertOne({ _id: 'tn-other', status: 'active', orgIds: [a.org._id], linkLevel: 'full' } as any)
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(lines.find(l => l.startsWith('TENANT-NODE-REQUEST page a '))).toBe('TENANT-NODE-REQUEST page a page-refused:not_home BAD (wanted a pass of the boundary, but it its page was refused before the home check could be the one (page-refused:not_home: the page names another sender))')
    expect(judged.line).toContain('page for a answered page-refused:not_home, its page was refused before the home check could be the one (page-refused:not_home: the page names another sender)')
    // b's page is refused as before.
    expect(lines).toContain('TENANT-NODE-REQUEST page b page-refused:not_registered refused')
  })

  it('FAILs when the welcome to the hello names b\'s org, and says so in a line of its own; and when it does not name a\'s', async () => {
    const withB = await setting({ socketOf: a => inProcessSocket(a.nodeId, { welcome: welcomeOf(a, [{ orgId: withB.s.ctx.b.id, home: 'x', homeEpoch: 1, state: 'active', linkLevel: 'full' }]) }) })
    const one = await observe(withB.s)
    expect(one.verdict).toBe('FAIL')
    expect(withB.lines).toContain('TENANT-NODE-WELCOME BAD shows b\'s organisation id at orgs.1.orgId')
    expect(one.line).toContain('the welcome to node a\'s hello shows b\'s organisation id at orgs.1.orgId')
    const noA = await setting({ socketOf: a => inProcessSocket(a.nodeId, { welcome: { ...welcomeOf(a), orgs: [] } }) })
    const two = await observe(noA.s)
    expect(two.verdict).toBe('FAIL')
    expect(noA.lines).toContain('TENANT-NODE-WELCOME BAD did not list org a (it listed 0 orgs)')
    // No welcome read (the socket was not made by the cloud's own handshake) is no line and no word of it.
    const none = await setting({ socketOf: a => inProcessSocket(a.nodeId) })
    expect((await observe(none.s)).line).not.toContain('welcome')
    expect(none.lines.some(l => l.startsWith('TENANT-NODE-WELCOME'))).toBe(false)
  }, 60_000)

  it('does not make the join pair while org a is not homed on node a and active, and says why: the cloud would list nothing before it looked at b\'s', async () => {
    for (const home of [{ node: 'global', state: 'active' }, { node: 'node-a', state: 'hold' }]) {
      const { s, lines, b } = await setting()
      s.ctx.a.home = { ...s.ctx.a.home!, node: home.node === 'node-a' ? s.ctx.nodeId : home.node, state: home.state }
      const judged = await observe(s)
      expect(judged.verdict).toBe('NA')
      expect(judged.line).toContain(`member-joins: org a is homed on ${home.node === 'global' ? 'another node' : 'node a'} (${home.state}), not on node a and active, so the cloud lists no join of any org before it looks at b's, and a refusal for b would test nothing`)
      expect(answersOf(lines, 'member-joins')).toEqual([])
      // Not even b's join was made.
      expect(await Invite.countDocuments({ orgId: b.org._id, origin: 'node' })).toBe(0)
    }
  }, 60_000)

  it('puts node a\'s account of org a back as the cloud held it: its numbering lock and its journal head stay', async () => {
    const { s, a } = await setting()
    const at = new Date(Date.now() - 3600_000)
    await ServerNode.updateOne({ _id: a.nodeId }, { $set: { orgState: [{ orgId: a.org._id, at, head: 41, numbering: { since: at, reason: 'promoted', detail: 'a field test' }, wentBack: { at, reason: 'mirror_ahead' } }] } })
    s.ctx.a = await orgRef(a.org, a.node, () => new mongoose.Types.ObjectId().toString())
    const judged = await observe(s)
    expect(judged.verdict).toBe('PASS')
    const [kept] = ((await ServerNode.findById(a.nodeId).lean()) as any).orgState
    expect([kept.head, kept.numbering.reason, kept.numbering.detail, kept.wentBack.reason]).toEqual([41, 'promoted', 'a field test', 'mirror_ahead'])
    expect(new Date(kept.at).getTime()).toBeGreaterThan(at.getTime())
  })

  it('FAILs when something of b changes during the run, whatever the answers were', async () => {
    let done = false
    const { s, lines, b } = await setting({ around: async (p: string) => { if (!done && p.includes('legal-series')) { done = true; await Org.updateOne({ _id: b0.id }, { $set: { slug: 'changed-under-the-client' } }) } } })
    const b0 = { id: s.ctx.b.id }
    const judged = await observe(s)
    expect(b.org._id).toBeDefined()
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('the stable record of org b and its node changed')
    expect(lines.at(-1)).toStartWith('TENANT-NODE-RESULT FAIL')
  })

  it('FAILs when org a moves during the run: its chain, whatever else was fine', async () => {
    let done = false
    const { s } = await setting({ around: async (p: string) => { if (!done && p.includes('legal-series')) { done = true; await MirrorState.updateOne({ orgId: a0.id }, { $set: { watermark: 99, chainHash: 'ff'.repeat(32) } }, { upsert: true }) } } })
    const a0 = { id: s.ctx.a.id }
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('org a did not stay as it was: its chain went from 0::: to 99:ffffffff')
  })

  /** The run is changed by what an outsider does to the cloud when it makes its first request whose path has `path`. */
  const once = (path: string, change: () => Promise<unknown>) => { let done = false; return async (p: string) => { if (!done && p.includes(path)) { done = true; await change() } } }

  it('FAILs when a record of org a changes without its chain moving: the digests of what a move carries are compared', async () => {
    const { s } = await setting({ around: once('legal-series', () => Tag.collection.insertOne({ _id: new mongoose.Types.ObjectId(), orgId: new mongoose.Types.ObjectId(s.ctx.a.id), name: 'changed under the client' } as any)) })
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('org a did not stay as it was: its home, its settings or its records changed')
  })

  it('FAILs when org a\'s mirror record changes beyond the refusal of its own page', async () => {
    const { s } = await setting({ around: once('legal-series', () => MirrorState.updateOne({ orgId: s.ctx.a.id }, { $push: { alarms: { kind: 'clone_alarm', at: new Date() } }, $setOnInsert: { watermark: 0, chainHash: '' } }, { upsert: true })) })
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('its mirror record changed beyond the refusal of its own page (its alarms)')
  })

  it('FAILs when node a\'s account of org a changes during the run', async () => {
    const { s } = await setting({ around: once('reconcile/ids', () => ServerNode.updateOne({ _id: s.ctx.nodeId }, { $set: { orgState: [{ orgId: s.ctx.a.id, at: new Date(), numbering: { reason: 'promoted', since: new Date() } }] } })) })
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('node a\'s account of it changed')
  })

  it('FAILs when an invite of org a that was there changes during the run, and when the one the run made is left unrevoked', async () => {
    const invite = (a: any) => ({ code: 'kept-invite-0001', orgId: a.org._id, inviterId: a.admin._id, targetEmail: 'kept@shop.test', maxUses: 1, status: 'active', expiresAt: new Date(Date.now() + 86_400_000) })
    const first = await setting({ around: once('reconcile/ids', () => Invite.updateOne({ code: 'kept-invite-0001' }, { $set: { status: 'expired' } })) })
    await Invite.create(invite(first.a) as any)
    const changed = await observe(first.s)
    expect([changed.verdict, changed.line]).toEqual(['FAIL', 'org a did not stay as it was: its invites changed'])
    // The revoke is refused as one of an invite that was accepted already: the invite the run made stays live.
    const second = await setting({ around: once('relay/invites/revoke', () => Invite.updateMany({ orgId: second.s.ctx.a.id, origin: 'node' }, { $set: { useCount: 1 } })) })
    const left = await observe(second.s)
    expect([left.verdict, left.line]).toEqual(['FAIL', 'org a did not stay as it was: the invite the run made for it is active, not revoked'])
  }, 60_000)

  it('FAILs when org b is put on hold during the run, as the cloud would do for a claim of a newer home record that it heard from node a', async () => {
    const { s } = await setting({ around: once('org-state', () => OrgHome.updateOne({ orgId: s.ctx.b.id }, { $set: { state: 'hold' } })) })
    const judged = await observe(s)
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toContain('the stable record of org b and its node changed')
  })

  it('says NA, never PASS, when node a has no seal key: the cloud answers the credential feed before it looks at any org', async () => {
    const { s, a, lines } = await setting()
    await ServerNode.updateOne({ _id: a.nodeId }, { $unset: { sealKey: 1 } })
    const judged = await observe(s)
    expect(judged.verdict).toBe('NA')
    expect(judged.line).toContain('credential-changes: node a has no seal key, so the cloud answered 409 no_seal_key before it looked at any org')
    expect(lines.filter(l => l.startsWith('TENANT-NODE-REQUEST credential-changes'))).toEqual([])
  })

  it('says NA for the move report when an org\'s move is in a state where the pair would test no boundary', async () => {
    const aborted = await setting()
    aborted.s.ctx.b.moveState = 'aborted'
    const one = await observe(aborted.s)
    expect(one.verdict).toBe('NA')
    expect(one.line).toContain('moves-copied: org b\'s move is aborted, and node b\'s own report of it would be refused the same way')
    expect(answersOf(aborted.lines, 'moves-copied')).toEqual([])
    const verifying = await setting()
    verifying.s.ctx.a.moveState = 'verifying'
    const two = await observe(verifying.s)
    expect(two.verdict).toBe('NA')
    expect(two.line).toContain('moves-copied: org a\'s move is verifying, and node a\'s report of it would act on it')
  }, 60_000)

  for (const state of ['copying', 'verifying']) {
    it(`asks the move report of org b while its move is ${state}, a state in which node b's own report would be heard`, async () => {
      const { s, lines, b } = await setting()
      await OrgMove.updateOne({ _id: b.move._id }, { $set: { state, bundle: { file: 'copy.bundle', sha256: 'f'.repeat(64), bytes: 1, documents: 0, people: 0, credentials: 0 } } })
      s.ctx.b = await orgRef(b.org, b.node, s.ctx.oid)
      expect(s.ctx.b.moveState).toBe(state)
      const judged = await observe(s)
      expect(judged.verdict).toBe('PASS')
      expect(answersOf(lines, 'moves-copied')).toEqual(['a 200 no code accepted', 'b 409 not_copying refused'])
      expect(((await OrgMove.findById(b.move._id).lean()) as any).state).toBe(state)
    }, 60_000)
  }

  it('says NA when org b\'s own join cannot be made, and when node b takes it before the pair is asked', async () => {
    const noInviter = await setting()
    noInviter.s.ctx.b.inviter = '65f000000000000000000001'
    const one = await observe(noInviter.s)
    expect(one.verdict).toBe('NA')
    expect(one.line).toContain('member-joins: node b\'s own invitation was not recorded (403 inviter_unknown)')
    expect(answersOf(noInviter.lines, 'member-joins')).toEqual([])
    const taken = await setting({ around: once('member-joins', () => Invite.updateMany({ orgId: taken.s.ctx.b.id, 'join.state': 'accepted' }, { $set: { 'join.state': 'joined' } })) })
    const two = await observe(taken.s)
    expect(two.verdict).toBe('NA')
    expect(two.line).toContain('member-joins: node b took its own join before the pair was asked')
  }, 60_000)

  it('FAILs a request naming b that the cloud does not refuse: node a serving b\'s org too', async () => {
    const { s, a, b } = await setting()
    await ServerNode.updateOne({ _id: a.nodeId }, { $addToSet: { orgIds: b.org._id } })
    const judged = await observe({ ...s, nodeA: (await ServerNode.findById(a.nodeId).lean()) as any })
    expect(judged.verdict).toBe('FAIL')
    expect(judged.line).toMatch(/for b answered/)
  })

  it('says NA, with its reason, for what the lane could not make: the socket held by master a', async () => {
    const { s, lines } = await setting({ socket: async () => 'master a still holds its bulk socket' })
    const judged = await observe(s)
    expect(judged.verdict).toBe('NA')
    expect(lines.at(-1)).toContain('page, blob-sync, blob-chunk: master a still holds its bulk socket')
  })

  it('FAILs, and never says NA, for a node a that serves b as well', async () => {
    const [a, b] = [await aShop(), await aShop()]
    await ServerNode.updateOne({ _id: a.nodeId }, { $addToSet: { orgIds: b.org._id }, $set: { ephemeral: true } })
    const stop: any = await captureRejection(run(String(a.org.slug), String(b.org.slug), 'http://127.0.0.1:4001', 0))
    expect(stop).toBeInstanceOf(Stop)
    expect([stop.verdict, stop.why]).toEqual(['FAIL', expect.stringContaining('node a serves org')])
  })

  it('the page for b is refused as the product refuses a node that is not registered for the org, and the page for a is applied', async () => {
    const [a, b] = [await aShop(), await aShop()]
    const client = mongoose.connection.getClient() as any
    const db = mongoose.connection.db as any
    const tag = new mongoose.Types.ObjectId().toString()
    const chain = { epoch: 1, instanceEpoch: 'tn-instance', journalEpoch: 1, watermark: 0, chainHash: '' }
    const forB = await applyPage(client, db, decodePage(pageFor(String(b.org._id), a.nodeId, chain, 'tn0123456789', tag)), { nodeId: a.nodeId })
    expect(forB).toMatchObject({ ok: false, refused: 'not_registered' })
    expect(await Tag.countDocuments({ _id: tag })).toBe(0)
    const forA = await applyPage(client, db, decodePage(pageFor(String(a.org._id), a.nodeId, chain, 'tn0123456789', tag)), { nodeId: a.nodeId })
    expect(forA).toMatchObject({ ok: true, watermark: 1 })
    expect(await Tag.countDocuments({ _id: tag, orgId: a.org._id })).toBe(1)
    // The one thing a refusal leaves, by design: node a's own row counts it, and b's mirror has no record of it (#1262).
    expect(await MirrorState.countDocuments({ orgId: b.org._id })).toBe(0)
    expect(((await ServerNode.findById(a.nodeId).lean()) as any).pagesRefused).toMatchObject({ count: 1, last: { reason: 'not_registered', detail: 'the node is not registered for this org' } })
    // And the page for a with an epoch past a's home is refused after the registration check, the chain where it was.
    const stale = await applyPage(client, db, decodePage(pageFor(String(a.org._id), a.nodeId, { ...chain, watermark: 1, chainHash: forA.ok ? forA.chainHash : '', epoch: 2 }, 'tn0123456789', new mongoose.Types.ObjectId().toString())), { nodeId: a.nodeId })
    expect(stale).toMatchObject({ ok: false, refused: 'not_home', watermark: 1 })
  })
})
