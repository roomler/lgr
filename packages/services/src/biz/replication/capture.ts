/**
 * A master's capture of its own writes (FR-20.61, plan step P3-1b): FR-16.18–16.23's change-stream
 * journal, on the master.
 *
 * - **One change stream on the database**, `fullDocument` and `fullDocumentBeforeChange` both
 *   `whenAvailable`, filtered to the collections the generated metadata calls replicated or split
 *   (`db/replication/meta.generated.ts`). Their pre- and post-images are switched on at start
 *   (`ensureCapturable`, FR-20.15): the API's user holds `dbAdmin` for it.
 * - **It journals every write, whatever issued it**: a route, a script, a `bulkWrite`, a `mongosh`
 *   fix. There is no write path to forget.
 * - **One transaction per batch** (up to 1,000 events or 200 ms, whether the writes keep coming or
 *   stop): each org's `seq` advanced by its share, a journal row upserted per document, and the resume
 *   token saved, together. A batch is cut only where the commit time changes, so a transaction's
 *   writes are never split across two.
 * - **One tailer per master**: a lease on `repl_engine`, renewed every 5 s and gone after 15.
 * - **Seeding** an org journals every document it already has that has no row of the current journal
 *   epoch: a live change that got there first keeps its row. ⚠ Every tick seeds each org whose journal
 *   is not whole, by its row and never by who wrote it (#1681): one that was cut is begun again, and
 *   goes over what the cut one reached without writing it.
 * - ⚠ **Lost history is a full re-send, never a quiet continue.** On `ChangeStreamHistoryLost`, a
 *   resume token the server no longer knows, or an invalidate, the journal epoch goes up by one, the
 *   stream restarts at now, and the next tick journals every document of every captured org again, with
 *   a fresh seq: a row of an earlier epoch kept as it is would stand at or below the watermark, and the
 *   changes made in the gap would never be sent. What was DELETED in the gap is in no row: the reconcile
 *   (FR-20.70, `reconcile.ts`) journals again every id lgrai.app's copy holds, so each comes as it is
 *   here or as gone.
 * - **A document with no org is never journaled** (an `ExchangeRate` with `orgId: null`), nor one of
 *   an org that is not captured here.
 */
import { hostname } from 'node:os'
import type { mongo } from 'mongoose'
import { REPLICATION_META } from 'db/replication/meta.generated'
import { logger } from '../../logger/logger.js'

type ChangeStream = mongo.ChangeStream
type ChangeStreamDocument = mongo.ChangeStreamDocument
type ClientSession = mongo.ClientSession
type Db = mongo.Db
type MongoClient = mongo.MongoClient

export const ENGINE_ID = 'engine'
const JOURNAL = 'repl_journal'
const ORGS = 'repl_orgs'
const ENGINE = 'repl_engine'

export const LEASE_RENEW_MS = 5_000
export const LEASE_TTL_MS = 15_000
const BATCH_EVENTS = 1_000
const BATCH_MS = 200
/**
 * How long one read of the stream waits for a change before it comes back empty (the server's
 * default is a second). A batch is cut by its age on an empty read, so this is how soon the end of a
 * burst is journaled: about `BATCH_MS` plus this. Just above `BATCH_MS`, so one empty read is enough
 * for the cut. On an idle master it costs one empty read of the stream every 250 ms: a short command
 * to the master's own database that finds no new change and answers when its time is up, and writes
 * nothing (the resume token is saved only with a batch). The lease's renewal and the stop are checked
 * between reads, so they are seen within this time too.
 */
const MAX_AWAIT_MS = 250
/** How long a batch ending inside a transaction waits for the transaction's remaining events. */
const TXN_SETTLE_MS = 1_000
const SEED_PAGE = 500

/** Server codes that mean the stream cannot continue from where it was. */
const HISTORY_LOST = new Set([
  286, // ChangeStreamHistoryLost: the oplog no longer reaches back to the saved point
  280, // ChangeStreamFatalError: the saved event is not there (a restored or reverted cluster)
  260, // InvalidResumeToken
  50811, // the saved token does not even parse: nothing to resume from, so the same as lost
])

export interface Captured {
  coll: string
  model: string
  orgPath: 'orgId' | '_id'
}

/** The collections whose writes are journaled, by name: replicated and split, with an org to route by. */
export function capturedCollections(): Map<string, Captured> {
  const out = new Map<string, Captured>()
  for (const [model, e] of Object.entries(REPLICATION_META)) {
    if ((e.class === 'R' || e.class === 'S') && e.orgPath) out.set(e.collection, { coll: e.collection, model, orgPath: e.orgPath })
  }
  return out
}

/**
 * FR-20.15: every captured collection exists, and keeps pre- and post-images, before the stream
 * opens: a change to a collection created lazily later would carry no pre-image to route a delete by.
 */
export async function ensureCapturable(db: Db): Promise<void> {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name))
  for (const coll of capturedCollections().keys()) {
    if (existing.has(coll)) {
      await db.command({ collMod: coll, changeStreamPreAndPostImages: { enabled: true } })
    } else {
      await db.createCollection(coll, { changeStreamPreAndPostImages: { enabled: true } }).catch((e: any) => {
        // Created by someone else in between: switch it on there.
        if (e?.code !== 48) throw e
        return db.command({ collMod: coll, changeStreamPreAndPostImages: { enabled: true } })
      })
    }
  }
}

/** Who this process is, for the lease. */
export function holderId(): string {
  return `${process.pid}@${hostname()}:${Date.now().toString(36)}`
}

/** Take the lease, or keep it: `false` while another live tailer holds it. */
export async function takeLease(db: Db, me: string, now = new Date()): Promise<boolean> {
  const stale = new Date(now.getTime() - LEASE_TTL_MS)
  try {
    const r = await db.collection<any>(ENGINE).findOneAndUpdate(
      { _id: ENGINE_ID, $or: [{ holder: me }, { holder: { $exists: false } }, { holder: null }, { heartbeatAt: { $lt: stale } }] },
      { $set: { holder: me, heartbeatAt: now }, $setOnInsert: { journalEpoch: 1 } },
      { upsert: true, returnDocument: 'after' },
    )
    return r?.holder === me
  } catch (e: any) {
    // The singleton exists and another live holder has it: the upsert collided with it.
    if (e?.code === 11000) return false
    throw e
  }
}

/** `reachedAt`: how far the stream was read with nothing left to journal (`ReplEngine.reachedAt`), when it is known. */
export async function renewLease(db: Db, me: string, now = new Date(), reachedAt?: Date | null): Promise<boolean> {
  const r = await db.collection<any>(ENGINE).updateOne({ _id: ENGINE_ID, holder: me }, { $set: { heartbeatAt: now, ...(reachedAt ? { reachedAt } : {}) } })
  return r.matchedCount === 1
}

export async function releaseLease(db: Db, me: string): Promise<void> {
  await db.collection<any>(ENGINE).updateOne({ _id: ENGINE_ID, holder: me }, { $unset: { holder: '', heartbeatAt: '' } })
}

/** Since when the tailer fails with no change journaled in between, when it last did, and with what (#1681). */
interface Failing {
  since: Date
  at: Date
  error: string
}

/**
 * A tailer that fails says it again at every tick, or once a transaction has given up (two minutes). An older note is
 * from before a stop: it says nothing until the tailer fails again, which keeps its `since`.
 */
const FAILING_STANDS_MS = 5 * 60_000

/** The engine's `failing`, while it stands (#1681). */
export function failingNow(failing: Failing | null | undefined, now = Date.now()): Failing | undefined {
  return failing && now - new Date(failing.at).getTime() < FAILING_STANDS_MS ? failing : undefined
}

export async function engineDoc(db: Db): Promise<{ journalEpoch: number; resumeToken?: unknown; failing?: Failing }> {
  const e = await db.collection<any>(ENGINE).findOne({ _id: ENGINE_ID })
  return { journalEpoch: e?.journalEpoch ?? 1, resumeToken: e?.resumeToken ?? undefined, failing: e?.failing ?? undefined }
}

/** #1681: the tailer ended with an error. The first since a change was last journaled says since when. */
export async function noteFailed(db: Db, me: string, error: string, now = new Date()): Promise<void> {
  await db.collection<any>(ENGINE).updateOne({ _id: ENGINE_ID, holder: me }, [
    { $set: { failing: { since: { $ifNull: ['$failing.since', now] }, at: now, error: { $literal: error.slice(0, 300) } } } },
  ])
}

/**
 * The time a resume token stands at: its first part, a timestamp's type and its seconds. Null for one that reads
 * otherwise. ⚠ Not "the read came back empty": a read may end so in the middle of a long oplog.
 */
export function tokenDate(token: unknown): Date | null {
  const m = /^82([0-9a-f]{8})/i.exec(String((token as { _data?: unknown } | null | undefined)?._data ?? ''))
  return m ? new Date(parseInt(m[1]!, 16) * 1000) : null
}

/** One journal change, routed. */
interface Change {
  orgId: unknown
  coll: string
  docId: unknown
  op: 'upsert' | 'delete'
  changedFields: string[]
  clusterTime: Date
}

const tsDate = (ts: any): Date => (ts && typeof ts.getHighBits === 'function' ? new Date(ts.getHighBits() * 1000) : new Date())

/**
 * Route a change event to its org. `known` answers a delete with no pre-image from the journal row
 * the document already has.
 */
export function route(ev: ChangeStreamDocument, captured: Map<string, Captured>, known: Map<string, unknown>): Change | null {
  const ns = (ev as any).ns?.coll as string | undefined
  if (!ns) return null
  const c = captured.get(ns)
  if (!c) return null
  const docId = (ev as any).documentKey?._id
  if (docId === undefined) return null
  const post = (ev as any).fullDocument
  const pre = (ev as any).fullDocumentBeforeChange
  const fromDoc = (d: any) => (d ? (c.orgPath === '_id' ? d._id : d.orgId) : undefined)
  const orgId = fromDoc(post) ?? fromDoc(pre) ?? known.get(`${ns}|${String(docId)}`) ?? (c.orgPath === '_id' ? docId : undefined)
  if (orgId === undefined || orgId === null) return null
  const clusterTime = tsDate((ev as any).clusterTime)
  switch (ev.operationType) {
    case 'insert':
    case 'replace':
      return { orgId, coll: ns, docId, op: 'upsert', changedFields: [], clusterTime }
    case 'update': {
      const d = (ev as any).updateDescription ?? {}
      const fields = new Set<string>([...Object.keys(d.updatedFields ?? {}), ...(d.removedFields ?? [])].map((f: string) => f.split('.')[0]))
      return { orgId, coll: ns, docId, op: 'upsert', changedFields: [...fields].sort(), clusterTime }
    }
    case 'delete':
      return { orgId, coll: ns, docId, op: 'delete', changedFields: [], clusterTime }
    default:
      return null
  }
}

/** The orgs captured here, as strings. */
async function capturedOrgs(db: Db, session?: ClientSession): Promise<Set<string>> {
  const rows = await db.collection<any>(ORGS).find({ enabled: true }, { session, projection: { orgId: 1 } }).toArray()
  return new Set(rows.map(r => String(r.orgId)))
}

/**
 * Journal one batch in one transaction: seqs, rows, and the resume token. ⚠ Aborts if the lease was
 * lost meanwhile: another tailer's work is never overwritten with this one's view.
 */
export async function journalBatch(client: MongoClient, db: Db, me: string, events: ChangeStreamDocument[], token: unknown): Promise<number> {
  const captured = capturedCollections()
  // A delete with no pre-image is routed by the row the document already has.
  const known = new Map<string, unknown>()
  const unrouted = events.filter(ev => ev.operationType === 'delete' && !(ev as any).fullDocumentBeforeChange)
  if (unrouted.length) {
    const ors = unrouted.map(ev => ({ coll: (ev as any).ns?.coll, docId: (ev as any).documentKey?._id }))
    for (const r of await db.collection<any>(JOURNAL).find({ $or: ors }, { projection: { coll: 1, docId: 1, orgId: 1 } }).toArray()) {
      known.set(`${r.coll}|${String(r.docId)}`, r.orgId)
    }
  }
  let written = 0
  const session = client.startSession()
  try {
    await session.withTransaction(async () => {
      const { journalEpoch } = await engineDoc(db)
      const orgs = await capturedOrgs(db, session)
      const byOrg = new Map<string, { orgId: unknown; changes: Change[] }>()
      for (const ev of events) {
        const ch = route(ev, captured, known)
        if (!ch || !orgs.has(String(ch.orgId))) continue
        const k = String(ch.orgId)
        if (!byOrg.has(k)) byOrg.set(k, { orgId: ch.orgId, changes: [] })
        byOrg.get(k)!.changes.push(ch)
      }
      const ops: any[] = []
      const now = new Date()
      for (const { orgId, changes } of byOrg.values()) {
        const r = await db.collection<any>(ORGS).findOneAndUpdate({ orgId, enabled: true }, { $inc: { seq: changes.length }, $set: { updatedAt: now } }, { session, returnDocument: 'after' })
        if (!r) continue
        let seq = r.seq - changes.length
        for (const c of changes) {
          seq++
          ops.push({
            updateOne: {
              filter: { orgId: c.orgId, coll: c.coll, docId: c.docId },
              update: { $set: { seq, op: c.op, changedFields: c.changedFields, clusterTime: c.clusterTime, journalEpoch, updatedAt: now } },
              upsert: true,
            },
          })
        }
      }
      if (ops.length) await db.collection(JOURNAL).bulkWrite(ops, { session, ordered: true })
      const last = events[events.length - 1] as any
      const saved = await db.collection<any>(ENGINE).updateOne(
        { _id: ENGINE_ID, holder: me },
        { $set: { resumeToken: token, lastBatchAt: now, lastEventAt: tsDate(last?.clusterTime), reachedAt: tsDate(last?.clusterTime), updatedAt: now }, $unset: { failing: '' } },
        { session },
      )
      if (saved.matchedCount !== 1) throw new LeaseLostError()
      written = ops.length
    })
  } finally {
    await session.endSession()
  }
  return written
}

export class LeaseLostError extends Error {
  constructor() {
    super('the replication lease was lost')
    this.name = 'LeaseLostError'
  }
}

/** Whether the org's journal holds every document it has at `journalEpoch`: only then is a page of it built. */
export function journalWhole(row: { seededAt?: unknown; seededEpoch?: number } | null | undefined, journalEpoch: number): boolean {
  return !!row?.seededAt && row.seededEpoch === journalEpoch
}

/**
 * #1681: since when the journal of an org written here lacks documents, or null when it does not: since its row was made
 * at a first seeding, since the history was lost after it, since the tailer fails at every batch, and never from before
 * the org's home came here.
 */
export function unseededSince(row: any, engine: any, homeSince?: Date | string | null): Date | null {
  const whole = journalWhole(row, engine?.journalEpoch ?? 1)
  const failing = failingNow(engine?.failing)
  if (whole && !failing) return null
  const at = whole ? failing?.since : row?.seededAt ? engine?.epochAt ?? row.seededAt : row?._id?.getTimestamp?.()
  const times = [at, homeSince].filter(Boolean).map(t => new Date(t).getTime()).filter(Number.isFinite)
  return new Date(times.length ? Math.max(...times) : Date.now())
}

/**
 * #1681, FR-20.84: what the journal of an org still lacks of what was written before `at`, or null when it holds all of
 * it: the stream was read past `at`, and the org's journal is whole. ⚠ Both: a journal reads as whole until the tailer
 * finds that the history was lost, and a process that died holds the lease for 15 s more.
 */
export async function journalLacks(db: Db, orgId: unknown, at: Date): Promise<string | null> {
  const engine = await db.collection<any>(ENGINE).findOne({ _id: ENGINE_ID })
  const row = await db.collection<any>(ORGS).findOne({ orgId })
  if (!engine?.reachedAt || engine.reachedAt <= at) return failingNow(engine?.failing) ? `the last changes cannot be journaled: ${engine?.failing.error}` : 'the last changes are not read yet'
  return journalWhole(row, engine.journalEpoch ?? 1) ? null : 'not every document is journaled yet'
}

const docKey = (id: unknown) => `${typeof id}|${String(id)}`

/**
 * Journal those of `ids` that have no row of `journalEpoch` yet, in one transaction with their seqs, like a tailer
 * batch: no seq is drawn without its row, and none becomes visible below one already seen. False once the org is no
 * longer captured. ⚠ Both writes of an org's journal advance its row, so a batch of the tailer, or another process
 * seeding the same org, that commits in between makes this one read again (a write conflict).
 */
async function seedPage(db: Db, orgId: unknown, coll: string, ids: unknown[], journalEpoch: number): Promise<boolean> {
  const session = db.client.startSession()
  try {
    return await session.withTransaction(async () => {
      const kept = await db.collection<any>(JOURNAL).find({ orgId, coll, docId: { $in: ids }, journalEpoch: { $gte: journalEpoch } }, { session, projection: { docId: 1 } }).toArray()
      const has = new Set(kept.map(k => docKey(k.docId)))
      const missing = ids.filter(id => !has.has(docKey(id)))
      if (!missing.length) return true
      const now = new Date()
      const r = await db.collection<any>(ORGS).findOneAndUpdate({ orgId, enabled: true }, { $inc: { seq: missing.length }, $set: { updatedAt: now } }, { session, returnDocument: 'after' })
      if (!r) return false
      const first = r.seq - missing.length + 1
      await db.collection(JOURNAL).bulkWrite(
        missing.map((docId, i) => ({
          updateOne: {
            filter: { orgId, coll, docId },
            update: { $set: { seq: first + i, op: 'upsert', changedFields: [], clusterTime: now, journalEpoch, updatedAt: now } },
            upsert: true,
          },
        })),
        { session, ordered: true },
      )
      return true
    })
  } finally {
    await session.endSession()
  }
}

/**
 * Journal every document `orgId` has in the captured collections that has no row of `journalEpoch`, and say that its
 * journal is whole at it. Returns how many documents it went over.
 *
 * ⚠ Cut anywhere, it is begun again and ends the same (#1681). A row of this epoch is kept: a page carries the document
 * as it is when the page is built, so a document changed since needs no other row, one deleted since goes as gone, and
 * the tailer journals each change made meanwhile. Two at once do no harm: each writes only what the other has not, and
 * one of an epoch that is over neither writes over the rows of the new one nor says the org is whole at it.
 */
export async function seedOrg(db: Db, orgId: unknown, journalEpoch: number): Promise<number> {
  let total = 0
  for (const c of capturedCollections().values()) {
    const filter = c.orgPath === '_id' ? { _id: orgId } : { orgId }
    let after: unknown = undefined
    for (;;) {
      const page = await db.collection<any>(c.coll).find(after === undefined ? filter : { $and: [filter, { _id: { $gt: after } }] }, { projection: { _id: 1 } }).sort({ _id: 1 }).limit(SEED_PAGE).toArray()
      if (!page.length) break
      if (!(await seedPage(db, orgId, c.coll, page.map(d => d._id), journalEpoch))) return total
      total += page.length
      after = page[page.length - 1]._id
    }
  }
  await db.collection<any>(ORGS).updateOne({ orgId, seededEpoch: { $not: { $gt: journalEpoch } } }, { $set: { seededAt: new Date(), seededEpoch: journalEpoch } })
  return total
}

/** The org's row, made once: from then on the tailer journals its changes. */
async function makeRow(db: Db, orgId: unknown, reconciledEpoch: number): Promise<void> {
  await db.collection<any>(ORGS).updateOne({ orgId }, { $setOnInsert: { orgId, enabled: true, seq: 0, reconciledEpoch } }, { upsert: true })
}

/**
 * #1681, FR-20.79: an org a move brought here is about to be written here. ⚠ Before that, never after: the tailer drops
 * the changes of an org without a row, and a document deleted before the first tick made one would stay in lgrai.app's
 * copy for good. With no starting point of the stream yet (a server never linked at Full, or history just lost) such a
 * delete is in no change either: the row then says that the copy is still to be reconciled.
 */
export async function arriveOrg(db: Db, orgId: unknown): Promise<void> {
  const { journalEpoch, resumeToken } = await engineDoc(db)
  await makeRow(db, orgId, resumeToken ? journalEpoch : journalEpoch - 1)
}

/**
 * Capture `orgIds` from now on: a row made for each new one, and every one whose journal is not whole seeded, whoever
 * made its row and whatever cut it before (#1681). Returns those seeded. One that fails keeps no other from its
 * journal; then it throws, so that the job says it, and the next tick begins that one again.
 *
 * `epoch`: the journal epoch the caller read together with the stream's starting point (`captureTick`).
 */
export async function enableOrgs(db: Db, orgIds: unknown[], epoch?: number): Promise<unknown[]> {
  const journalEpoch = epoch ?? (await engineDoc(db)).journalEpoch
  for (const orgId of orgIds) {
    // FR-20.70 (P3-7f): the first pages of an org start its copy, so at the epoch it is first captured at there is
    // nothing to reconcile. Said here and not when it is seeded: with history lost in between, what was deleted in the
    // gap may be in no row, and the reconcile has to run.
    await makeRow(db, orgId, journalEpoch)
  }
  const rows = await db.collection<any>(ORGS).find({ orgId: { $in: orgIds }, enabled: true }, { projection: { orgId: 1, seededAt: 1, seededEpoch: 1 } }).toArray()
  const seeded: unknown[] = []
  const failed: string[] = []
  for (const { orgId } of rows.filter(r => !journalWhole(r, journalEpoch))) {
    try {
      const n = await seedOrg(db, orgId, journalEpoch)
      seeded.push(orgId)
      logger.info({ orgId: String(orgId), documents: n }, 'Replication: an org is captured, its documents journaled')
    } catch (e: any) {
      failed.push(`${String(orgId)} (${e?.message ?? e})`)
    }
  }
  if (failed.length) throw new Error(`not journaled, begun again at the next tick: ${failed.join('; ')}`)
  return seeded
}

/** Lost history (FR-20.61): the epoch up by one and the stream from now; the next tick finds no org whole and seeds each again. */
export async function historyLost(db: Db, me: string, reason: string): Promise<number> {
  const r = await db.collection<any>(ENGINE).findOneAndUpdate(
    { _id: ENGINE_ID, holder: me },
    { $inc: { journalEpoch: 1 }, $unset: { resumeToken: '' }, $set: { epochReason: reason.slice(0, 300), epochAt: new Date() } },
    { returnDocument: 'after' },
  )
  if (!r) throw new LeaseLostError()
  logger.error({ journalEpoch: r.journalEpoch, reason }, 'Replication: the change history was lost; the journal epoch goes up and every document is journaled again')
  return r.journalEpoch
}

/**
 * Where the stream starts, saved before anything is seeded: a resume token for "now". ⚠ Seeding
 * first and opening the stream after would miss every write in between, for good.
 */
export async function establishToken(db: Db, me: string): Promise<unknown> {
  const stream = db.watch([{ $match: { 'ns.coll': { $in: [...capturedCollections().keys()] } } }])
  try {
    // An empty getMore still answers with the server's own resume token for the point it reached.
    await stream.tryNext()
    const token = stream.resumeToken
    const saved = await db.collection<any>(ENGINE).updateOne({ _id: ENGINE_ID, holder: me }, { $set: { resumeToken: token } })
    if (saved.matchedCount !== 1) throw new LeaseLostError()
    return token
  } finally {
    await stream.close().catch(() => {})
  }
}

export interface TailerOptions {
  client: MongoClient
  db: Db
  me: string
  /** Stop when this resolves or aborts. */
  signal?: AbortSignal
  /** Tests: called after each batch is written. */
  onBatch?: (written: number) => void
}

export function isHistoryLost(e: any): boolean {
  return HISTORY_LOST.has(e?.code) || /resume token|history.*lost|ChangeStreamHistoryLost/i.test(String(e?.message ?? ''))
}

/**
 * Tail until stopped, the lease is lost, or an error that is not lost history. Holds the lease while
 * it runs and renews it every 5 s.
 */
export async function tail(o: TailerOptions): Promise<void> {
  const { client, db, me } = o
  const captured = [...capturedCollections().keys()]
  let renewAt = Date.now() + LEASE_RENEW_MS
  // Where the stream was last read to with nothing left to journal; each batch says its own.
  let readTo: unknown = null
  let failing: Failing | undefined
  // ⚠ Journal first, then tell the observer. Never `o.onBatch?.(await journalBatch(...))`: with no observer
  // the optional call skips evaluating its argument, and nothing is ever journaled.
  const flush = async (batch: ChangeStreamDocument[]) => {
    const written = await journalBatch(client, db, me, batch, (batch[batch.length - 1] as any)._id)
    readTo = null
    failing = undefined
    o.onBatch?.(written)
  }
  for (;;) {
    if (o.signal?.aborted) return
    const { resumeToken, failing: failed } = await engineDoc(db)
    failing = failed
    const stream: ChangeStream = db.watch(
      [{ $match: { $or: [{ 'ns.coll': { $in: captured } }, { operationType: { $in: ['invalidate', 'dropDatabase'] } }] } }],
      { fullDocument: 'whenAvailable', fullDocumentBeforeChange: 'whenAvailable', showExpandedEvents: true, maxAwaitTimeMS: MAX_AWAIT_MS, ...(resumeToken ? { startAfter: resumeToken as any } : {}) },
    )
    const close = () => void stream.close().catch(() => {})
    o.signal?.addEventListener('abort', close, { once: true })
    try {
      let batch: ChangeStreamDocument[] = []
      let batchStarted = 0
      let restart = false
      while (!o.signal?.aborted) {
        if (Date.now() >= renewAt) {
          if (!(await renewLease(db, me, new Date(), tokenDate(readTo)))) throw new LeaseLostError()
          renewAt = Date.now() + LEASE_RENEW_MS
        }
        const ev = await stream.tryNext()
        if (ev) {
          if (ev.operationType === 'invalidate' || ev.operationType === 'dropDatabase' || (ev.operationType === 'drop' && captured.includes((ev as any).ns?.coll))) {
            // A dropped collection takes its deletes with it: only a full re-journal is honest.
            if (batch.length) await flush(batch)
            batch = []
            await historyLost(db, me, `the change stream was invalidated (${ev.operationType})`)
            restart = true
            break
          }
          // Cut only where the commit time changes: a transaction's events share it. By size, and by age
          // while events keep arriving: the cut below runs only on a read that comes back empty, which a
          // stream written to more often than one read waits never gives, and the batch would grow
          // until its size. The batch goes with its own last event's token; this event starts the next.
          const last = batch[batch.length - 1] as any
          const sameCommit = last && String(last.clusterTime) === String((ev as any).clusterTime)
          if (batch.length && !sameCommit && (batch.length >= BATCH_EVENTS || Date.now() - batchStarted >= BATCH_MS)) {
            await flush(batch)
            batch = []
          }
          if (!batch.length) batchStarted = Date.now()
          batch.push(ev)
          continue
        }
        // A read came back empty: the stream was quiet for `MAX_AWAIT_MS`.
        if (batch.length && Date.now() - batchStarted >= BATCH_MS) {
          const last = batch[batch.length - 1] as any
          // A batch ending in a transaction waits a moment for the rest of it.
          if (last.txnNumber !== undefined && Date.now() - batchStarted < BATCH_MS + TXN_SETTLE_MS) continue
          await flush(batch)
          batch = []
        }
        if (batch.length) continue
        readTo = stream.resumeToken
        // Read past its last failure with nothing to journal: what it failed at is over (#1681).
        const reached = failing ? tokenDate(readTo) : null
        if (failing && reached && reached > failing.at) {
          await db.collection<any>(ENGINE).updateOne({ _id: ENGINE_ID, holder: me }, { $unset: { failing: '' } })
          failing = undefined
        }
      }
      if (batch.length && !o.signal?.aborted) await flush(batch)
      if (!restart) return
    } catch (e: any) {
      // Asked to stop: the closed stream is the stop, not a failure.
      if (o.signal?.aborted) return
      if (e instanceof LeaseLostError || !isHistoryLost(e)) throw e
      await historyLost(db, me, `${e?.codeName ?? e?.code ?? ''} ${e?.message ?? e}`.trim())
    } finally {
      o.signal?.removeEventListener('abort', close)
      await stream.close().catch(() => {})
    }
    // A new stream from now. The tick journals every document again, after it: a write during that is in the stream, and
    // the lease is renewed meanwhile. ⚠ Never here: a stop in the middle left the orgs unseeded for good (#1681).
    await establishToken(db, me)
  }
}
