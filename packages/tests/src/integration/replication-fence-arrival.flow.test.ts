import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { mongo } from 'mongoose'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NodePresence, NodeState, OrgHome, ReplEngine, ReplJournal, ReplOrg, ServerNode } from 'db/models'
import { HOME_CACHE_MS, forgetAllHomes, homeNewOrg } from 'db/home/home'
import { establishToken, tail, takeLease } from 'services/biz/replication/capture'
import { captureTick, stopCapture } from 'services/biz/replication/engine'
import { replicationStatus } from 'services/biz/replication/control'
import { mirrorReconcileTick } from 'services/biz/replication/reconcile'
import { EXPORT_WAITS_MS } from 'services/biz/move/export-wait'
import { moveWorkerTick } from 'services/biz/move/move-worker.service'
import { fencedExportPath, readFencedExport } from 'services/biz/move/fenced-export.service'
import { homeStatus } from 'services/biz/home/home-status.service'
import { reportOrgState } from 'services/biz/home/series-lock.service'
import { alarmsOfNode } from 'services/biz/node/node-alarms'
import { recordOrgState } from 'services/biz/node/node.service'
import { serverStatus } from 'services/biz/node/server-status'
import { newSchedulerHealth, runTick, stopSchedulers, useLeaseTaker } from 'services/scheduler/registry'

/**
 * #1681, its review: what an organisation wrote is in its journal at the two ends of its time on a server, and a
 * tailer that cannot journal is said.
 * - Fenced right after lost history (FR-20.84): journaled whole before the export is built.
 * - Arrived by a move (FR-20.79): captured from before the first write is let through.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

type ObjectId = mongo.ObjectId
const NODE = 'master-fencearrival0000'
const saved = { role: config.node.role, id: (config.node as any).id, capture: config.replication.capture, tokenFile: config.outbox.tokenFile, upload: config.upload.dir }
const db = () => mongoose.connection.db as any
let root = ''

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lgr-fa-'))
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  ;(config.replication as any).capture = true
  ;(config.upload as any).dir = join(root, 'uploads')
  ;(config.outbox as any).tokenFile = join(root, 'node-token.json')
  writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
})

afterEach(async () => {
  mend()
  stopSchedulers()
  await stopCapture()
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.replication as any).capture = saved.capture
  ;(config.outbox as any).tokenFile = saved.tokenFile
  ;(config.upload as any).dir = saved.upload
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

/** `fail` is asked at each bulk write of the journal; an error is thrown instead of the write when it says so. */
let real: any
function cutJournal(fail: (ops: any[]) => boolean) {
  const d = db()
  real = d.collection
  const original = real
  d.collection = function (name: string, ...rest: any[]) {
    const c = original.call(d, name, ...rest)
    if (name === 'repl_journal') {
      const run = c.bulkWrite.bind(c)
      c.bulkWrite = async (ops: any[], ...more: any[]) => {
        if (fail(ops)) throw new Error('cut here')
        return run(ops, ...more)
      }
    }
    return c
  }
}
function mend() {
  if (real) delete db().collection
  real = undefined
}

async function until<T>(what: string, check: () => Promise<T | false | null | undefined>, ms = 40_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await Bun.sleep(100)
  }
}

let slug = 0
const contact = (orgId: unknown, companyName: string) => ({ orgId, companyName, type: 'customer', isActive: true })
async function anOrg(contacts: number): Promise<ObjectId> {
  const org = await createTestOrg({ slug: `fence-arrival-${++slug}` } as any)
  if (contacts) await db().collection('contacts').insertMany(Array.from({ length: contacts }, (_, i) => contact(org._id, `C${i}`)))
  return org._id as unknown as ObjectId
}
async function homedOrg(contacts: number): Promise<ObjectId> {
  const orgId = await anOrg(contacts)
  await homeNewOrg(String(orgId))
  return orgId
}
const repl = (orgId: unknown): Promise<any> => ReplOrg.findOne({ orgId }).lean().exec()
const engine = (): Promise<any> => ReplEngine.findOne({ _id: 'engine' }).lean().exec()
const phase = async (id: string): Promise<any> => ((await NodeState.findById(`move:${id}`).lean()) as any)?.value
const homeRow = (orgId: unknown): Promise<any> => OrgHome.findOne({ orgId }).lean().exec()

/** lgrai.app, played: it has the one move, and takes the whole export at once. */
const cloud = (m: any) => (async (input: any) => {
  const p = new URL(String(input)).pathname
  if (p.endsWith('/moves')) return Response.json({ moves: [m] })
  if (p.endsWith('/fenced-export')) return Response.json({ state: 'received' })
  return Response.json({ ok: true })
}) as unknown as typeof fetch

describe('an organisation fenced right after lost history (#1681, FR-20.84)', () => {
  const sell = async (orgId: ObjectId) =>
    (await db().collection('invoices').insertOne({ orgId, type: 'cash_sale', direction: 'outgoing', invoiceNumber: 'CS-2026-00007', status: 'paid', issueDate: new Date(), total: 5, currency: 'EUR', lines: [] })).insertedId

  /**
   * A server that journaled its org, and stopped; the shop then made a sale; the oplog no longer reaches back to where
   * the stream stood; lgrai.app promoted its copy meanwhile.
   */
  async function site() {
    const orgId = await homedOrg(3)
    await captureTick()
    const at = await until('the first journaling', async () => { const r = await repl(orgId); return r?.seededAt && r })
    await stopCapture()
    const sale = await sell(orgId)
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { resumeToken: { _data: 'deadbeef' } } })
    const m = { id: String(new mongoose.Types.ObjectId()), orgId: String(orgId), kind: 'promote', state: 'done', epochFrom: 1, epochTo: 2, fenceCutoff: at.seq, fenceJournalEpoch: 1 }
    return { orgId, sale, m, fetchImpl: cloud(m) }
  }
  async function exported(m: any): Promise<string[]> {
    const out: string[] = []
    const g = readFencedExport(fencedExportPath(m.orgId, m.id), { orgId: m.orgId, moveId: m.id })
    for (;;) {
      const r = await g.next()
      if (r.done) return out
      if (r.value.kind === 'doc') out.push(`${r.value.coll} ${String(r.value.doc._id)}`)
      if (r.value.kind === 'deleted') out.push(`gone ${String(r.value.id)}`)
    }
  }

  it('is journaled whole before it is exported: the sale made in the gap is in the export', async () => {
    const { orgId, sale, m, fetchImpl } = await site()
    // The start: both jobs' first rounds.
    await captureTick()
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1)
    expect((await homeRow(orgId)).state).toBe('fenced')
    await until('the export', async () => {
      await captureTick()
      await moveWorkerTick(new Date(), fetchImpl)
      return ['exported', 'uploaded'].includes((await phase(m.id))?.phase)
    })
    expect(await exported(m)).toContain(`invoices ${String(sale)}`)
    const e = await engine()
    expect(await repl(orgId)).toMatchObject({ seededEpoch: e.journalEpoch })
    expect(e.journalEpoch).toBe(2)
  })

  it('waits while nobody tails yet, whatever its old journaling says, and says so to whoever waits', async () => {
    const { orgId, sale, m, fetchImpl } = await site()
    // The process that died held the capture: its lease has yet to lapse, so the loss is not found.
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { holder: 'dead', heartbeatAt: new Date() } })
    expect(await captureTick()).toEqual({ tailing: false, enabled: 0 })
    await moveWorkerTick(new Date(), fetchImpl)
    await moveWorkerTick(new Date(), fetchImpl)
    const first = await phase(m.id)
    expect(first).toMatchObject({ phase: 'fenced', waiting: { on: 'journal' } })
    const since = first.waiting.since as Date
    await moveWorkerTick(new Date(), fetchImpl)
    expect((await phase(m.id)).waiting.since).toEqual(since)
    // Read past the fence, but not past the last write a process here may have let through after it.
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { reachedAt: new Date((await homeRow(orgId)).since.getTime() + 2 * HOME_CACHE_MS) } })
    await moveWorkerTick(new Date(), fetchImpl)
    expect((await phase(m.id)).phase).toBe('fenced')
    expect(await homeStatus(String(orgId))).toMatchObject({ home: 'global', state: 'fenced', waiting: { on: 'journal', since: since.toISOString() } })
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { heartbeatAt: new Date(0) } })
    await until('the export', async () => {
      await captureTick()
      await moveWorkerTick(new Date(), fetchImpl)
      return ['exported', 'uploaded'].includes((await phase(m.id))?.phase)
    })
    expect(await exported(m)).toContain(`invoices ${String(sale)}`)
    expect((await homeStatus(String(orgId))).waiting).toBeUndefined()
  })

  it('a journal that never becomes whole holds the export for a time only: then every document goes, journaled or not', async () => {
    const { orgId, sale, m, fetchImpl } = await site()
    const gone = await db().collection('contacts').findOne({ orgId })
    await ReplJournal.collection.updateOne({ orgId, docId: gone._id }, { $set: { op: 'delete', seq: 1_000 } })
    await db().collection('contacts').deleteOne({ _id: gone._id })
    cutJournal(() => true)
    await captureTick().catch(() => {})
    await moveWorkerTick(new Date(), fetchImpl)
    await until('the loss found', async () => { await captureTick().catch(() => {}); return (await engine()).journalEpoch === 2 })
    await moveWorkerTick(new Date(), fetchImpl)
    const since = (await phase(m.id)).waiting.since.getTime()
    // However far the stream is read, the documents are not all journaled.
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { reachedAt: new Date(Date.now() + 3600_000) } })
    const minutes = EXPORT_WAITS_MS / 60_000
    for (let i = 1; i < minutes; i++) await moveWorkerTick(new Date(since + i * 60_000), fetchImpl)
    expect((await phase(m.id)).phase).toBe('fenced')
    await moveWorkerTick(new Date(since + EXPORT_WAITS_MS), fetchImpl)
    expect((await phase(m.id)).phase).toBe('exported')
    const items = await exported(m)
    expect(items).toContain(`invoices ${String(sale)}`)
    expect(items.filter(i => i.startsWith('contacts')).length).toBe(2)
    expect(items).toContain(`gone ${String(gone._id)}`)
    expect(((await NodeState.findById(`fenced-export:${m.id}`).lean()) as any).value).toMatchObject({ everything: true })
  })

  it('a night with the server off is not a wait: the capture still has its half an hour in the morning', async () => {
    const { m, fetchImpl } = await site()
    // The process that died held the capture: nothing is read yet.
    writeFileSync(config.outbox.tokenFile, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 7 * 86_400 }))
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { holder: 'dead', heartbeatAt: new Date() } })
    await moveWorkerTick(new Date(), fetchImpl)
    await moveWorkerTick(new Date(), fetchImpl)
    const since = (await phase(m.id)).waiting.since as Date
    const morning = since.getTime() + 12 * 3600_000
    await moveWorkerTick(new Date(morning), fetchImpl)
    expect((await phase(m.id))).toMatchObject({ phase: 'fenced', waiting: { on: 'journal', since } })
    // A clock set back does not count against it either.
    await moveWorkerTick(new Date(since.getTime() - 3600_000), fetchImpl)
    const minutes = EXPORT_WAITS_MS / 60_000
    for (let i = 0; i < minutes - 2; i++) await moveWorkerTick(new Date(morning + i * 60_000), fetchImpl)
    expect((await phase(m.id)).phase).toBe('fenced')
    await moveWorkerTick(new Date(morning + (minutes - 2) * 60_000), fetchImpl)
    expect((await phase(m.id)).phase).toBe('exported')
  })

  it('with the capture off it takes every document at once: a sale made after that is in it', async () => {
    const orgId = await homedOrg(3)
    await captureTick()
    const at = await until('the first journaling', async () => { const r = await repl(orgId); return r?.seededAt && r })
    await stopCapture()
    // The link went to Control, or the capture was switched off; the shop sold on, then lgrai.app promoted its copy.
    ;(config.replication as any).capture = false
    const sale = await sell(orgId)
    const m = { id: String(new mongoose.Types.ObjectId()), orgId: String(orgId), kind: 'promote', state: 'done', epochFrom: 1, epochTo: 2, fenceCutoff: at.seq, fenceJournalEpoch: 1 }
    expect(await moveWorkerTick(new Date(), cloud(m))).toBe(1)
    expect(await moveWorkerTick(new Date(), cloud(m))).toBe(1)
    expect((await phase(m.id)).phase).toBe('exported')
    const items = await exported(m)
    expect(items).toContain(`invoices ${String(sale)}`)
    expect(items.filter(i => i.startsWith('contacts')).length).toBe(3)
    expect(((await NodeState.findById(`fenced-export:${m.id}`).lean()) as any).value).toMatchObject({ everything: true })
  })

  it('the clock stood ahead while it captured, and was set right: the journal seems read past the fence, and still every document goes', async () => {
    const orgId = await homedOrg(3)
    await captureTick()
    const at = await until('the first journaling', async () => { const r = await repl(orgId); return r?.seededAt && r })
    await stopCapture()
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { reachedAt: new Date(Date.now() + 3600_000) } })
    ;(config.replication as any).capture = false
    const sale = await sell(orgId)
    const m = { id: String(new mongoose.Types.ObjectId()), orgId: String(orgId), kind: 'promote', state: 'done', epochFrom: 1, epochTo: 2, fenceCutoff: at.seq, fenceJournalEpoch: 1 }
    await moveWorkerTick(new Date(), cloud(m))
    await moveWorkerTick(new Date(), cloud(m))
    expect((await phase(m.id)).phase).toBe('exported')
    expect(await exported(m)).toContain(`invoices ${String(sale)}`)
    expect(((await NodeState.findById(`fenced-export:${m.id}`).lean()) as any).value).toMatchObject({ everything: true })
  })

  it('the link set to Control in the middle of the wait ends it: every document goes at the next round', async () => {
    const { sale, m, fetchImpl } = await site()
    // The process that died held the capture: nothing is read yet, so it waits.
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { holder: 'dead', heartbeatAt: new Date() } })
    await moveWorkerTick(new Date(), fetchImpl)
    await moveWorkerTick(new Date(), fetchImpl)
    expect(await phase(m.id)).toMatchObject({ phase: 'fenced', waiting: { on: 'journal' } })
    ;(config.replication as any).capture = false
    await moveWorkerTick(new Date(), fetchImpl)
    expect((await phase(m.id)).phase).toBe('exported')
    expect(await exported(m)).toContain(`invoices ${String(sale)}`)
    expect(((await NodeState.findById(`fenced-export:${m.id}`).lean()) as any).value).toMatchObject({ everything: true })
  })
})

describe('an organisation that arrives by a move is captured before it is written (#1681, FR-20.79)', () => {
  /** An org whose copy is here and agreed, and lgrai.app's word that the move is done. */
  async function arriving() {
    const orgId = await anOrg(3)
    await OrgHome.collection.insertOne({ orgId, home: NODE, epoch: 1, state: 'frozen', since: new Date() } as any)
    forgetAllHomes()
    const m = { id: String(new mongoose.Types.ObjectId()), orgId: String(orgId), kind: 'to_master', state: 'done', epochFrom: 0, epochTo: 1 }
    await NodeState.updateOne({ _id: `move:${m.id}` }, { $set: { value: { phase: 'reported', people: [], at: new Date() } } }, { upsert: true })
    return { orgId, m, fetchImpl: cloud(m) }
  }
  const deleteOne = async (orgId: ObjectId) => {
    const gone = await db().collection('contacts').findOne({ orgId })
    await db().collection('contacts').deleteOne({ _id: gone._id })
    return gone._id
  }
  const rowOf = (orgId: unknown, docId: unknown): Promise<any> => ReplJournal.findOne({ orgId, coll: 'contacts', docId }).lean().exec()

  it('a document deleted between its arrival and the capture\'s first tick is journaled as gone', async () => {
    await homedOrg(1)
    await captureTick()
    const { orgId, m, fetchImpl } = await arriving()
    expect(await moveWorkerTick(new Date(), fetchImpl)).toBe(1)
    expect((await homeRow(orgId)).state).toBe('active')
    const gone = await deleteOne(orgId)
    // The stream goes past the delete before a tick knows the org.
    await Bun.sleep(1_500)
    await captureTick()
    await until('the delete', async () => (await rowOf(orgId, gone))?.op === 'delete')
    expect(await repl(orgId)).toMatchObject({ seededEpoch: 1, reconciledEpoch: 1 })
    expect((await phase(m.id)).phase).toBe('active')
  })

  it('stopped between the two: its row is there and it is still frozen, the next round lets it be written, and the delete is journaled', async () => {
    await homedOrg(1)
    await captureTick()
    const { orgId, fetchImpl } = await arriving()
    const update = OrgHome.updateOne
    ;(OrgHome as any).updateOne = () => { throw new Error('stopped here') }
    try {
      await moveWorkerTick(new Date(), fetchImpl)
    } finally {
      ;(OrgHome as any).updateOne = update
    }
    expect((await homeRow(orgId)).state).toBe('frozen')
    expect(await repl(orgId)).toMatchObject({ enabled: true, reconciledEpoch: 1 })
    // The process starts again: a frozen org is not journaled, and its row stays.
    await stopCapture()
    await captureTick()
    expect((await repl(orgId)).seededAt).toBeUndefined()
    await moveWorkerTick(new Date(), fetchImpl)
    expect((await homeRow(orgId)).state).toBe('active')
    const gone = await deleteOne(orgId)
    await Bun.sleep(1_500)
    await captureTick()
    await until('the delete', async () => (await rowOf(orgId, gone))?.op === 'delete')
  })

  it('arrived while the stream has no starting point: what was deleted before it has one is brought by the reconcile', async () => {
    const { orgId, fetchImpl } = await arriving()
    const all = (await db().collection('contacts').find({ orgId }).toArray()).map((c: any) => c._id)
    // No tick has run here: nothing was ever captured.
    await moveWorkerTick(new Date(), fetchImpl)
    const gone = await deleteOne(orgId)
    await captureTick()
    await until('the first journaling', async () => (await repl(orgId))?.seededAt)
    expect(await rowOf(orgId, gone)).toBeNull()
    const said: any[] = []
    const EJSON = mongoose.mongo.BSON.EJSON
    await mirrorReconcileTick((async (input: any, init: any = {}) => {
      const p = new URL(String(input)).pathname
      if (p.endsWith('/reconcile/asked')) return Response.json({ asks: [] })
      if (p.endsWith('/reconcile/ids')) return new Response(EJSON.stringify({ coll: 'contacts', ids: all, next: null } as any, { relaxed: false }))
      said.push([p, JSON.parse(String(init.body))])
      return Response.json({ ok: true })
    }) as unknown as typeof fetch)
    expect((await rowOf(orgId, gone))?.op).toBe('delete')
    expect(said).toMatchObject([['/api/node/v1/reconcile/done', { orgId: String(orgId), journalEpoch: 1, asked: 3 }]])
    expect((await repl(orgId)).reconciledEpoch).toBe(1)
  })
})

describe('a tailer that fails at every batch is said (#1681, FR-20.61)', () => {
  /** What lgrai.app's Servers page shows of the org's copy, from what the server tells it. */
  async function onLgrai(orgId: ObjectId, now = new Date()) {
    let sent: any
    await reportOrgState((async (_: any, init?: any) => { sent = JSON.parse(String(init?.body)); return Response.json({ ok: true }) }) as unknown as typeof fetch)
    await recordOrgState(await ServerNode.findById(NODE).lean() as any, sent)
    return (await alarmsOfNode(NODE, String(orgId), now)).filter(a => a.kind === 'mirror_unseeded')
  }

  it('the job fails, and both pages say since when, until a change is journaled again', async () => {
    const orgId = await homedOrg(2)
    await ServerNode.collection.insertOne({ _id: NODE, name: 'Shop', orgIds: [orgId], linkLevel: 'full', status: 'active', keyEpoch: 1 } as any)
    await NodePresence.collection.insertOne({ nodeId: NODE, channel: 'bulk', heartbeatAt: new Date(Date.now() + 3600_000) } as any)
    useLeaseTaker(async () => true)
    const def = { name: 'replication-capture', where: 'one' as const, intervalMs: 5_000, tick: () => captureTick() }
    const h = newSchedulerHealth(def)
    await runTick(def, h)
    expect(h.lastError).toBeUndefined()
    await OrgHome.collection.updateMany({}, { $set: { since: new Date(0) } })
    const began = Date.now()
    cutJournal(() => true)
    const made = (await db().collection('contacts').insertOne(contact(orgId, 'New'))).insertedId
    await until('two failures', async () => { await runTick(def, h); return h.failures >= 2 })
    expect(h.lastError).toContain('cut here')
    const waits = async () => ((await replicationStatus()) as any).orgs[0].unseededSince as Date | null
    const since = (await waits())!
    expect(since.getTime()).toBeGreaterThanOrEqual(began)
    // Since the first failure, not the last one.
    await Bun.sleep(1_000)
    await runTick(def, h)
    expect(await waits()).toEqual(since)
    expect(((await serverStatus(String(orgId))) as any).org.unseededSince).toEqual(since)
    expect(await onLgrai(orgId)).toEqual([])
    expect(await onLgrai(orgId, new Date(since.getTime() + 20 * 60_000))).toEqual([{ kind: 'mirror_unseeded', value: 1200, orgId: String(orgId) }])
    mend()
    await until('the change', async () => { await runTick(def, h); return ReplJournal.findOne({ orgId, docId: made }).lean().exec() })
    await until('a round that is well', async () => { await runTick(def, h); return !h.lastError })
    expect(await waits()).toBeNull()
    expect(((await serverStatus(String(orgId))) as any).org.unseededSince).toBeNull()
    expect(await onLgrai(orgId, new Date(since.getTime() + 20 * 60_000))).toEqual([])
  })

  it('a note stands for five minutes after it was last said, and no longer', async () => {
    const orgId = await homedOrg(1)
    await OrgHome.collection.updateMany({}, { $set: { since: new Date(0) } })
    await captureTick()
    await until('the first journaling', async () => (await repl(orgId))?.seededAt)
    await stopCapture()
    const since = new Date(Date.now() - 3600_000)
    const said = async (agoMs: number) => {
      await ReplEngine.updateOne({ _id: 'engine' }, { $set: { failing: { since, at: new Date(Date.now() - agoMs), error: 'the disk was full' } } })
      return ((await replicationStatus()) as any).orgs.find((o: any) => o.orgId === String(orgId)).unseededSince as Date | null
    }
    expect(await said(4.5 * 60_000)).toEqual(since)
    expect(await said(5 * 60_000)).toBeNull()
  })

  it('a note left from yesterday says nothing at a start; it says since when once the tailer fails again', async () => {
    const orgId = await homedOrg(2)
    await OrgHome.collection.updateMany({}, { $set: { since: new Date(0) } })
    await captureTick()
    await until('the first journaling', async () => (await repl(orgId))?.seededAt)
    await stopCapture()
    const since = new Date(Date.now() - 24 * 3600_000)
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { failing: { since, at: new Date(since.getTime() + 3600_000), error: 'the disk was full' } } })
    const waits = async () => ((await replicationStatus()) as any).orgs.find((o: any) => o.orgId === String(orgId)).unseededSince as Date | null
    expect(await waits()).toBeNull()
    expect(((await serverStatus(String(orgId))) as any).org.unseededSince).toBeNull()
    // The job says nothing of it either.
    cutJournal(() => true)
    await db().collection('contacts').insertOne(contact(orgId, 'New'))
    expect(await captureTick()).toMatchObject({ tailing: true })
    await until('it fails again', async () => { await captureTick().catch(() => {}); return waits() })
    expect(await waits()).toEqual(since)
  })

  it('one that failed once is well again once the stream is read past that, with nothing to journal', async () => {
    const orgId = await homedOrg(2)
    await captureTick()
    await stopCapture()
    const at = new Date(Date.now() + 3_000)
    await ReplEngine.updateOne({ _id: 'engine' }, { $set: { failing: { since: at, at, error: 'the database was away' } } })
    expect(((await replicationStatus()) as any).orgs.find((o: any) => o.orgId === String(orgId)).unseededSince).toEqual(at)
    // The tailer alone: a tick prepares the collections first, and the stream has that to read.
    expect(await takeLease(db(), 'alone')).toBe(true)
    await establishToken(db(), 'alone')
    const stop = new AbortController()
    const tailing = tail({ client: mongoose.connection.getClient() as any, db: db(), me: 'alone', signal: stop.signal })
    try {
      // Not by the first look that finds nothing: the stream has yet to pass the failure.
      await Bun.sleep(1_000)
      expect((await engine()).failing).toBeTruthy()
      await until('it is well', async () => !(await engine()).failing)
    } finally {
      stop.abort()
      await tailing
    }
  })
})
