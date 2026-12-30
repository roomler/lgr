import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, Contact, Invoice, MirrorBlob, MirrorState, NodeState, Org, OrgHome, OrgMove, POSSession, ServerNode } from 'db/models'
import { forgetAllHomes, homeNewOrg, homeOf } from 'db/home/home'
import { ENGINE_ID, enableOrgs, historyLost, seedOrg } from 'services/biz/replication/capture'
import { stopCapture } from 'services/biz/replication/engine'
import { BSON, PAGE_BYTES, buildPage, rejournal } from 'services/biz/replication/pages'
import { applyPage } from 'services/biz/replication/apply'
import { mirrorIdsFor, mirrorReconcileTick, reconcileReported } from 'services/biz/replication/reconcile'
import { issuedSale } from 'services/biz/replication/issued-sales'
import { salesNaming } from 'services/biz/replication/named-by-sales'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode, recordOrgState } from 'services/biz/node/node.service'
import { HOME_LINE_VERSION, canonical, homeDigests, homeLine } from 'services/biz/move/home-digest'
import { collectionDigests, moveCollections } from 'services/biz/move/move-bundle'
import { DRAIN_WAIT_MS, FREEZE_WAIT_MS, drained, moveBackTick, preflightMoveBack, startMoveBack, tenureEnd as tenureEndOf } from 'services/biz/move/move-back.service'
import { SALE_IDS_MAX } from 'services/biz/move/sale-ids'
import { abortMove, movesForNode, preflightMove, startMove } from 'services/biz/move/move.service'
import { TAKE_OVER_MASTER_VERSION } from 'services/biz/move/master-version'
import { DRAIN_AFTER_MS, moveWorkerTick } from 'services/biz/move/move-worker.service'
import { fencedExportPath } from 'services/biz/move/fenced-export.service'
import { blobPath, filesMirrored } from 'services/biz/replication/mirror-blobs'
import { movedFor } from 'services/biz/desktop/repoint.service'
import { homeStatus } from 'services/biz/home/home-status.service'
import { acceptedRepointKeys, verifyRepoint } from 'services/biz/desktop/repoint-token'
import { handleUplinkClose, handleUplinkMessage, handleUplinkOpen } from '../../../api/src/websocket/uplink'
import { createApiApp } from '../../../api/src/api.js'

/**
 * Moving an org from its master back to lgrai.app (FR-20.80, plan step P3-6c).
 *
 * Global's half runs here as global, over a mirror the test lays out as pages would have. The master's
 * half runs as a master against the same database, with a stand-in for lgrai.app's node routes.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const ENROLL = 'https://lgrai.app/api/node/v1/enroll'
const TOKEN = 'https://lgrai.app/api/node/v1/token'
const saved = { role: config.node.role, id: (config.node as any).id, tokenFile: config.outbox.tokenFile, upload: config.upload.dir, baseUrl: config.oauth.baseUrl }
const sockets: any[] = []
let root = ''
let n = 0
/** A drain answer without R12's since and latest detail, which every wait carries: asserted where they are the point. */
const bare = ({ since: _since, detail: _detail, ...rest }: any) => rest

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

beforeEach(() => {
  ;(config.node as any).role = 'global'
  root = mkdtempSync(join(tmpdir(), 'lgr-mb-'))
  ;(config.upload as any).dir = root
})

afterEach(async () => {
  for (const ws of sockets.splice(0)) await handleUplinkClose(ws)
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.outbox as any).tokenFile = saved.tokenFile
  ;(config.upload as any).dir = saved.upload
  ;(config.oauth as any).baseUrl = saved.baseUrl
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

const db = () => mongoose.connection.db as any
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

function fakeWs() {
  const sent: any[] = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return { raw: { id: Math.random() }, send: (s: string) => { sent.push(JSON.parse(s)) }, close: (code?: number, reason?: string) => { closed.push({ code, reason }) }, sent, closed }
}

/**
 * An org homed on its master, as global holds it: the registered master (Full, connected, healthy, no
 * till open), the org's mirror at watermark 10, a mirrored document whose file arrived as a blob (its
 * stored path holds nothing on global), and the org's own documents.
 */
/** The org's server enrolled here at Full, healthy, connected on both sockets. */
async function connectServer(orgId: unknown, adminId: unknown, stub = makeNodeStub(), health: Record<string, unknown> = {}) {
  const { code } = await mintNodeEnrollmentCode(String(orgId), String(adminId))
  await enrollNode({ ...nodeEnrollBody(stub, ENROLL, { linkLevel: 'full' }), code } as any, [ENROLL])
  const token = (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: TOKEN }), [TOKEN])).token
  // B31: a release that keeps what it leaves with, so a move back confirmed here can be taken over later.
  await ServerNode.updateOne({ _id: stub.nodeId }, { $set: { health: { at: new Date(), api: { ok: true, posOpen: 0, fiscalInFlight: 0 }, disk: { freeBytes: 50 * 1024 ** 3 }, versions: { app: TAKE_OVER_MASTER_VERSION }, ...health } } })
  for (const ch of ['interactive', 'bulk'] as const) {
    const ws = fakeWs()
    handleUplinkOpen(ws, ch)
    await handleUplinkMessage(ws, JSON.stringify({ t: 'hello', v: 1, ch, token, bootNonce: 'boot-move-back', versions: { app: '0.1.0', protocol: 1 } }))
    sockets.push(ws)
  }
  return { stub, token }
}

async function mirrored(opts: { health?: Record<string, unknown> } = {}) {
  ;(config.node as any).role = 'global'
  const org = await createTestOrg({ slug: `move-back-${++n}` } as any)
  const orgId = org._id as any
  const admin = await createTestUser(orgId, { role: 'admin' } as any)
  const { stub, token } = await connectServer(orgId, admin._id, makeNodeStub(), opts.health)
  // The flip of the move here (P3-6a), as it left things.
  await OrgHome.collection.insertOne({ orgId, home: stub.nodeId, epoch: 1, state: 'active', since: new Date() } as any)
  await db().collection('orgs').updateOne({ _id: orgId }, { $set: { homeEpochHighWater: 1 } })
  await db().collection('mirror_state').insertOne({ orgId, nodeId: stub.nodeId, epoch: 1, journalEpoch: 1, watermark: 10, chainHash: 'c'.repeat(64), refused: 0, alarms: [] })
  forgetAllHomes()
  // A document the master made: its file is here only by content.
  const content = randomBytes(3000)
  const rel = `${String(orgId)}/docs/2026-10-27/made-on-the-master.pdf`
  const docId = new mongoose.Types.ObjectId()
  await db().collection('docfiles').insertOne({ _id: docId, orgId, docType: 'invoice', docNumber: `mb-${n}`, docDate: '2026-10-27', originalName: 'made-on-the-master.pdf', currentPath: rel, currentChecksum: sha(content), version: 1, mimeType: 'application/pdf', size: content.length, status: 'uploaded', uploadedAt: new Date() })
  const blob = blobPath(String(orgId), sha(content))
  mkdirSync(dirname(blob), { recursive: true })
  writeFileSync(blob, content)
  await MirrorBlob.create({ orgId, sha256: sha(content), size: content.length, state: 'ok', offset: content.length, source: 'master', nodeId: stub.nodeId })
  await db().collection('contacts').insertMany(Array.from({ length: 5 }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), orgId, type: 'customer', companyName: `Client ${i}`, isActive: true })))
  return { orgId, oid: orgId, admin, nodeId: stub.nodeId, token, content, rel, docId }
}

describe('order-insensitive digests of the home parts (FR-20.80)', () => {
  it('equal whatever the order of fields, different on any value or type', async () => {
    const m = await mirrored()
    const before = await homeDigests(db(), m.oid)
    const before2 = await collectionDigests(db(), m.oid)
    // The mirror writes split documents in its own field order.
    const org: any = await db().collection('orgs').findOne({ _id: m.oid })
    const reordered = Object.fromEntries(Object.entries(org).reverse())
    await db().collection('orgs').replaceOne({ _id: m.oid }, reordered)
    expect(await homeDigests(db(), m.oid)).toEqual(before)
    expect((await collectionDigests(db(), m.oid)).orgs.sha256).not.toBe(before2.orgs.sha256)
    // Global's own parts are not the home's: they never count.
    await db().collection('orgs').updateOne({ _id: m.oid }, { $set: { 'settings.node.mirrorFiles': false, homeEpochHighWater: 7 } })
    expect(await homeDigests(db(), m.oid)).toEqual(before)
    // A value, or only a type, of the home's.
    const B = mongoose.mongo.BSON
    await db().collection('contacts').updateOne({ orgId: m.oid, companyName: 'Client 0' }, { $set: { creditLimit: new B.Int32(5) } })
    const withInt = await homeDigests(db(), m.oid)
    expect(withInt.contacts.sha256).not.toBe(before.contacts.sha256)
    await db().collection('contacts').updateOne({ orgId: m.oid, companyName: 'Client 0' }, { $set: { creditLimit: new B.Double(5) } })
    expect((await homeDigests(db(), m.oid)).contacts.sha256).not.toBe(withInt.contacts.sha256)
    expect(canonical({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 3 } })).toEqual({ a: { c: 3, d: [{ y: 2, z: 1 }] }, b: 1 })
    expect(JSON.stringify(canonical({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 3 } }))).toBe('{"a":{"c":3,"d":[{"y":2,"z":1}]},"b":1}')
  }, 60_000)

  // B31: a server proves its old copy against digests a cloud verified, maybe releases ago. A line read
  // another way would call an unchanged copy changed, so the line carries a version.
  const entry = (name: string) => moveCollections().find(e => e.collection === name)!
  const B = mongoose.mongo.BSON
  const fixtureOrg = new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d1')
  /**
   * K8: the documents whose fields are split between the home, global and the server they are on. Each fixture holds
   * fields of every owner, so a change of how they split is a change of the line.
   */
  const splitFixtures = (orgId = fixtureOrg): [string, Record<string, unknown>][] => [
    ['users', { _id: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d4'), orgId, identityId: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d5'), roleId: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d6'), username: 'ana', operatorCode: '0007', isActive: true, email: 'ana@fixture.test', firstName: 'Ana', lastName: 'Shop', password: 'a word, not a hash', lastLoginAt: new Date('2026-12-02T08:00:00Z'), createdAt: new Date('2026-12-01T10:00:00Z') }],
    ['desktops', { _id: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d7'), orgId, name: 'Till 1', hostname: 'till-1', status: 'active', keyEpoch: new B.Int32(2), fiscalDeviceIds: [new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d8')], lastSeenAt: new Date('2026-12-02T09:00:00Z'), lastPresence: { at: new Date('2026-12-02T09:00:00Z'), online: true } }],
    ['fiscaldevices', { _id: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d8'), orgId, name: 'Till printer', deviceNumber: 'DT000001', manufacturer: 'eltrade', connectionType: 'desktop', connectionParams: { port: 'COM3', baudRate: new B.Int32(115200) }, isActive: true, status: 'online', lastCommunicationAt: new Date('2026-12-02T09:00:00Z'), bridgeLostAt: null, serverHeldAt: null, clockHeld: true }],
  ]
  /** L3: the paths of the same models that the fixtures above lack, each document again with fields of every owner. */
  const morePaths = (orgId = fixtureOrg): [string, Record<string, unknown>][] => {
    const at = (day: number) => new Date(`2026-12-0${day}T10:00:00Z`)
    const id = (last: string) => new B.ObjectId(`6750a1b2c3d4e5f6a7b8c9${last}`)
    return [
      ['users', {
        _id: id('e4'), orgId, identityId: id('e5'), username: 'boris', middleName: 'Petrov', position: 'Cashier', avatar: 'avatars/boris.png',
        isActive: false, deactivatedAt: at(3), preferences: { locale: 'bg', theme: 'dark', dashboard: { tiles: ['sales', 'stock'] } },
        roleHistory: [{ roleId: id('d6'), roleName: 'Cashier', startDate: at(1), endDate: at(3), assignedBy: id('d4'), assignedAt: at(1) }],
        oauthProviders: [{ provider: 'google', providerId: 'a provider id' }], email: 'boris@fixture.test', lastLoginAt: at(2), createdAt: at(1), updatedAt: at(3),
      }],
      ['desktops', {
        _id: id('e7'), orgId, name: 'Till 2', nameAdminSet: true, machineId: 'a machine id', installationId: 'an installation id',
        os: { platform: 'windows', version: '11', arch: 'x64' }, publicKey: 'a public key, in words', keyRotatedAt: at(2), ephemeral: false,
        ephemeralTtlSec: new B.Int32(3600), enrollKeyId: id('e8'), enrolledBy: id('d4'), enrolledAt: at(1), revokedAt: at(3), revokedBy: id('d4'),
        revokeReason: 'replaced by till 3', appVersion: '0.1.16', capabilities: { fiscalBridge: true, serialPorts: ['COM3'] }, startPath: '/pos/',
        updateRequestedAt: at(2), updateRequestedBy: 'admin', updateRecovery: { kind: 'rolled_back', version: '0.1.16', fallback: '0.1.15', failedStarts: new B.Int32(2), reason: 'did not start', occurredAt: at(2), reportedAt: at(2) },
        lastSeenAt: at(3), createdAt: at(1), updatedAt: at(3),
      }],
      ['fiscaldevices', {
        _id: id('e9'), orgId, name: 'Back office printer', firmwareVersion: '1.04', warehouseId: id('ea'), workstationId: id('eb'), isActive: false,
        deactivatedAt: at(3), status: 'offline', createdAt: at(1), updatedAt: at(3),
      }],
    ]
  }
  /** The paths the models gained after the pins above, each with a pin of its own: the line of a document without them is as it was. */
  const pathsSince = (orgId = fixtureOrg): [string, Record<string, unknown>][] => [
    ['fiscaldevices', {
      _id: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9ec'), orgId, name: 'Moved printer', warehouseId: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9ea'), isActive: true,
      stoodIn: [{ warehouseId: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9ed'), until: new Date('2026-12-04T10:00:00Z') }],
    }],
  ]
  it('the line of a document is pinned to its version: a change of the line is a change of the version', () => {
    const orgId = fixtureOrg
    const lines = [
      homeLine(entry('contacts'), { _id: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d2'), orgId, type: 'customer', companyName: 'Fixture Ltd', isActive: true, creditLimit: new B.Int32(5), balance: new B.Double(5), tags: ['b', 'a'], address: { street: 'Main 1', city: 'Sofia' }, createdAt: new Date('2026-12-01T10:00:00Z') }),
      // Global's own parts never count.
      homeLine(entry('orgs'), { _id: orgId, name: 'Fixture', slug: 'fixture', homeEpochHighWater: new B.Int32(3), settings: { node: { mirrorFiles: false }, timezone: 'Europe/Sofia' } }),
      // Nor what each server derives for itself.
      homeLine(entry('invoices'), { _id: new B.ObjectId('6750a1b2c3d4e5f6a7b8c9d3'), orgId, invoiceNumber: 'INV-2026-00001', numberHead: 'INV-2026-', numberSeq: new B.Int32(1), total: B.Decimal128.fromString('1.10'), issueDate: new Date('2026-12-01T00:00:00Z') }),
      ...splitFixtures(orgId).map(([name, doc]) => homeLine(entry(name), doc)),
    ]
    expect({ version: HOME_LINE_VERSION, sha256: createHash('sha256').update(lines.join('')).digest('hex') }).toEqual({ version: 1, sha256: '7d277b9116553bc82e3b42c8cfa52019e61fb4e6dd57baa93b07a48435850524' })
    // L3: the paths those fixtures lack, pinned the same way.
    const more = morePaths(orgId).map(([name, doc]) => homeLine(entry(name), doc))
    expect({ version: HOME_LINE_VERSION, sha256: createHash('sha256').update(more.join('')).digest('hex') }).toEqual({ version: 1, sha256: '63f684a48b1186bcfc0a1ef5bbfb07c9ce53c63b613b2a167b9eba1ad2ea4230' })
    // #1751: `stoodIn`.
    const since = pathsSince(orgId).map(([name, doc]) => homeLine(entry(name), doc))
    expect(since.join('')).toContain('"stoodIn":[{"until":')
    expect({ version: HOME_LINE_VERSION, sha256: createHash('sha256').update(since.join('')).digest('hex') }).toEqual({ version: 1, sha256: '0cc513f8ecde079760481aa72da413fca3520946cd894fac1edecc2023d71f44' })
  })

  // L3: the pin sees a change of how a path splits only where a fixture holds the path. Every path the three split
  // models declare is in a pinned fixture or listed with why not, and a path a model gains fails here until it is
  // placed in one of the two.
  it('every path the split models declare is in a pinned fixture, or listed with why not', () => {
    /** A declared path no fixture holds, as `<collection>.<path>`, with why not. None so far. */
    const unheld: Record<string, string> = {}
    const holds = (doc: Record<string, unknown>, path: string) =>
      path.split('.').reduce<unknown>((v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), doc) !== undefined
    const fixtures = [...splitFixtures(), ...morePaths(), ...pathsSince()]
    const missing = ['users', 'desktops', 'fiscaldevices'].flatMap(name => {
      const e = entry(name)
      const docs = fixtures.filter(([n]) => n === name).map(([, d]) => d)
      return [...(e.home ?? []), ...(e.global ?? []), ...(e.node ?? [])]
        .filter(p => !docs.some(d => holds(d, p)) && !(`${name}.${p}` in unheld))
        .map(p => `${name}.${p}`)
    })
    expect(missing).toEqual([])
  })
})

describe('what a confirmed move back keeps (FR-20.80, B31)', () => {
  it('the digests it verified, when, and the version of their line, through the flip', async () => {
    const m = await mirrored()
    const id = String((await startMoveBack(String(m.orgId), { id: String(m.admin._id) }) as any)._id)
    const ours = await homeDigests(db(), m.oid)
    // A difference waits, and keeps nothing.
    expect(bare(await drained(m.nodeId, id, { head: 10, journalEpoch: 1, digests: { ...ours, contacts: { count: 5, sha256: 'a'.repeat(64) } } }))).toEqual({ wait: 'digests', mismatch: ['contacts'] })
    expect(((await OrgMove.findById(id).lean()) as any).verified).toBeUndefined()

    const before = Date.now()
    expect(await drained(m.nodeId, id, { head: 10, journalEpoch: 1, digests: ours })).toEqual({ wait: 'placing' })
    const kept: any = ((await OrgMove.findById(id).lean()) as any).verified
    expect(kept).toEqual({ digests: ours, at: expect.any(Date), lineVersion: HOME_LINE_VERSION, serverReleaseWhenLeft: TAKE_OVER_MASTER_VERSION })
    expect(kept.at.getTime()).toBeGreaterThanOrEqual(before)
    expect(Number.isSafeInteger(HOME_LINE_VERSION) && HOME_LINE_VERSION > 0).toBe(true)

    // The flip keeps it: it is what a later move to this server reads.
    expect(await moveBackTick()).toBe(1)
    const done: any = await OrgMove.findById(id).lean()
    expect(done.state).toBe('done')
    expect(done.verified).toEqual(kept)
  }, 60_000)
})

/** A move back run to its flip: the master drained, its digests equal. The move's id. */
async function confirmedMoveBack(m: Awaited<ReturnType<typeof mirrored>>) {
  const id = String((await startMoveBack(String(m.orgId), { id: String(m.admin._id) }) as any)._id)
  expect(await drained(m.nodeId, id, { head: 10, journalEpoch: 1, digests: await homeDigests(db(), m.oid) })).toEqual({ wait: 'placing' })
  expect(await moveBackTick()).toBe(1)
  return id
}

/** One more move in the org's record, ended `minutes` from now. */
const ended = (orgId: unknown, kind: string, from: string, to: string, minutes: number, state = 'done') => {
  const at = new Date(Date.now() + minutes * 60_000)
  return OrgMove.create({ orgId, kind, state, from, to, epochFrom: 2, epochTo: 3, startedBy: new mongoose.Types.ObjectId(), startedAt: at, endedAt: at, steps: [] } as any)
}

describe('a move to the same server again: take-over, plain or refused, from the record (B31)', () => {
  const tenureEnd = (orgId: unknown, nodeId: string): Promise<any> => tenureEndOf(String(orgId), nodeId)

  it('takes over the copy a confirmed move back left; another server between, or a take-over aborted, change nothing', async () => {
    const m = await mirrored()
    const id = await confirmedMoveBack(m)
    const kept: any = ((await OrgMove.findById(id).lean()) as any).verified
    // The release it left on stays on the cloud: the server proves its copy against the rest.
    const takeOver = { kind: 'take_over', moveBackId: id, epoch: 2, verified: { digests: kept.digests, at: kept.at, lineVersion: kept.lineVersion } }
    expect(await tenureEnd(m.orgId, m.nodeId)).toEqual(takeOver)
    // Nothing of another server on record: a plain move, whatever it holds.
    expect(await tenureEnd(m.orgId, 'another-server')).toEqual({ kind: 'plain' })

    // A take-over to this server that was aborted, and a tenure of another server since.
    await ended(m.orgId, 'to_master', 'global', m.nodeId, 1, 'aborted')
    await ended(m.orgId, 'to_master', 'global', 'another-server', 2)
    await ended(m.orgId, 'to_global', 'another-server', 'global', 3)
    expect(await tenureEnd(m.orgId, m.nodeId)).toEqual(takeOver)
  }, 60_000)

  // K2: a server that ran a release below the take-over's when it left kept no record of what it left, and no
  // update brings one back. So the release it reported then decides, by numbers, before anything freezes.
  it('a server that left on a release below the take-over is refused before anything freezes, by numbers', async () => {
    const m = await mirrored()
    const runs = (app: string) => ServerNode.updateOne({ _id: m.nodeId }, { $set: { 'health.versions.app': app } })
    await runs('0.1.16')
    const id = await confirmedMoveBack(m)
    // Updated since: what it runs now does not bring back what it did not keep.
    await runs(TAKE_OVER_MASTER_VERSION)
    const row = async () => {
      const h: any = await OrgHome.findOne({ orgId: m.oid }).lean()
      return { home: h?.home, state: h?.state, epoch: h?.epoch }
    }
    const before = await row()
    expect(before).toEqual({ home: 'global', state: 'active', epoch: 2 })
    const line = async () => (await preflightMove(String(m.orgId), m.nodeId, [], 0)).checks.find(c => c.code) as any
    expect(await line()).toMatchObject({ name: 'old_copy_digests_not_kept', ok: false, code: 'digests_not_kept' })
    expect((await captureRejection(startMove(String(m.orgId), m.nodeId, { id: String(m.admin._id) })))?.code).toBe('preflight_failed')
    expect(await OrgMove.countDocuments({ orgId: m.oid, kind: 'to_master' })).toBe(0)
    forgetAllHomes()
    expect(await row()).toEqual(before)
    expect(await homeOf(m.oid, { fresh: true })).toMatchObject({ home: 'global', state: 'active', epoch: 2 })

    // The record decides, by numbers and never by text: 0.1.9 is below the constant, 0.1.100 above it.
    const left = (release: string) => OrgMove.updateOne({ _id: id }, { $set: { 'verified.serverReleaseWhenLeft': release } })
    await left('0.1.9')
    expect((await line())?.code).toBe('digests_not_kept')
    await left(TAKE_OVER_MASTER_VERSION)
    expect(await line()).toMatchObject({ name: 'take_over', ok: true, code: 'take_over' })
    await left('0.1.100')
    expect((await line())?.code).toBe('take_over')
    // A move back verified before the cloud kept the release: it kept nothing.
    await OrgMove.updateOne({ _id: id }, { $unset: { 'verified.serverReleaseWhenLeft': '' } })
    expect((await line())?.code).toBe('digests_not_kept')
  }, 60_000)

  it('refuses, each with its code: a promotion, a move back confirmed before B31, a tenure here since, a tenure with no end', async () => {
    const m = await mirrored()
    const id = await confirmedMoveBack(m)
    const refused = async (nodeId = m.nodeId) => {
      const r = await tenureEnd(m.orgId, nodeId)
      expect(r.reason).toEqual(expect.any(String))
      return [r.kind, r.code]
    }

    const promoted = await ended(m.orgId, 'promote', m.nodeId, 'global', 1)
    expect(await refused()).toEqual(['refused', 'ended_in_promotion'])
    await OrgMove.deleteOne({ _id: promoted._id })

    const again = await ended(m.orgId, 'to_master', 'global', m.nodeId, 1)
    expect(await refused()).toEqual(['refused', 'tenure_open'])
    await OrgMove.deleteOne({ _id: again._id })

    await OrgMove.updateOne({ _id: id }, { $unset: { verified: '' } })
    expect(await refused()).toEqual(['refused', 'digests_not_kept'])

    // A server lgrai.app moved the org to, and no end of that time on record.
    await ended(m.orgId, 'to_master', 'global', 'third-server', 1)
    expect(await refused('third-server')).toEqual(['refused', 'no_record'])
  }, 60_000)
})

describe("global's side (FR-20.80)", () => {
  it('preflight: every check at once; a till open there, a file the server cannot send, an org already here', async () => {
    const m = await mirrored()
    const ok = await preflightMoveBack(String(m.orgId))
    expect(ok).toMatchObject({ ok: true, nodeId: m.nodeId })
    expect(ok.checks.every(c => c.ok)).toBe(true)

    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { 'health.api.posOpen': 1 } })
    expect((await preflightMoveBack(String(m.orgId))).checks.find(c => c.name === 'no_till_open')?.ok).toBe(false)
    await ServerNode.updateOne({ _id: m.nodeId }, { $set: { 'health.api.posOpen': 0 } })

    // A file of the org the server cannot send: blocking, unless left behind.
    const lost = 'f'.repeat(64)
    await db().collection('files').insertOne({ orgId: m.oid, uploadedBy: new mongoose.Types.ObjectId(), originalName: 'lost.pdf', storagePath: `${String(m.orgId)}/docs/lost.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 5, sha256: lost, module: 'files' })
    await MirrorBlob.create({ orgId: m.oid, sha256: lost, state: 'wanted', offset: 0, failures: 1, retryAt: new Date(Date.now() + 3600_000), lastError: { reason: 'missing_on_master', at: new Date() } })
    const blocked = await preflightMoveBack(String(m.orgId))
    expect(blocked.checks.find(c => c.name === 'files')).toMatchObject({ ok: false })
    expect(blocked.files).toMatchObject({ missingOnMaster: 1 })
    expect((await preflightMoveBack(String(m.orgId), true)).ok).toBe(true)

    // Not homed on a master at all.
    await OrgHome.updateOne({ orgId: m.oid }, { $set: { home: 'global' } })
    forgetAllHomes()
    expect((await preflightMoveBack(String(m.orgId))).checks.find(c => c.name === 'home_master')?.ok).toBe(false)
  }, 60_000)

  it('B31 (R13): does not start while the server reports its numbering locked for the org; the words say to record the last numbers there first', async () => {
    const m = await mirrored()
    const node: any = await ServerNode.findById(m.nodeId).lean()
    // What the server reports of the org each minute (`reportOrgState`): here, legal numbering locked since a restore.
    const report = (numbering?: Record<string, unknown>) =>
      recordOrgState(node, { orgs: [{ orgId: String(m.orgId), head: 10, epoch: 1, state: 'active', ...(numbering ? { numbering } : {}) }] })
    expect(await report({ since: new Date(), reason: 'restored' })).toBe(1)
    const pre = await preflightMoveBack(String(m.orgId))
    expect(pre.ok).toBe(false)
    expect(pre.checks.filter(c => !c.ok)).toEqual([expect.objectContaining({ name: 'numbering_open', detail: expect.stringContaining('records the last numbers') })])
    expect((await captureRejection(startMoveBack(String(m.orgId), { id: String(m.admin._id) })))?.code).toBe('preflight_failed')
    expect(await OrgMove.countDocuments({ orgId: m.oid })).toBe(0)
    // Recorded there: the server's next report carries no lock, and the move back may start.
    await report()
    expect((await preflightMoveBack(String(m.orgId))).ok).toBe(true)
  }, 60_000)

  it('drains: pages up to the frozen head, every file, then equal digests; then puts the files back and flips', async () => {
    const m = await mirrored()
    const move: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    expect(move).toMatchObject({ kind: 'to_global', state: 'freezing', from: m.nodeId, to: 'global', epochFrom: 1, epochTo: 2 })
    expect((await captureRejection(startMoveBack(String(m.orgId), { id: String(m.admin._id) })))?.code).toBe('preflight_failed')
    // The master sees it, among its moves.
    expect((await movesForNode(m.nodeId)).find(x => x.id === String(move._id))).toMatchObject({ kind: 'to_global', state: 'freezing', epochFrom: 1, epochTo: 2 })
    // Records only or not, the files travel during a move back.
    await db().collection('orgs').updateOne({ _id: m.oid }, { $set: { 'settings.node.mirrorFiles': false } })
    expect(await filesMirrored(String(m.orgId))).toBe(true)

    const id = String(move._id)
    // The master froze; its journal ends at 14. The mirror is at 10.
    const t0 = Date.now()
    const pages = await drained(m.nodeId, id, { head: 14, journalEpoch: 1 }, new Date(t0))
    expect(await OrgMove.findById(id).lean()).toMatchObject({ state: 'copying', head: 14, waiting: { on: 'pages' } })
    // R12: each answer that says to wait says since when, and the latest detail; the since stays while the detail moves.
    expect(pages).toEqual({ wait: 'pages', watermark: 10, head: 14, since: new Date(t0).toISOString(), detail: '10 of 14' })
    await db().collection('mirror_state').updateOne({ orgId: m.oid }, { $set: { watermark: 12 } })
    expect(await drained(m.nodeId, id, { head: 14, journalEpoch: 1 }, new Date(t0 + 60_000))).toEqual({ wait: 'pages', watermark: 12, head: 14, since: new Date(t0).toISOString(), detail: '12 of 14' })
    await db().collection('mirror_state').updateOne({ orgId: m.oid }, { $set: { watermark: 14 } })
    // A file a row names that has not arrived.
    const late = randomBytes(100)
    await db().collection('files').insertOne({ orgId: m.oid, uploadedBy: new mongoose.Types.ObjectId(), originalName: 'late.pdf', storagePath: `${String(m.orgId)}/docs/late.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 100, sha256: sha(late), module: 'files' })
    expect(await drained(m.nodeId, id, { head: 14, journalEpoch: 1 }, new Date(t0 + 120_000))).toMatchObject({ wait: 'files', files: { referenced: 2, held: 1 }, since: new Date(t0 + 120_000).toISOString(), detail: '1 of 2' })
    const latePath = blobPath(String(m.orgId), sha(late))
    writeFileSync(latePath, late)
    await MirrorBlob.create({ orgId: m.oid, sha256: sha(late), size: 100, state: 'ok', offset: 100, source: 'master' })
    expect(await drained(m.nodeId, id, { head: 14, journalEpoch: 1 })).toEqual({ need: 'digests' })
    // The master's digests: one contact differs (a page still on its way): wait.
    const ours = await homeDigests(db(), m.oid)
    expect(await drained(m.nodeId, id, { head: 14, journalEpoch: 1, digests: { ...ours, contacts: { count: 5, sha256: 'a'.repeat(64) } } }, new Date(t0 + 180_000))).toEqual({ wait: 'digests', mismatch: ['contacts'], since: new Date(t0 + 180_000).toISOString(), detail: 'contacts' })
    expect(await drained(m.nodeId, id, { head: 14, journalEpoch: 1, digests: ours })).toEqual({ wait: 'placing' })
    expect(await OrgMove.findById(id).lean()).toMatchObject({ state: 'verifying' })

    // The tick: every file back where its row says, then the flip.
    expect(existsSync(join(root, ...m.rel.split('/')))).toBe(false)
    const flipped: string[] = []
    expect(await moveBackTick(new Date(), { flippedBack: nodeId => flipped.push(nodeId) })).toBe(1)
    expect(flipped).toEqual([m.nodeId])
    expect(Buffer.compare(readFileSync(join(root, ...m.rel.split('/'))), m.content)).toBe(0)
    expect(Buffer.compare(readFileSync(join(root, String(m.orgId), 'docs', 'late.pdf')), late)).toBe(0)
    forgetAllHomes()
    expect(await homeOf(m.oid, { fresh: true })).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
    expect(((await db().collection('orgs').findOne({ _id: m.oid })) as any).homeEpochHighWater).toBe(2)
    expect(await db().collection('mirror_state').countDocuments({ orgId: m.oid })).toBe(0)
    // The content store has done its work.
    expect(await MirrorBlob.countDocuments({ orgId: m.oid })).toBe(0)
    expect(existsSync(join(root, String(m.orgId), 'blobs'))).toBe(false)
    const done: any = await OrgMove.findById(id).lean()
    expect(done).toMatchObject({ state: 'done', placed: { placed: 2, present: 0, missing: 0 } })
    // The master is told so, as often as it asks.
    expect(await drained(m.nodeId, id, { head: 14 })).toEqual({ ok: true, epoch: 2, orgId: String(m.orgId), repoints: [] })
    expect(await moveBackTick()).toBe(0)
  }, 60_000)

  it("with the flip's answer comes one signed cloud re-point per desktop of the org (FR-20.82)", async () => {
    const m = await mirrored()
    ;(config.oauth as any).baseUrl = 'https://lgrai.test/'
    const till = new mongoose.Types.ObjectId()
    const gone = new mongoose.Types.ObjectId()
    await db().collection('desktops').insertMany([
      { _id: till, orgId: m.oid, name: 'Till 1', status: 'active' },
      { _id: gone, orgId: m.oid, name: 'Old till', status: 'revoked' },
    ])
    const move: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    await db().collection('mirror_state').updateOne({ orgId: m.oid }, { $set: { watermark: 20 } })
    await drained(m.nodeId, String(move._id), { head: 20, digests: await homeDigests(db(), m.oid) })
    await moveBackTick()
    const done: any = await drained(m.nodeId, String(move._id), { head: 20 })
    expect(done).toMatchObject({ ok: true, epoch: 2 })
    expect(done.repoints.map((r: any) => r.desktopId)).toEqual([String(till)])
    const v = verifyRepoint(done.repoints[0].instruction, acceptedRepointKeys())
    expect(v).toMatchObject({ ok: true, claims: { sub: String(till), org: String(m.orgId), node: 'global', epoch: 2, server: 'https://lgrai.test' } })
    expect((v as any).claims.fp).toBeUndefined()
  }, 60_000)

  it("a file already where its row says stays; one with other bytes there is replaced", async () => {
    const m = await mirrored()
    const abs = join(root, ...m.rel.split('/'))
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, randomBytes(10)) // not what the row names
    const move: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    await db().collection('mirror_state').updateOne({ orgId: m.oid }, { $set: { watermark: 20 } })
    expect(await drained(m.nodeId, String(move._id), { head: 20, digests: await homeDigests(db(), m.oid) })).toEqual({ wait: 'placing' })
    await moveBackTick()
    expect(Buffer.compare(readFileSync(abs), m.content)).toBe(0)
    expect(await OrgMove.findById(move._id).lean()).toMatchObject({ state: 'done', placed: { placed: 1 } })
  }, 60_000)

  it('an abort leaves the home where it is; a server that never froze, or a mirror that never drained, is given up', async () => {
    const m = await mirrored()
    const move: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    await abortMove(String(move._id), 'not today')
    expect(await drained(m.nodeId, String(move._id), { head: 3 })).toMatchObject({ ok: false, state: 'aborted', error: 'not today' })
    forgetAllHomes()
    expect(await homeOf(m.oid, { fresh: true })).toMatchObject({ home: m.nodeId, epoch: 1, state: 'active' })
    // No audit entry written on global for an org homed on its master.
    expect(await AuditLog.countDocuments({ orgId: m.oid, entityType: 'org_move' })).toBe(0)

    const again: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    expect(await moveBackTick(new Date(Date.now() + FREEZE_WAIT_MS + 60_000))).toBe(1)
    expect(await OrgMove.findById(again._id).lean()).toMatchObject({ state: 'aborted', error: 'the server never froze the organisation' })

    const third: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    await drained(m.nodeId, String(third._id), { head: 99 })
    expect(await moveBackTick(new Date(Date.now() + DRAIN_WAIT_MS + 60_000))).toBe(1)
    expect((await OrgMove.findById(third._id).lean() as any).error).toContain('never caught up (pages')
    // Another server's report is not this move's.
    const fourth: any = await startMoveBack(String(m.orgId), { id: String(m.admin._id) })
    expect((await captureRejection(drained(makeNodeStub().nodeId, String(fourth._id), { head: 1 })))?.code).toBe('not_found')
  }, 60_000)
})

describe('a sale a reconcile kept, and a move back (B31)', () => {
  const savedCapture = config.replication.capture
  let mirror: any
  afterEach(async () => {
    await stopCapture()
    ;(config.replication as any).capture = savedCapture
    await mirror?.dropDatabase()
  }, 60_000)

  /**
   * R9: by a REAL reconcile (FR-20.70, the way `mirror-reconcile.flow` makes one), lgrai.app keeps an issued sale that its
   * home no longer has: the server lost the record of its changes and the sale with it. This database is the server's
   * while that happens, then lgrai.app's, holding the mirror as the reconcile left it. The server's digests are kept.
   */
  async function keptByReconcile(opts: { named?: boolean; stores?: boolean } = {}) {
    const stub = makeNodeStub()
    const client = mongoose.connection.getClient() as any
    mirror = client.db(`${db().databaseName}-mirror`)
    await mirror.dropDatabase()
    for (const model of [Contact, Invoice, MirrorState, Org] as any[]) {
      for (const [keys, o] of model.schema.indexes()) await mirror.collection(model.collection.collectionName).createIndex(keys, o)
    }
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = stub.nodeId
    ;(config.replication as any).capture = true
    ;(config.outbox as any).tokenFile = join(root, 'node-token.json')
    writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
    const orgId = (await createTestOrg({ slug: `kept-sale-${++n}` } as any))._id as any
    await homeNewOrg(String(orgId))
    const admin = await createTestUser(orgId, { role: 'admin' } as any)
    await mirror.collection('orgs').insertOne(await db().collection('orgs').findOne({ _id: orgId }))
    await mirror.collection('org_homes').insertOne({ orgId, home: stub.nodeId, epoch: 1, state: 'active' })
    await mirror.collection('nodes').updateOne({ _id: stub.nodeId }, { $set: { status: 'active', linkLevel: 'full' }, $addToSet: { orgIds: orgId } }, { upsert: true })
    const contact = await createTestContact(orgId, { companyName: 'Client' } as any)
    // R10: a sale both still hold, which is not what holds the move back.
    await createTestInvoice(orgId, contact._id as any, { status: 'sent', invoiceNumber: 'INV-2026-00098' } as any)
    const sale = await createTestInvoice(orgId, contact._id as any, { status: 'sent', invoiceNumber: 'INV-2026-00099' } as any)
    // B41 (D9): the kept sale goes to a contact, of an article, at a till session, all made in the window the server
    // loses; and a contact made there that no sale names.
    const named = opts.named ? { contact: (await createTestContact(orgId, { companyName: 'New client' } as any))._id as any, unnamed: (await createTestContact(orgId, { companyName: 'Nobody' } as any))._id as any, product: new mongoose.Types.ObjectId(), till: new mongoose.Types.ObjectId() } : null
    if (named) {
      await db().collection('products').insertOne({ _id: named.product, orgId, name: 'Bolt M8' })
      await db().collection('possessions').insertOne({ _id: named.till, orgId, status: 'closed' })
      await db().collection('invoices').updateOne({ _id: sale._id }, { $set: { contactId: named.contact, lines: [{ productId: named.product, quantity: 1 }], register: { sessionId: named.till } } })
    }
    // B41: four stores made in that window: one on the kept sale's line, one its register's store, one that no invoice
    // names, and one that only a draft names.
    const stores = opts.stores ? { line: new mongoose.Types.ObjectId(), till: new mongoose.Types.ObjectId(), none: new mongoose.Types.ObjectId(), draft: new mongoose.Types.ObjectId() } : null
    if (stores) {
      for (const [code, id] of Object.entries(stores)) await db().collection('warehouses').insertOne({ _id: id, orgId, name: `Store ${code}`, code: `KEPT-${code}` })
      await db().collection('invoices').updateOne({ _id: sale._id }, { $set: { lines: [{ quantity: 1, warehouseId: stores.line }], register: { warehouseId: stores.till } } })
      const draft = await createTestInvoice(orgId, contact._id as any, { status: 'draft', invoiceNumber: 'DRF-INV-2026-00001' } as any)
      await db().collection('invoices').updateOne({ _id: draft._id }, { $set: { lines: [{ quantity: 1, warehouseId: stores.draft }] } })
    }
    const side ={ db: mirror, home: async () => ({ home: stub.nodeId, epoch: 1, state: 'active' as const }) }
    const sync = async () => {
      for (let i = 0; i < 50; i++) {
        const st = await mirror.collection('mirror_state').findOne({ orgId })
        const built = await buildPage(client, db(), orgId, { after: st?.watermark ?? 0, afterHash: st?.chainHash ?? '', nodeId: stub.nodeId })
        if ('empty' in built) return
        if ('refused' in built) throw new Error(`the server would not build: ${built.refused}`)
        const r = await applyPage(client, mirror, built.bytes, { nodeId: stub.nodeId, home: side.home })
        if (!r.ok) throw new Error(`the mirror refused a page: ${r.refused}`)
        for (const rs of r.resend) await rejournal(client, db(), orgId, rs.coll, rs.ids)
      }
    }
    // lgrai.app's two reconcile routes, as its controller answers them.
    const routes = (async (input: any, init?: any) => {
      const url = new URL(String(input))
      const node = await mirror.collection('nodes').findOne({ _id: stub.nodeId })
      if (url.pathname === '/api/node/v1/reconcile/done') return Response.json(await reconcileReported(node, String(orgId), JSON.parse(String(init?.body)), side))
      const q = url.searchParams
      const after = q.has('after') ? BSON.EJSON.parse(q.get('after')!, { relaxed: false }) : undefined
      const page = await mirrorIdsFor(node, String(orgId), { ...(q.has('coll') ? { coll: q.get('coll')! } : {}), ...(after !== undefined ? { after } : {}) }, side)
      return new Response(BSON.EJSON.stringify(page as any, { relaxed: false }), { headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    await enableOrgs(db(), [orgId])
    await sync()
    if (stores) expect(await mirror.collection('warehouses').countDocuments({ _id: { $in: Object.values(stores) } })).toBe(4)
    // The gap: the sale goes from the server with writes its capture never saw, and then the record of its changes.
    await db().collection('invoices').deleteOne({ _id: sale._id })
    if (named) for (const [coll, gone] of [['contacts', named.contact], ['contacts', named.unnamed], ['products', named.product], ['possessions', named.till]] as const) await db().collection(coll).deleteOne({ _id: gone })
    if (stores) for (const gone of Object.values(stores)) await db().collection('warehouses').deleteOne({ _id: gone })
    await db().collection('repl_engine').updateOne({ _id: ENGINE_ID }, { $set: { holder: 'test' }, $setOnInsert: { journalEpoch: 1 } }, { upsert: true })
    const journalEpoch = await historyLost(db(), 'test', 'the test lost it')
    await seedOrg(db(), orgId, journalEpoch)
    await sync()
    await mirrorReconcileTick(routes)
    await sync()
    const st: any = await mirror.collection('mirror_state').findOne({ orgId })
    expect(st.reconcile).toMatchObject({ doneAt: expect.any(Date), kept: [expect.objectContaining({ number: 'INV-2026-00099' })] })
    const server = await homeDigests(db(), orgId)
    // R10: the ids of the issued sales the server still holds, which it sends when lgrai.app asks.
    const serverSales = (await db().collection('invoices').find({ orgId }).toArray()).filter((d: any) => issuedSale('invoices', d)).map((d: any) => String(d._id))
    const head = Number(((await db().collection('repl_orgs').findOne({ orgId })) as any).seq)
    await stopCapture()

    // This database becomes lgrai.app's: the mirror as the reconcile left it, and the server connected.
    await clearCollections()
    for (const c of await mirror.listCollections().toArray()) {
      const docs = c.name === 'nodes' ? [] : await mirror.collection(c.name).find({}).toArray()
      if (docs.length) await db().collection(c.name).insertMany(docs)
    }
    ;(config.node as any).role = 'global'
    forgetAllHomes()
    const { token } = await connectServer(orgId, admin._id, stub)
    return { orgId, oid: orgId, admin, nodeId: stub.nodeId, token, sale, server, serverSales, head, journalEpoch, named, stores }
  }

  it('B41 (D9): a repair of the copy keeps the contact, the article and the till session a kept sale names, each with an alarm of its own; a contact no sale names is deleted as before', async () => {
    const k = await keptByReconcile({ named: true })
    const n = k.named!
    const has = async (coll: string, id: unknown) => !!(await db().collection(coll).findOne({ _id: id as any }))
    expect([await has('contacts', n.contact), await has('products', n.product), await has('possessions', n.till), await has('contacts', n.unnamed)]).toEqual([true, true, true, false])
    const st: any = await db().collection('mirror_state').findOne({ orgId: k.oid })
    const alarms = st.alarms.filter((a: any) => a.kind === 'named_kept')
    expect(alarms.map((a: any) => a.detail.split(':')[0]).sort()).toEqual([`contacts ${n.contact}`, `possessions ${n.till}`, `products ${n.product}`].sort())
    expect(alarms.every((a: any) => a.detail.includes('INV-2026-00099'))).toBe(true)
    // Each lookup is one that an index of the copy's invoices serves within the org, bounded by the one id. (On three
    // invoices the planner may take any index that starts with the org; the lookup names none, so a missing index
    // never stops the apply.)
    for (const [coll, id, key] of [['contacts', n.contact, { orgId: 1, contactId: 1 }], ['products', n.product, { orgId: 1, direction: 1, 'lines.productId': 1 }], ['possessions', n.till, { orgId: 1, 'register.sessionId': 1 }]] as const) {
      const plan = JSON.stringify(((await mirror.collection('invoices').find(salesNaming(k.oid, coll, id)).hint(key).explain()) as any).queryPlanner.winningPlan)
      expect([coll, plan.includes('IXSCAN'), plan.includes(String(id))]).toEqual([coll, true, true])
    }
  }, 120_000)

  it('B41: a repair of the copy keeps a store that the kept sale names on a line or as its register store, each with an alarm; a store no invoice names, and one only a draft names, are deleted as before', async () => {
    const k = await keptByReconcile({ stores: true })
    const s = k.stores!
    const has = async (id: unknown) => !!(await db().collection('warehouses').findOne({ _id: id as any }))
    expect([await has(s.line), await has(s.till), await has(s.none), await has(s.draft)]).toEqual([true, true, false, false])
    const st: any = await db().collection('mirror_state').findOne({ orgId: k.oid })
    const alarms = st.alarms.filter((a: any) => a.kind === 'named_kept')
    expect(alarms.map((a: any) => a.detail.split(':')[0]).sort()).toEqual([`warehouses ${s.line}`, `warehouses ${s.till}`].sort())
    expect(alarms.every((a: any) => a.detail.includes('INV-2026-00099'))).toBe(true)
  }, 120_000)

  it('B41: the page that deletes the four stores reads the stores the issued invoices name once, and a page that deletes no store reads nothing', async () => {
    // Counted at the driver, which costs the code nothing: each aggregate on the copy's invoices that asks for a store.
    const proto = (mongoose.mongo.Collection as any).prototype
    const aggregate = proto.aggregate
    const reads: string[] = []
    proto.aggregate = function (this: any, pipeline: unknown, ...rest: unknown[]) {
      if (this.collectionName === 'invoices' && String(this.dbName).endsWith('-mirror') && JSON.stringify(pipeline).includes('warehouseId')) reads.push(JSON.stringify(pipeline))
      return aggregate.call(this, pipeline, ...rest)
    }
    const k = await keptByReconcile({ stores: true }).finally(() => { proto.aggregate = aggregate })
    expect([await db().collection('warehouses').countDocuments({ _id: { $in: Object.values(k.stores!) } }), reads.length]).toEqual([2, 1])
  }, 120_000)

  const ASK_AGAIN_MS = 10 * 60_000
  const waitingOf = async (id: unknown) => ((await OrgMove.findById(id).lean()) as any)?.waiting
  /** The kept sale's move back, started and drained up to its digests. */
  async function startedOn(k: Awaited<ReturnType<typeof keptByReconcile>>) {
    const move: any = await startMoveBack(String(k.orgId), { id: String(k.admin._id) })
    const report = { head: k.head, journalEpoch: k.journalEpoch }
    expect(await drained(k.nodeId, String(move._id), report)).toEqual({ need: 'digests' })
    return { move, id: String(move._id), report: { ...report, digests: k.server } }
  }
  /** lgrai.app's answer that asks the server for the ids of its issued sales: an older server reads only `wait`. */
  const asked = { wait: 'digests', mismatch: ['invoices'], need: 'sales', of: ['invoices'] }
  /** B41 (D10): the action lgrai.app names, in words, when the server's complete ids show sales only its copy holds. */
  const KEPT_WORDS = 'bring them into the server\'s books with its import of lgrai.app\'s kept sales, then move back again'
  const DIFFER = 'invoices; issued sales lgrai.app holds and the server does not: INV-2026-00099'

  it('R9, R10, B41: made by a real reconcile, the preflight passes; while the sales\' digests differ lgrai.app asks the server for the ids of its issued sales, at most once in ten minutes; the one its copy holds and the server lacks is named with the action that brings it into the server\'s books, and the move back ends at once', async () => {
    const k = await keptByReconcile()
    const pre = await preflightMoveBack(String(k.orgId))
    expect({ ok: pre.ok, failed: pre.checks.filter(c => !c.ok).map(c => c.name), names: JSON.stringify(pre.checks).includes('INV-2026-00099') }).toEqual({ ok: true, failed: [], names: false })
    const { move, id, report } = await startedOn(k)
    const t0 = Date.now()
    expect(bare(await drained(k.nodeId, id, report, new Date(t0)))).toEqual(asked)
    expect(await waitingOf(move._id)).toMatchObject({ on: 'digests', detail: 'invoices' })
    // Not asked again inside ten minutes while they still differ; asked again after them.
    expect(bare(await drained(k.nodeId, id, report, new Date(t0 + ASK_AGAIN_MS - 1_000)))).toEqual({ wait: 'digests', mismatch: ['invoices'] })
    expect(bare(await drained(k.nodeId, id, report, new Date(t0 + ASK_AGAIN_MS + 1_000)))).toEqual(asked)
    // The server's answer, through its route: ids only. lgrai.app names what its copy holds and the server's list lacks,
    // and the action that brings it into the server's books.
    const res = await createApiApp().handle(new Request(`http://localhost/api/node/v1/moves/${id}/drained`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k.token}` }, body: JSON.stringify({ ...report, sales: { ids: { invoices: k.serverSales } } }) }))
    const answer = await res.json()
    expect(bare(answer)).toEqual({ wait: 'digests', mismatch: ['invoices'], action: 'import_kept_sales' })
    const named = await waitingOf(move._id)
    expect([named.on, named.detail]).toEqual(['digests', `${DIFFER}; ${KEPT_WORDS}`])
    // R12: the answer says since when and the latest detail, the sale and the action named: the server's banner shows them so.
    expect([answer.since, answer.detail]).toEqual([new Date(named.since).toISOString(), named.detail])
    // B41 (D11): at once, not after six hours. The move back ends, its error naming the action, and the server's next
    // report is answered that it ended, on which the server unfreezes.
    const ended: any = await OrgMove.findById(move._id).lean()
    expect([ended.state, ended.error]).toEqual(['aborted', `the mirror cannot catch up (digests: ${DIFFER}); ${KEPT_WORDS}`])
    expect(await drained(k.nodeId, id, report)).toEqual({ ok: false, state: 'aborted', error: ended.error })
    expect(await moveBackTick(new Date(Date.now() + DRAIN_WAIT_MS + 60_000))).toBe(0)
  }, 120_000)

  it('B41: once the server reports the digests its import of the kept sale leaves, equal to the copy\'s, a new move back of the org finishes: answered ok, and the org lives on lgrai.app at the next epoch', async () => {
    const k = await keptByReconcile()
    // The move back that names the kept sale ends at once, with the action.
    const first = await startedOn(k)
    expect(bare(await drained(k.nodeId, first.id, first.report))).toEqual(asked)
    expect(bare(await drained(k.nodeId, first.id, { ...first.report, sales: { ids: { invoices: k.serverSales } } }))).toEqual({ wait: 'digests', mismatch: ['invoices'], action: 'import_kept_sales' })
    expect(await OrgMove.findById(first.id).lean()).toMatchObject({ state: 'aborted' })
    // The server imported the sale and its pages reached the copy (kept-import.flow, D): its digests are the copy's.
    const report = { head: k.head, journalEpoch: k.journalEpoch }
    const again = await startMoveBack(String(k.orgId), { id: String(k.admin._id) })
    expect(again).toMatchObject({ kind: 'to_global', state: 'freezing', epochFrom: 1, epochTo: 2 })
    const id = String(again._id)
    expect(await drained(k.nodeId, id, report)).toEqual({ need: 'digests' })
    expect(await drained(k.nodeId, id, { ...report, digests: await homeDigests(db(), k.oid) })).toEqual({ wait: 'placing' })
    expect(await moveBackTick(new Date())).toBe(1)
    forgetAllHomes()
    expect(await homeOf(k.oid, { fresh: true })).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
    expect(await drained(k.nodeId, id, report)).toEqual({ ok: true, epoch: 2, orgId: String(k.orgId), repoints: [] })
  }, 120_000)

  it('B41: however many sales only the copy holds, the detail stays within its bounds, names as many as fit and counts the rest, and ends with the action; so does the error', async () => {
    const k = await keptByReconcile()
    const many = Array.from({ length: 60 }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), orgId: k.oid, status: 'sent', invoiceNumber: `INV-2026-2${String(i).padStart(4, '0')}` }))
    await db().collection('invoices').insertMany(many)
    const { move, id, report } = await startedOn(k)
    expect(bare(await drained(k.nodeId, id, report))).toEqual(asked)
    const answer = await (await postDrained(k, id, report, { ids: { invoices: k.serverSales } })).json()
    expect(bare(answer)).toEqual({ wait: 'digests', mismatch: ['invoices'], action: 'import_kept_sales' })
    const [, list, more] = answer.detail.match(/does not: (.*) and (\d+) more; /)
    expect([answer.detail.length <= 500, answer.detail.endsWith(`; ${KEPT_WORDS}`), list.split(', ').length + Number(more)]).toEqual([true, true, 61])
    const ended: any = await OrgMove.findById(move._id).lean()
    expect([ended.state, ended.error.endsWith(`); ${KEPT_WORDS}`)]).toEqual(['aborted', true])
  }, 120_000)

  it('R10, B41: a server that does not answer the ask (an earlier release), holds more sales than it sends ids for, or whose complete ids name no sale only the copy holds, leaves the wait as it was: the collections, no action, no end before the wait\'s, and the abort says so', async () => {
    const k = await keptByReconcile()
    const { move, id, report } = await startedOn(k)
    const t0 = Date.now()
    expect(bare(await drained(k.nodeId, id, report, new Date(t0)))).toEqual(asked)
    // It reports its digests again a minute later, without the ids: not asked again, the detail as before.
    expect(bare(await drained(k.nodeId, id, report, new Date(t0 + 60_000)))).toEqual({ wait: 'digests', mismatch: ['invoices'] })
    // A server that holds more than it sends ids for says so: nothing is named.
    expect(bare(await drained(k.nodeId, id, { ...report, sales: { over: 50_000 } }, new Date(t0 + 120_000)))).toEqual({ wait: 'digests', mismatch: ['invoices'] })
    expect(((await OrgMove.findById(move._id).lean()) as any).state).toBe('copying')
    // Complete ids that hold the kept sale too: the digests still differ, and nothing is named.
    expect(bare(await drained(k.nodeId, id, { ...report, sales: { ids: { invoices: [...k.serverSales, String(k.sale._id)] } } }, new Date(t0 + 180_000)))).toEqual({ wait: 'digests', mismatch: ['invoices'] })
    expect(await waitingOf(move._id)).toMatchObject({ on: 'digests', detail: 'invoices' })
    expect(((await OrgMove.findById(move._id).lean()) as any).state).toBe('copying')
    expect(await moveBackTick(new Date(Date.now() + DRAIN_WAIT_MS + 60_000))).toBe(1)
    expect(((await OrgMove.findById(move._id).lean()) as any).error).toBe('the mirror never caught up (digests: invoices)')
  }, 120_000)

  /** The server's drain report through its route, as `k`'s server, with `sales`. */
  const postDrained = (k: Awaited<ReturnType<typeof keptByReconcile>>, id: string, report: object, sales: unknown) =>
    createApiApp().handle(new Request(`http://localhost/api/node/v1/moves/${id}/drained`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k.token}` }, body: JSON.stringify({ ...report, sales }) }))
  const fakeIds = (n: number, from = 0) => Array.from({ length: n }, (_, i) => (from + i).toString(16).padStart(24, '0'))

  it('L10: the route takes the ids of the two collections that hold sales, and ids no longer than an id is', async () => {
    const k = await keptByReconcile()
    const { id, report } = await startedOn(k)
    expect(bare(await drained(k.nodeId, id, report))).toEqual(asked)
    expect((await postDrained(k, id, report, { ids: { invoices: k.serverSales, postransactions: [], contacts: [] } })).status).toBe(422)
    expect((await postDrained(k, id, report, { ids: { invoices: [...k.serverSales, 'a'.repeat(25)] } })).status).toBe(422)
    expect((await postDrained(k, id, report, { ids: { invoices: k.serverSales, postransactions: [] } })).status).toBe(200)
  }, 120_000)

  it('L10: ids of a collection lgrai.app did not ask for are not compared: the wait names nothing, as for `over`', async () => {
    const k = await keptByReconcile()
    const { move, id, report } = await startedOn(k)
    const t0 = Date.now()
    expect(bare(await drained(k.nodeId, id, report, new Date(t0)))).toEqual(asked)
    expect(bare(await drained(k.nodeId, id, { ...report, sales: { ids: { invoices: k.serverSales, postransactions: [] } } }, new Date(t0 + 60_000)))).toEqual({ wait: 'digests', mismatch: ['invoices'] })
    expect(await waitingOf(move._id)).toMatchObject({ on: 'digests', detail: 'invoices' })
    expect(((await OrgMove.findById(move._id).lean()) as any).salesOnlyHere.count).toBeUndefined()
  }, 120_000)

  it('L10: more ids in all than the cap, though fewer in each collection, are taken as `over`: the wait names nothing', async () => {
    const k = await keptByReconcile()
    // A till sale only lgrai.app's copy holds: the digests of both collections that hold sales differ.
    await db().collection('postransactions').insertOne({ orgId: k.orgId, transactionNumber: 'POS-2026-000001' })
    const { move, id, report } = await startedOn(k)
    const ask: any = await drained(k.nodeId, id, report)
    expect([ask.need, [...ask.of].sort()]).toEqual(['sales', ['invoices', 'postransactions']])
    const half = SALE_IDS_MAX / 2
    const res = await postDrained(k, id, report, { ids: { invoices: [...k.serverSales, ...fakeIds(half)], postransactions: fakeIds(half, half) } })
    expect(res.status).toBe(200)
    const m: any = await OrgMove.findById(move._id).lean()
    expect([m.waiting.on, m.waiting.detail.includes('issued sales'), m.salesOnlyHere.over, m.salesOnlyHere.count]).toEqual(['digests', false, SALE_IDS_MAX, undefined])
  }, 120_000)

  /** B41: `k`'s server asks for the issued sales lgrai.app's copy holds and its own list lacks, through the route. */
  const askKept = (k: Awaited<ReturnType<typeof keptByReconcile>>, body: Record<string, unknown> = {}) =>
    createApiApp().handle(new Request('http://localhost/api/node/v1/reconcile/kept-sales', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k.token}` }, body: JSON.stringify({ orgId: String(k.orgId), coll: 'invoices', ids: k.serverSales, ...body }) }))
  /** The answer as the server reads it (canonical EJSON), and a refusal as its status and code. */
  const keptPage = async (res: Response) => BSON.EJSON.parse(await res.text(), { relaxed: false }) as any
  const refused = async (res: Response) => [res.status, (await res.json()).code]

  it('B41: kept sales are answered only for the org that lives on the asking server, at Full, with no clone alarm; never another org\'s', async () => {
    const k = await keptByReconcile()
    // Another org's issued sale in the same collection, above every id the server sends, held on lgrai.app only.
    const other = (await createTestOrg({ slug: `kept-other-${++n}` } as any))._id as any
    await db().collection('org_homes').insertOne({ orgId: other, home: 'global', epoch: 1, state: 'active' })
    const theirs = await createTestInvoice(other, (await createTestContact(other, { companyName: 'Other' } as any))._id as any, { status: 'sent', invoiceNumber: 'INV-2026-00100' } as any)
    const page = await keptPage(await askKept(k))
    expect(page.sales.map((s: any) => s.invoiceNumber)).toEqual(['INV-2026-00099'])
    expect(JSON.stringify(page)).not.toContain(String(theirs._id))
    // The other org: not the server's (404); registered for it, but it lives on lgrai.app (409).
    expect(await refused(await askKept(k, { orgId: String(other) }))).toEqual([404, 'not_found'])
    await ServerNode.updateOne({ _id: k.nodeId }, { $addToSet: { orgIds: other } })
    expect(await refused(await askKept(k, { orgId: String(other) }))).toEqual([409, 'not_home'])
    // Its own org, while two live uplinks share the server's id, or while it is not linked at Full.
    await ServerNode.collection.updateOne({ _id: k.nodeId } as any, { $set: { cloneAlarm: { at: new Date() } } })
    expect(await refused(await askKept(k))).toEqual([409, 'clone_alarm'])
    await ServerNode.collection.updateOne({ _id: k.nodeId } as any, { $unset: { cloneAlarm: 1 }, $set: { linkLevel: 'control' } })
    expect(await refused(await askKept(k))).toEqual([409, 'not_full'])
  }, 120_000)

  it('B41: a kept sale is answered whole, its BSON types kept, with what it names that the copy holds, once each; never a sale the server listed, a draft, a sale without its number, or another org\'s document; not while the copy\'s reconcile is not done', async () => {
    const k = await keptByReconcile()
    const o = k.oid
    const id = () => new mongoose.Types.ObjectId()
    const other = (await createTestOrg({ slug: `kept-named-${++n}` } as any))._id as any
    const category = { _id: id(), orgId: o, name: 'Bolts' }
    const product = { _id: id(), orgId: o, name: 'Bolt M8', categoryId: category._id }
    const foreign = { _id: id(), orgId: other, name: 'Theirs' }
    const store = { _id: id(), orgId: o, name: 'Store' }
    const till = { _id: id(), orgId: o, warehouseId: store._id, status: 'closed' }
    for (const [coll, doc] of [['productcategories', category], ['products', product], ['products', foreign], ['warehouses', store], ['possessions', till]] as const) await db().collection(coll).insertOne(doc)
    const line = { productId: product._id, warehouseId: store._id, quantity: mongoose.Types.Decimal128.fromString('2.5') }
    const sale = (number: string, more: object = {}) => ({ _id: id(), orgId: o, type: 'cash_sale', direction: 'outgoing', status: 'paid', invoiceNumber: number, contactId: k.sale.contactId, issueDate: new Date('2026-12-01T10:00:00Z'), lines: [line], register: { warehouseId: store._id, sessionId: till._id }, ...more })
    const sold = sale('CS-2026-00007')
    const listed = sale('CS-2026-00009')
    await db().collection('invoices').insertMany([sold, sale('CS-2026-00008', { lines: [line, { productId: foreign._id }] }), listed, sale('DRF-INV-2026-00001', { status: 'draft' }), sale('~pending:7')])
    const page = await keptPage(await askKept(k, { ids: [...k.serverSales, String(listed._id)] }))
    expect(page.sales.map((s: any) => s.invoiceNumber)).toEqual(['INV-2026-00099', 'CS-2026-00007', 'CS-2026-00008'])
    expect(BSON.EJSON.stringify(page.sales[1], { relaxed: false })).toBe(BSON.EJSON.stringify(await db().collection('invoices').findOne({ _id: sold._id }), { relaxed: false }))
    expect([page.sales[1]._id._bsontype, page.sales[1].issueDate instanceof Date, page.sales[1].lines[0].quantity._bsontype]).toEqual(['ObjectId', true, 'Decimal128'])
    const idsOf = (named: Record<string, any[]>) => Object.fromEntries(Object.entries(named).map(([c, docs]) => [c, docs.map(d => String(d._id))]))
    const goods = { productcategories: [String(category._id)], warehouses: [String(store._id)], products: [String(product._id)], possessions: [String(till._id)] }
    expect(idsOf(page.named)).toEqual({ ...goods, contacts: [String(k.sale.contactId)] })
    // A till's sale, of the other collection: its session with its store, and its goods.
    await db().collection('postransactions').insertOne({ _id: id(), orgId: o, transactionNumber: 'T-1', sessionId: till._id, lines: [{ productId: product._id }] })
    const tills = await keptPage(await askKept(k, { coll: 'postransactions', ids: [] }))
    expect([tills.sales.map((s: any) => s.transactionNumber), idsOf(tills.named)]).toEqual([['T-1'], { ...goods, contacts: [] }])
    // Not while the copy's reconcile is not done, nor while the copy waits for one.
    await db().collection('mirror_state').updateOne({ orgId: o }, { $unset: { 'reconcile.doneAt': '' } })
    expect(await refused(await askKept(k))).toEqual([409, 'reconciling'])
    await db().collection('mirror_state').updateOne({ orgId: o }, { $set: { 'reconcile.doneAt': new Date(), reconcileRequired: true } })
    expect(await refused(await askKept(k))).toEqual([409, 'reconciling'])
    // A copy that never had a repair is not reconciling, as the check before a move back reads it: such a copy keeps
    // an issued sale on any page that deletes one, and its server must be able to ask for it.
    await db().collection('mirror_state').updateOne({ orgId: o }, { $unset: { reconcile: '', reconcileRequired: '' } })
    const never = await askKept(k)
    expect([never.status, (await keptPage(never)).sales.map((s: any) => s.invoiceNumber).includes('INV-2026-00099')]).toEqual([200, true])
  }, 120_000)

  it('B41: a page carries at most 100 sales and names the last when more follow; a sale that would carry it past its bytes starts the next page, alone however large; a range ends at the server\'s `through`', async () => {
    const k = await keptByReconcile()
    const many = Array.from({ length: 101 }, (_, i) => ({ _id: new mongoose.Types.ObjectId(), orgId: k.oid, status: 'sent', invoiceNumber: `INV-2026-1${String(i).padStart(4, '0')}` }))
    await db().collection('invoices').insertMany(many)
    const ids = [...k.serverSales, String(k.sale._id)]
    const ask = async (more: object) => {
      const page = await keptPage(await askKept(k, { ids, ...more }))
      return [page.sales.length, page.sales.at(-1)?.invoiceNumber, page.next]
    }
    expect(await ask({})).toEqual([100, 'INV-2026-10099', String(many[99]._id)])
    expect(await ask({ after: String(many[99]._id) })).toEqual([1, 'INV-2026-10100', null])
    expect(await ask({ through: String(many[49]._id) })).toEqual([50, 'INV-2026-10049', null])
    await db().collection('invoices').insertOne({ _id: new mongoose.Types.ObjectId(), orgId: k.oid, status: 'sent', invoiceNumber: 'INV-2026-20000', notes: 'x'.repeat(PAGE_BYTES) })
    expect(await ask({ after: String(many[99]._id) })).toEqual([1, 'INV-2026-10100', String(many[100]._id)])
    expect(await ask({ after: String(many[100]._id) })).toEqual([1, 'INV-2026-20000', null])
  }, 120_000)

  it('B41: an ask that is not one is refused: a collection that holds no sales (400), and by the route\'s own schema (422) a missing collection, an id that is not one, more ids than one ask carries', async () => {
    const k = await keptByReconcile()
    expect(await refused(await askKept(k, { coll: 'contacts' }))).toEqual([400, 'bad_request'])
    const asks = [{ coll: undefined }, { coll: 7 }, { ids: [...k.serverSales, 'a'.repeat(25)] }, { ids: ['z'.repeat(24)] }, { ids: String(k.sale._id) }, { ids: undefined }, { after: 7 }, { through: 'x' }, { ids: fakeIds(SALE_IDS_MAX + 1) }]
    for (const body of asks) expect([JSON.stringify(body).slice(0, 60), (await askKept(k, body)).status]).toEqual([JSON.stringify(body).slice(0, 60), 422])
    expect((await askKept(k, { ids: fakeIds(SALE_IDS_MAX) })).status).toBe(200)
  }, 120_000)
})

describe("the master's side (FR-20.80)", () => {
  /** This database as the master's, home of an org; a stand-in for lgrai.app's node routes. */
  async function onTheMaster(opts: { answers?: any[] } = {}) {
    // Made as global would have: on a master, an org not homed there takes no writes.
    ;(config.node as any).role = 'global'
    forgetAllHomes()
    const org = await createTestOrg({ slug: `move-back-master-${++n}` } as any)
    const orgId = org._id as any
    const admin = await createTestUser(orgId, { role: 'admin' } as any)
    const nodeId = makeNodeStub().nodeId
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = nodeId
    await OrgHome.collection.insertOne({ orgId, home: nodeId, epoch: 1, state: 'active', since: new Date() } as any)
    await db().collection('repl_orgs').insertOne({ orgId, enabled: true, seq: 17 })
    await db().collection('repl_engine').insertOne({ _id: 'engine', journalEpoch: 1 })
    forgetAllHomes()
    const tokenFile = join(root, 'node-token.json')
    writeFileSync(tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
    ;(config.outbox as any).tokenFile = tokenFile
    const moveId = String(new mongoose.Types.ObjectId())
    const lgrai = {
      move: { id: moveId, orgId: String(orgId), kind: 'to_global', state: 'freezing', epochFrom: 1, epochTo: 2, startedBy: String(admin._id) } as any,
      answers: [...(opts.answers ?? [])] as any[],
      calls: [] as any[],
      /** Moves listed after the move back, in the order lgrai.app lists them (by their start). */
      later: [] as any[],
    }
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = new URL(String(input))
      lgrai.calls.push({ path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined })
      if (url.pathname === '/api/node/v1/moves') return Response.json({ moves: [lgrai.move, ...lgrai.later] })
      if (url.pathname.endsWith('/drained')) return Response.json(lgrai.answers.shift() ?? { wait: 'pages', watermark: 0, head: 17 })
      if (url.pathname.endsWith('/failed')) return Response.json({ ok: true })
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch
    const phase = async () => ((await NodeState.findById(`move:${moveId}`).lean()) as any)?.value
    return { orgId, admin, nodeId, moveId, lgrai, fetchImpl, phase }
  }
  /** K9's ids that are not ids: one that climbs out of a folder, one with a separator of another system. */
  const MALFORMED: Array<[string, string]> = [['id', `${'a'.repeat(12)}/../../../${'b'.repeat(6)}`], ['orgId', `..\\${'c'.repeat(22)}`]]
  const filesUnder = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).map(String).sort()

  it('freezes the org, reports its journal head once the last writes are captured, its digests when asked, and leaves on done', async () => {
    const till = String(new mongoose.Types.ObjectId())
    const m = await onTheMaster({ answers: [{ need: 'digests' }, { wait: 'placing' }, { ok: true, epoch: 2, repoints: [{ desktopId: till, instruction: 'signed.by.global' }, { desktopId: 'nope', instruction: 'x' }] }] })
    const t0 = Date.now()
    expect(await moveWorkerTick(new Date(t0), m.fetchImpl)).toBe(1)
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 1, state: 'freezing' })
    expect(await AuditLog.findOne({ orgId: m.orgId, entityType: 'org_move', entityName: 'to lgrai.app' }).lean()).toBeTruthy()
    // The org's writes are refused here from now.
    expect((await captureRejection(createTestContact(m.orgId, { companyName: 'Written while frozen' })))?.code).toBe('org_home_elsewhere')

    // Not before every write is captured.
    expect(await moveWorkerTick(new Date(t0 + 1_000), m.fetchImpl)).toBe(0)
    expect(m.lgrai.calls.filter(c => c.path.endsWith('/drained'))).toHaveLength(0)
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 1), m.fetchImpl)).toBe(1)
    const reports = m.lgrai.calls.filter(c => c.path.endsWith('/drained'))
    expect(reports.map(r => Object.keys(r.body).sort())).toEqual([['head', 'journalEpoch'], ['digests', 'head', 'journalEpoch']])
    expect(reports[0].body).toEqual({ head: 17, journalEpoch: 1 })
    expect(reports[1].body.digests).toEqual(await homeDigests(db(), m.orgId))
    expect(await m.phase()).toMatchObject({ phase: 'draining', waiting: 'placing' })

    // Done on lgrai.app, with the desktops' re-points: the org lives there, this server keeps a read-only copy.
    m.lgrai.move.state = 'done'
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 20_000), m.fetchImpl)).toBe(1)
    forgetAllHomes()
    expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
    expect(await m.phase()).toMatchObject({ phase: 'left' })
    // B31: this server's own record of the move back keeps what it left with, which lgrai.app verified: a later
    // move here that takes the copy over proves its records agree.
    expect((await m.phase()).digests).toEqual(reports[1].body.digests)
    // Each desktop is handed its own; one global signed nothing for is told the org moved.
    expect(await movedFor(till, String(m.orgId))).toEqual({ kind: 'repoint', instruction: 'signed.by.global', node: 'global', name: 'lgrai.app' })
    expect(await movedFor(String(new mongoose.Types.ObjectId()), String(m.orgId))).toEqual({ kind: 'moved', node: 'global', name: 'lgrai.app' })
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 40_000), m.fetchImpl)).toBe(0)
  }, 60_000)

  it('R10: asked for the ids of its issued sales, sends them in the same round, ids only, of the collections asked; a need it does not know changes nothing', async () => {
    const m = await onTheMaster({ answers: [{ need: 'digests' }, { wait: 'digests', mismatch: ['invoices'], need: 'sales', of: ['invoices', 'contacts'] }, { wait: 'digests', mismatch: ['invoices'] }] })
    const contact = await createTestContact(m.orgId, { companyName: 'Client' } as any)
    const issued = await createTestInvoice(m.orgId, contact._id as any, { status: 'sent', invoiceNumber: 'INV-2026-00007' } as any)
    await createTestInvoice(m.orgId, contact._id as any, { status: 'draft', invoiceNumber: 'DRF-2026-00001' } as any)
    const till = await db().collection('postransactions').insertOne({ orgId: m.orgId, transactionNumber: 'POS-2026-000001' })
    const t0 = Date.now()
    expect(await moveWorkerTick(new Date(t0), m.fetchImpl)).toBe(1)
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 1), m.fetchImpl)).toBe(1)
    const reports = m.lgrai.calls.filter(c => c.path.endsWith('/drained')).map(c => c.body)
    expect(reports.map(r => Object.keys(r).sort())).toEqual([['head', 'journalEpoch'], ['digests', 'head', 'journalEpoch'], ['digests', 'head', 'journalEpoch', 'sales']])
    // Of the collections asked, only those that hold sales; of their documents, only the issued sales' ids.
    expect(reports[2].sales).toEqual({ ids: { invoices: [String(issued._id)] } })
    expect(reports[2].digests).toEqual(reports[1].digests)
    expect(await m.phase()).toMatchObject({ phase: 'draining', waiting: 'digests' })
    // A need this server does not know: nothing more is sent, and it waits on what lgrai.app said.
    m.lgrai.answers.push({ wait: 'digests', mismatch: ['invoices'], need: 'something_later' })
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 20_000), m.fetchImpl)).toBe(1)
    expect(m.lgrai.calls.filter(c => c.path.endsWith('/drained'))).toHaveLength(4)
    expect(await m.phase()).toMatchObject({ phase: 'draining', waiting: 'digests' })
    // More issued sales than it sends ids for: it says so, and sends none.
    const { issuedSaleIds } = await import('services/biz/move/sale-ids')
    expect(await issuedSaleIds(db(), m.orgId, ['invoices', 'postransactions'], 1)).toEqual({ over: 1 })
    expect(await issuedSaleIds(db(), m.orgId, ['invoices', 'postransactions'], 2)).toEqual({ ids: { invoices: [String(issued._id)], postransactions: [String(till.insertedId)] } })
  }, 60_000)

  it('R12: its status says what the move back waits on, since when and the latest detail, as lgrai.app last said them; kept while lgrai.app asks for the digests again', async () => {
    const since = new Date(Date.now() - 3_600_000).toISOString()
    const detail = 'invoices; issued sales lgrai.app holds and the server does not: INV-2026-00099'
    const m = await onTheMaster({ answers: [{ need: 'digests' }, { wait: 'digests', mismatch: ['invoices'], since, detail }, { need: 'digests' }, { wait: 'pages', watermark: 3, head: 17 }] })
    const today = { home: 'here', state: 'freezing', epoch: 1, moving: true }
    const t0 = Date.now()
    expect(await moveWorkerTick(new Date(t0), m.fetchImpl)).toBe(1)
    expect(await homeStatus(String(m.orgId))).toEqual(today)
    // After its next report: as lgrai.app's answer said them, the sales named as lgrai.app's detail names them.
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 1), m.fetchImpl)).toBe(1)
    expect(await homeStatus(String(m.orgId))).toEqual({ ...today, waiting: { on: 'digests', since, detail } })
    // Its digests were sent 20 seconds ago: lgrai.app's ask for them again changes nothing of the wait.
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 20_000), m.fetchImpl)).toBe(1)
    expect(await m.phase()).toMatchObject({ phase: 'draining', waiting: 'digests' })
    expect((await homeStatus(String(m.orgId))).waiting).toEqual({ on: 'digests', since, detail })
    // A wait on something else, said without them: what it showed before.
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 40_000), m.fetchImpl)).toBe(1)
    expect(await homeStatus(String(m.orgId))).toEqual(today)
  }, 60_000)

  it('R12: answers without since and detail (lgrai.app of an earlier release): its status is what it was', async () => {
    const m = await onTheMaster({ answers: [{ need: 'digests' }, { wait: 'digests', mismatch: ['invoices'] }] })
    const t0 = Date.now()
    expect(await moveWorkerTick(new Date(t0), m.fetchImpl)).toBe(1)
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 1), m.fetchImpl)).toBe(1)
    expect(await m.phase()).toMatchObject({ phase: 'draining', waiting: 'digests' })
    expect(await homeStatus(String(m.orgId))).toEqual({ home: 'here', state: 'freezing', epoch: 1, moving: true })
  }, 60_000)

  it('L11: its status says only the wait of the move back that froze the org now, never one an earlier move back left here', async () => {
    const since = new Date(Date.now() - 60_000).toISOString()
    const m = await onTheMaster({ answers: [{ need: 'digests' }, { wait: 'digests', mismatch: ['invoices'], since, detail: 'invoices' }] })
    const t0 = Date.now()
    expect(await moveWorkerTick(new Date(t0), m.fetchImpl)).toBe(1)
    // An earlier move back of this org, whose end this server never saw, left its draining phase with the wait it was told.
    const before = new Date(t0 - 86_400_000)
    await NodeState.collection.insertOne({ _id: `move:${new mongoose.Types.ObjectId()}`, value: { phase: 'draining', at: new Date(t0 - 3_600_000), frozenAt: before, orgId: String(m.orgId), waiting: 'files', waitingSince: before.toISOString(), waitingDetail: '2 of 9' } } as any)
    const today = { home: 'here', state: 'freezing', epoch: 1, moving: true }
    expect(await homeStatus(String(m.orgId))).toEqual(today)
    // The wait of the move back that froze it, once lgrai.app says it.
    expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 1), m.fetchImpl)).toBe(1)
    expect(await homeStatus(String(m.orgId))).toEqual({ ...today, waiting: { on: 'digests', since, detail: 'invoices' } })
  }, 60_000)

  it('B31: a stop at either write of leaving, then the next round: left, with the record and the digests lgrai.app verified; a take-over here then passes this server\'s own checks', async () => {
    // The process stops AT the write: what came before it is written, nothing after it is.
    const stops: Array<[string, any, (u: any) => boolean]> = [
      ['the record of leaving', NodeState, u => u?.$set?.value?.phase === 'left'],
      ['the home row', OrgHome, u => u?.$set?.home === 'global'],
    ]
    for (const [where, model, isIt] of stops) {
      await clearCollections()
      const m = await onTheMaster({ answers: [{ need: 'digests' }, { ok: true, epoch: 2, repoints: [] }] })
      await createTestContact(m.orgId, { companyName: 'Kept in the copy' })
      const t0 = Date.now()
      expect(await moveWorkerTick(new Date(t0), m.fetchImpl)).toBe(1)
      const updateOne = model.updateOne.bind(model)
      const stop = spyOn(model, 'updateOne').mockImplementation(((f: any, u: any, o: any) =>
        isIt(u) ? Promise.reject(new Error(`stopped at ${where}`)) : updateOne(f, u, o)) as any)
      try {
        expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 1), m.fetchImpl)).toBe(0)
      } finally {
        stop.mockRestore()
      }
      const verified = m.lgrai.calls.filter(c => c.path.endsWith('/drained')).at(-1)!.body.digests
      expect(verified).toBeTruthy()

      m.lgrai.move.state = 'done'
      expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 20_000), m.fetchImpl), where).toBe(1)
      forgetAllHomes()
      expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: 'global', epoch: 2, state: 'active' })
      expect(await m.phase()).toMatchObject({ phase: 'left', digests: verified })
      expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 30_000), m.fetchImpl)).toBe(0)

      // A move here again, carrying what lgrai.app verified at this move back: this server's records agree, the copy is
      // unchanged, and the take-over goes on to the download, which this stand-in for lgrai.app does not serve.
      const again = String(new mongoose.Types.ObjectId())
      m.lgrai.later.push({
        id: again, orgId: String(m.orgId), kind: 'to_master', state: 'copying', epochFrom: 2, epochTo: 3, startedBy: String(m.admin._id),
        bundle: { sha256: 'a'.repeat(64), bytes: 1 }, files: { sha256: 'b'.repeat(64), bytes: 1 },
        takeOver: { moveBackId: m.moveId, epoch: 2, digests: verified, lineVersion: HOME_LINE_VERSION },
      })
      expect(await moveWorkerTick(new Date(t0 + DRAIN_AFTER_MS + 40_000), m.fetchImpl)).toBe(1)
      expect(((await NodeState.findById(`move:${again}`).lean()) as any)?.value, where).toMatchObject({ phase: 'refused', code: 'download' })
    }
  }, 120_000)

  // K9 (B31): a move back's addresses on lgrai.app are built from its ids, and so is its record here.
  it('a move back whose id or org id is not an id is refused before anything: nothing asked, written or frozen', async () => {
    const m = await onTheMaster()
    const good = { id: m.lgrai.move.id, orgId: m.lgrai.move.orgId }
    for (const [field, value] of MALFORMED) {
      Object.assign(m.lgrai.move, good, { [field]: value })
      m.lgrai.calls.length = 0
      const acted = await moveWorkerTick(new Date(), m.fetchImpl)
      forgetAllHomes()
      expect({ field, acted, calls: m.lgrai.calls.map(c => c.path) }).toEqual({ field, acted: 0, calls: ['/api/node/v1/moves'] })
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 1, state: 'active' })
      expect(await NodeState.findById(`move:${m.lgrai.move.id}`).lean()).toBeNull()
      expect(await AuditLog.exists({ orgId: m.orgId, entityType: 'org_move' })).toBeNull()
    }
    // The same move back with its ids passes: nothing of the refusal stands in its way.
    Object.assign(m.lgrai.move, good)
    expect(await moveWorkerTick(new Date(), m.fetchImpl)).toBe(1)
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 1, state: 'freezing' })
  }, 60_000)

  // K9 (B31): a fenced export's file here and its address on lgrai.app are built from both ids, and the fence before it
  // writes the move's record by its id.
  it('a promotion whose id or org id is not an id fences nothing and builds no export: no file, no record, nothing asked', async () => {
    const m = await onTheMaster()
    Object.assign(m.lgrai.move, { kind: 'promote', state: 'done', epochTo: 2, fenceCutoff: 0 })
    const good = { id: m.lgrai.move.id, orgId: m.lgrai.move.orgId }
    const before = filesUnder(root)
    for (const [field, value] of MALFORMED) {
      Object.assign(m.lgrai.move, good, { [field]: value })
      m.lgrai.calls.length = 0
      // Two rounds: the fence's, then the export's.
      const acted = [await moveWorkerTick(new Date(), m.fetchImpl), await moveWorkerTick(new Date(), m.fetchImpl)]
      forgetAllHomes()
      expect({ field, acted, calls: [...new Set(m.lgrai.calls.map(c => c.path))] }).toEqual({ field, acted: [0, 0], calls: ['/api/node/v1/moves'] })
      expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: m.nodeId, epoch: 1, state: 'active' })
      expect(await NodeState.findById(`move:${m.lgrai.move.id}`).lean()).toBeNull()
      expect(await NodeState.findById(`fenced-export:${m.lgrai.move.id}`).lean()).toBeNull()
      expect(filesUnder(root)).toEqual(before)
    }
    // The same promotion with its ids fences the org here, and its export is built.
    Object.assign(m.lgrai.move, good)
    expect([await moveWorkerTick(new Date(), m.fetchImpl), await moveWorkerTick(new Date(), m.fetchImpl)]).toEqual([1, 1])
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'fenced' })
    expect(await m.phase()).toMatchObject({ phase: 'exported' })
  }, 60_000)

  it('a move whose id is not an id, listed after a promotion that fences its org at its epoch, builds no export: no file, no record, nothing asked', async () => {
    const m = await onTheMaster()
    Object.assign(m.lgrai.move, { kind: 'promote', state: 'done', epochTo: 2, fenceCutoff: 0 })
    // The same org at the same epoch, named by an id that climbs out of the fenced folder (K9).
    const bad = { ...m.lgrai.move, id: MALFORMED[0][1] }
    m.lgrai.later.push(bad)
    const target = fencedExportPath(String(m.orgId), bad.id)
    const before = filesUnder(root)
    // One round: the promotion fences the org's row at epoch 2, so for the move after it the export's own check of
    // the ids is the only one left.
    const acted = await moveWorkerTick(new Date(), m.fetchImpl)
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: m.orgId }).lean()).toMatchObject({ home: 'global', epoch: 2, state: 'fenced' })
    expect({
      acted,
      calls: [...new Set(m.lgrai.calls.map(c => c.path))],
      climbsOut: !target.startsWith(join(root, String(m.orgId), 'docs', 'fenced')),
      written: existsSync(target),
      files: filesUnder(root),
      record: await NodeState.findById(`fenced-export:${bad.id}`).lean(),
    }).toEqual({ acted: 1, calls: ['/api/node/v1/moves'], climbsOut: true, written: false, files: before, record: null })
  }, 60_000)

  it('refuses while a till session is open, and unfreezes when the move is aborted', async () => {
    const busy = await onTheMaster()
    await POSSession.collection.insertOne({ orgId: busy.orgId, status: 'open', openedAt: new Date() } as any)
    expect(await moveWorkerTick(new Date(), busy.fetchImpl)).toBe(1)
    expect(busy.lgrai.calls.find(c => c.path.endsWith('/failed'))?.body).toEqual({ reason: 'a till session is open: close it first' })
    forgetAllHomes()
    expect(await OrgHome.findOne({ orgId: busy.orgId }).lean()).toMatchObject({ state: 'active' })
    expect(await busy.phase()).toMatchObject({ phase: 'refused' })
    expect(await moveWorkerTick(new Date(), busy.fetchImpl)).toBe(0)
    await clearCollections()

    const m = await onTheMaster()
    expect(await moveWorkerTick(new Date(), m.fetchImpl)).toBe(1)
    m.lgrai.move.state = 'aborted'
    expect(await moveWorkerTick(new Date(), m.fetchImpl)).toBe(1)
    forgetAllHomes()
    expect(await homeOf(m.orgId, { fresh: true })).toMatchObject({ home: m.nodeId, epoch: 1, state: 'active' })
    expect(await m.phase()).toMatchObject({ phase: 'unfrozen' })
    // A fiscal print in flight refuses too.
    await clearCollections()
    const printing = await onTheMaster()
    expect(await moveWorkerTick(new Date(), printing.fetchImpl, () => 1)).toBe(1)
    expect(printing.lgrai.calls.find(c => c.path.endsWith('/failed'))?.body).toEqual({ reason: 'a fiscal device is printing' })
  }, 60_000)
})
