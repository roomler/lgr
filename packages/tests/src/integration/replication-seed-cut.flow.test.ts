import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { mongo } from 'mongoose'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NodePresence, OrgHome, ReplEngine, ReplJournal, ReplOrg, ServerNode } from 'db/models'
import { forgetAllHomes, homeNewOrg } from 'db/home/home'
import { captureTick, stopCapture } from 'services/biz/replication/engine'
import { ENGINE_ID, enableOrgs, historyLost, seedOrg } from 'services/biz/replication/capture'
import { buildPage, decodePage, type PageRow } from 'services/biz/replication/pages'
import { applyPage } from 'services/biz/replication/apply'
import { replicationStatus } from 'services/biz/replication/control'
import { reportOrgState } from 'services/biz/home/series-lock.service'
import { alarmsOfNode } from 'services/biz/node/node-alarms'
import { recordOrgState } from 'services/biz/node/node.service'
import { serverStatus } from 'services/biz/node/server-status'
import { newSchedulerHealth, runTick, stopSchedulers, useLeaseTaker } from 'services/scheduler/registry'

/**
 * #1681 (FR-20.61): an organisation whose first journaling is cut is journaled by the next tick, and so is one whose
 * journaling again after lost history is cut. A cut is an error thrown in the middle, which leaves the database as a
 * stop at that point does.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

type ObjectId = mongo.ObjectId
const NODE = 'master-seedcuttest00000'
/** Over two pages of a seeding (500 each). */
const MANY = 1_100
const saved = { role: config.node.role, id: (config.node as any).id, capture: config.replication.capture }
const db = () => mongoose.connection.db as any
const client = () => mongoose.connection.getClient() as any

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  mend()
  stopSchedulers()
  await stopCapture()
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.replication as any).capture = saved.capture
  forgetAllHomes()
  await clearCollections()
}, 60_000)

function asCapturingMaster() {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  ;(config.replication as any).capture = true
}

async function until<T>(what: string, check: () => Promise<T | false | null | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await Bun.sleep(100)
  }
}

let slug = 0
/** An org homed here, with `n` contacts. */
async function homedOrg(n = 0): Promise<ObjectId> {
  const org = await createTestOrg({ slug: `seed-cut-${++slug}` } as any)
  await homeNewOrg(String(org._id))
  if (n) await db().collection('contacts').insertMany(Array.from({ length: n }, (_, i) => contact(org._id, `C${i}`)))
  return org._id as unknown as ObjectId
}
const contact = (orgId: unknown, companyName: string) => ({ orgId, companyName, type: 'customer', isActive: true })

const repl = (orgId: unknown): Promise<any> => ReplOrg.findOne({ orgId }).lean().exec()
const rowsOf = (orgId: unknown, coll = 'contacts'): Promise<any[]> => ReplJournal.find({ orgId, coll }).sort({ seq: 1 }).lean().exec()
const contacts = (orgId: unknown): Promise<any[]> => db().collection('contacts').find({ orgId }).sort({ _id: 1 }).toArray()

/** `fail` is asked at each call of a collection's write; an error it gives is thrown instead of the write. */
let real: any
function cutAt(fail: (coll: string, method: string, args: any[]) => boolean) {
  const d = db()
  real ??= d.collection
  const original = real
  d.collection = function (name: string, ...rest: any[]) {
    const c = original.call(d, name, ...rest)
    for (const method of ['bulkWrite', 'updateOne', 'findOneAndUpdate']) {
      const run = c[method].bind(c)
      c[method] = async (...args: any[]) => {
        if (fail(name, method, args)) throw new Error('cut here')
        return run(...args)
      }
    }
    return c
  }
}
function mend() {
  if (real) delete db().collection
  real = undefined
}
/** A bulk write of the journal that holds rows of the contacts: a seeding's page of them. */
const contactPage = (coll: string, method: string, args: any[]) => coll === 'repl_journal' && method === 'bulkWrite' && args[0].some((o: any) => o.updateOne.filter.coll === 'contacts')
const mark = (coll: string, method: string, args: any[]) => coll === 'repl_orgs' && method === 'updateOne' && !!args[1]?.$set?.seededAt

/** Everything the pages of the org hold from the beginning, in order, as lgrai.app would be sent them. */
async function allPages(orgId: ObjectId): Promise<PageRow[]> {
  const out: PageRow[] = []
  let at = { after: 0, afterHash: '' }
  for (;;) {
    const b = await buildPage(client(), db(), orgId, { ...at, nodeId: NODE })
    if ('empty' in b) return out
    if ('refused' in b) throw new Error(`${b.refused}: ${b.detail}`)
    out.push(...decodePage(b.bytes).rows)
    at = { after: b.page.toSeq, afterHash: b.page.chainHash }
  }
}

/** Every document has one row, no seq is given twice, and the head is the last row's: nothing reads as unsent. */
async function whole(orgId: ObjectId) {
  const r = await repl(orgId)
  expect(r.seededAt).toBeInstanceOf(Date)
  const all: any[] = await ReplJournal.find({ orgId }).sort({ seq: 1 }).lean().exec()
  expect(new Set(all.map(x => x.seq)).size).toBe(all.length)
  expect(all.at(-1).seq).toBe(r.seq)
  const journaled = new Map(all.filter(x => x.coll === 'contacts').map(x => [String(x.docId), x]))
  for (const c of await contacts(orgId)) expect(journaled.get(String(c._id))?.op).toBe('upsert')
  return { r, all }
}

describe('an organisation whose first journaling is cut (#1681)', () => {
  it('after its row: whoever wrote the row, the next tick journals it, and no later tick again', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(3)
    // As a version before this one left it: the row, and nothing more.
    await db().collection('repl_orgs').insertOne({ orgId, enabled: true, seq: 0 })
    expect(await captureTick()).toEqual({ tailing: true, enabled: 1 })
    const { r, all } = await whole(orgId)
    expect(all.filter(x => x.coll === 'contacts').length).toBe(3)
    expect(await captureTick()).toEqual({ tailing: true, enabled: 0 })
    expect(await repl(orgId)).toEqual(r)
    expect((await rowsOf(orgId)).map(x => x.seq)).toEqual(all.filter(x => x.coll === 'contacts').map(x => x.seq))
  })

  it('in the middle of its pages, with a document changed, one deleted and one made before the next tick', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(MANY)
    const [changed, deleted] = await contacts(orgId)
    const last = (await contacts(orgId)).at(-1)
    let pages = 0
    cutAt((...a) => contactPage(...a) && ++pages === 2)
    expect((await captureRejection(captureTick())).message).toContain('not journaled')
    mend()
    const cut = await rowsOf(orgId)
    expect(cut.length).toBe(500)
    expect((await repl(orgId)).seededAt).toBeUndefined()
    // Nothing is given out of a journal that is not whole.
    expect(await buildPage(client(), db(), orgId, { after: 0, afterHash: '', nodeId: NODE })).toMatchObject({ refused: 'not_ready' })
    await db().collection('contacts').updateOne({ _id: changed._id }, { $set: { companyName: 'Changed' } })
    await db().collection('contacts').deleteOne({ _id: deleted._id })
    // One the cut seeding had not reached.
    await db().collection('contacts').deleteOne({ _id: last._id })
    const made = (await db().collection('contacts').insertOne(contact(orgId, 'Made'))).insertedId
    await captureTick()
    // The deletes come from the stream, before the seeding or after it.
    await until('the deletes', async () => (await rowsOf(orgId)).filter(x => x.op === 'delete').length === 2)
    await until('the change', async () => (await rowsOf(orgId)).find(x => String(x.docId) === String(changed._id))?.changedFields.includes('companyName'))
    await whole(orgId)
    // A row the first attempt wrote is kept.
    const kept = cut[10]
    expect((await rowsOf(orgId)).find(x => String(x.docId) === String(kept.docId))?.seq).toBe(kept.seq)
    // ⚠ With the stream at rest: a document whose change is journaled between two pages goes twice, first at its old number and
    // then at its new one, which is right. At rest a second one is a fault.
    await stopCapture()
    // What lgrai.app is sent: each document once, as it is now, and the deleted ones as gone.
    const sent = (await allPages(orgId)).filter(x => x.coll === 'contacts')
    const ids = sent.map(x => String(x.id))
    expect(sent.filter((x, i) => ids.indexOf(String(x.id)) !== i).map(x => `${x.op} ${x.id}`)).toEqual([])
    const BSON = mongoose.mongo.BSON
    const doc = (id: unknown) => BSON.deserialize((sent.find(x => String(x.id) === String(id))!.doc as any).buffer)
    expect(sent.filter(x => x.op === 'u').length).toBe(MANY - 1)
    expect(sent.filter(x => x.op === 'd').map(x => String(x.id)).sort()).toEqual([deleted._id, last._id].map(String).sort())
    expect(doc(changed._id).companyName).toBe('Changed')
    expect(doc(made).companyName).toBe('Made')
  })

  it('numbers a version before this one drew and never wrote: the pages go over the gap, and lgrai.app\'s copy gets to the end', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(MANY)
    // That version drew a page's numbers first, then wrote its rows: cut between the two.
    const first = (await contacts(orgId)).slice(0, 500)
    const now = new Date()
    await db().collection('repl_orgs').insertOne({ orgId, enabled: true, seq: 1_000 })
    await db().collection('repl_journal').insertMany(first.map((c, i) => ({ orgId, coll: 'contacts', docId: c._id, seq: i + 1, op: 'upsert', changedFields: [], clusterTime: now, journalEpoch: 1, updatedAt: now })))
    await captureTick()
    const { r, all } = await whole(orgId)
    expect(all.filter(x => x.seq > 500 && x.seq <= 1_000)).toEqual([])
    const mirror = client().db(`${db().databaseName}-seedcut`)
    try {
      await mirror.collection('nodes').insertOne({ _id: NODE, status: 'active', linkLevel: 'full', orgIds: [orgId] })
      await mirror.collection('orgs').insertOne(await db().collection('orgs').findOne({ _id: orgId }))
      const ctx = { nodeId: NODE, home: async () => ({ home: NODE, epoch: 1, state: 'active' as const }) }
      for (;;) {
        const st: any = await mirror.collection('mirror_state').findOne({ orgId })
        const b = await buildPage(client(), db(), orgId, { after: st?.watermark ?? 0, afterHash: st?.chainHash ?? '', nodeId: NODE })
        if ('empty' in b) break
        if ('refused' in b) throw new Error(b.detail)
        expect(await applyPage(client(), mirror, b.bytes, ctx)).toMatchObject({ ok: true })
      }
      expect(await mirror.collection('contacts').countDocuments({ orgId })).toBe(MANY)
      expect((await mirror.collection('mirror_state').findOne({ orgId })).watermark).toBe(r.seq)
    } finally {
      await mirror.dropDatabase()
    }
  })

  it('after its last page: the next tick only says that it is whole', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(3)
    cutAt(mark)
    await captureRejection(captureTick())
    mend()
    const before = await rowsOf(orgId)
    expect(before.length).toBe(3)
    expect((await repl(orgId)).seededAt).toBeUndefined()
    expect(await captureTick()).toEqual({ tailing: true, enabled: 1 })
    const { r } = await whole(orgId)
    expect(r).toMatchObject({ seededEpoch: 1, reconciledEpoch: 1 })
    expect((await rowsOf(orgId)).map(x => [x.seq, x.updatedAt])).toEqual(before.map(x => [x.seq, x.updatedAt]))
  })

  it('one failing organisation keeps no other from its journal, and the job says it fails until it is journaled', async () => {
    asCapturingMaster()
    const [bad, good] = [await homedOrg(2), await homedOrg(2)]
    cutAt((coll, method, args) => contactPage(coll, method, args) && args[0].some((o: any) => String(o.updateOne.filter.orgId) === String(bad)))
    useLeaseTaker(async () => true)
    const def = { name: 'replication-capture', where: 'one' as const, intervalMs: 5_000, tick: () => captureTick() }
    const h = newSchedulerHealth(def)
    await runTick(def, h)
    expect(h.failures).toBe(1)
    expect(h.lastError).toContain(String(bad))
    expect(h.lastOkAt).toBeUndefined()
    await whole(good)
    const status: any = await replicationStatus()
    const of = (id: ObjectId) => status.orgs.find((o: any) => o.orgId === String(id))
    expect(of(good)).toMatchObject({ ready: true, unseededSince: null })
    expect(of(bad)).toMatchObject({ ready: false, unseededSince: expect.any(Date) })
    mend()
    await runTick(def, h)
    expect(h.failures).toBe(1)
    expect(h.lastError).toBeUndefined()
    await whole(bad)
  })

  it('two processes that seed it at once write each document once, and no number is without its row', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(MANY)
    await db().collection('repl_orgs').insertOne({ orgId, enabled: true, seq: 0 })
    await Promise.all([enableOrgs(db(), [orgId]), enableOrgs(db(), [orgId])])
    const { r, all } = await whole(orgId)
    expect(r.seq).toBe(all.length)
  })
})

describe('an organisation that stays unseeded is said (#1681)', () => {
  it('on the server\'s status page since when, and on lgrai.app\'s Servers page of that organisation only; neither once it is journaled', async () => {
    asCapturingMaster()
    const [bad, good] = [await homedOrg(2), await homedOrg(2)]
    const since = new Date(Math.floor(Date.now() / 1000) * 1000 - 3 * 3600_000)
    // Its row three hours old, as its id says, and its home here for longer.
    await db().collection('repl_orgs').insertOne({ _id: mongoose.Types.ObjectId.createFromTime(since.getTime() / 1000), orgId: bad, enabled: true, seq: 0 })
    await OrgHome.collection.updateMany({}, { $set: { since: new Date(since.getTime() - 86_400_000) } })
    cutAt((coll, method, args) => contactPage(coll, method, args) && args[0].some((o: any) => String(o.updateOne.filter.orgId) === String(bad)))
    await captureRejection(captureTick())
    mend()
    const said = async () => {
      let sent: any
      await reportOrgState((async (_: any, init?: any) => { sent = JSON.parse(String(init?.body)); return Response.json({ ok: true }) }) as unknown as typeof fetch)
      await recordOrgState(await ServerNode.findById(NODE).lean() as any, sent)
      const of = async (id: ObjectId) => (await alarmsOfNode(NODE, String(id))).filter(a => a.kind === 'mirror_unseeded')
      return { bad: await of(bad), good: await of(good) }
    }
    const root = mkdtempSync(join(tmpdir(), 'lgr-seed-cut-'))
    const tokenFile = config.outbox.tokenFile
    ;(config.outbox as any).tokenFile = join(root, 'node-token.json')
    try {
      writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
      await ServerNode.collection.insertOne({ _id: NODE, name: 'Shop', orgIds: [bad, good], linkLevel: 'full', status: 'active', keyEpoch: 1 } as any)
      await NodePresence.collection.insertOne({ nodeId: NODE, channel: 'bulk', heartbeatAt: new Date() } as any)
      expect(((await serverStatus(String(bad))) as any).org.unseededSince).toEqual(since)
      expect(((await serverStatus(String(good))) as any).org.unseededSince).toBeNull()
      const first = await said()
      expect(first.good).toEqual([])
      expect(first.bad).toEqual([{ kind: 'mirror_unseeded', value: expect.any(Number), orgId: String(bad) }])
      expect(Math.abs(first.bad[0].value! - 3 * 3600)).toBeLessThan(120)
      await captureTick()
      expect(((await serverStatus(String(bad))) as any).org.unseededSince).toBeNull()
      expect(await said()).toEqual({ bad: [], good: [] })
    } finally {
      ;(config.outbox as any).tokenFile = tokenFile
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('a journaling again after lost history that is cut (#1681)', () => {
  const lose = async () => {
    await ReplEngine.updateOne({ _id: ENGINE_ID }, { $set: { holder: 'test' }, $setOnInsert: { journalEpoch: 1 } }, { upsert: true })
    return historyLost(db(), 'test', 'the test lost it')
  }

  it('is begun again by the next tick, and goes on after the documents it had reached', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(MANY)
    await captureTick()
    await stopCapture()
    const before = await repl(orgId)
    await ReplEngine.updateOne({ _id: ENGINE_ID }, { $set: { resumeToken: { _data: 'deadbeef' } } })
    let pages = 0
    cutAt((...a) => contactPage(...a) && ++pages === 2)
    await until('the cut', async () => { await captureTick().catch(() => {}); return pages >= 2 })
    mend()
    const cut = (await rowsOf(orgId)).filter(x => x.journalEpoch === 2)
    expect(cut.length).toBe(500)
    expect(await buildPage(client(), db(), orgId, { after: 0, afterHash: '', nodeId: NODE })).toMatchObject({ refused: 'not_ready' })
    // The server stops there, and starts again.
    await stopCapture()
    await captureTick()
    const { r, all } = await whole(orgId)
    expect(r.seededEpoch).toBe(2)
    // The copy is made equal again only by the reconcile: it was sent pages of the first epoch.
    expect(r.reconciledEpoch).toBe(1)
    expect(all.every(x => x.journalEpoch === 2 && x.seq > before.seq)).toBe(true)
    expect(all.filter(x => x.coll === 'contacts').length).toBe(MANY)
    // Those the cut one had journaled keep their rows.
    expect((await rowsOf(orgId)).slice(0, 500).map(x => x.seq)).toEqual(cut.map(x => x.seq))
  })

  it('history lost in the middle of a first journaling: whole at the new epoch, and the copy waits for its reconcile', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(MANY)
    let pages = 0
    cutAt((...a) => contactPage(...a) && ++pages === 2)
    await captureRejection(captureTick())
    mend()
    await stopCapture()
    expect(await lose()).toBe(2)
    await ReplEngine.updateOne({ _id: ENGINE_ID }, { $unset: { holder: '' } })
    await captureTick()
    const { r } = await whole(orgId)
    expect(r.seededEpoch).toBe(2)
    // A document deleted while no change was recorded, which the cut attempt had not reached, is in no row.
    expect(r.reconciledEpoch).toBe(1)
  })

  it('one seeded at an epoch that is over never says it is whole at the new one, nor writes over its rows', async () => {
    asCapturingMaster()
    const orgId = await homedOrg(3)
    await enableOrgs(db(), [orgId])
    expect(await lose()).toBe(2)
    await seedOrg(db(), orgId, 2)
    const rows = await rowsOf(orgId)
    // Another process, still in the seeding of epoch 1 when this one has finished that of epoch 2.
    await seedOrg(db(), orgId, 1)
    expect((await repl(orgId)).seededEpoch).toBe(2)
    expect((await rowsOf(orgId)).map(x => [x.seq, x.journalEpoch])).toEqual(rows.map(x => [x.seq, 2]))
  })

  it('an organisation that is freezing for its move back is journaled again too; one whose home is elsewhere is not', async () => {
    asCapturingMaster()
    const [leaving, gone] = [await homedOrg(2), await homedOrg(2)]
    await captureTick()
    await stopCapture()
    await lose()
    await ReplEngine.updateOne({ _id: ENGINE_ID }, { $unset: { holder: '' } })
    await OrgHome.collection.updateOne({ orgId: leaving }, { $set: { state: 'freezing' } })
    await OrgHome.collection.updateOne({ orgId: gone }, { $set: { home: 'global' } })
    forgetAllHomes()
    await captureTick()
    expect((await repl(leaving)).seededEpoch).toBe(2)
    expect((await repl(gone)).seededEpoch).toBe(1)
  })
})
