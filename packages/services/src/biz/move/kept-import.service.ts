/**
 * What a re-seed kept, brought into the books on the server (FR-20.71, FR-20.51; plan step P3-7g).
 *
 * A re-seed replaces the org's data here with lgrai.app's copy, and keeps everything this server held
 * before it, for good, under the org's tree (`docs/reseed/<move>.ndjson.zst`). What the copy lacked is
 * only in that file: work this server did after its database went back, which lgrai.app never got.
 * Issued sales among it are legal records: a till printed them, a customer holds them. They must
 * not vanish. An org's admin asks once, on the server's status page, and the tick brings them in by
 * the fenced import's rules (`fenced-import.service.ts`):
 *
 * - **Brought in**, each with `importedFrom {kind: 'reseed_kept', moveId, …}`:
 *   - every issued sale only in the kept copy, kept as it was and booked here as it would have been:
 *     its stock (below zero if need be), its journal entry, its payments' entries;
 *   - the till sessions they name;
 *   - stock movements of their own that moved stock (a delivery, a transfer, a write-off);
 *   - the contacts, products, product categories and stores these name, when they are only in the
 *     kept copy. ⚠ Only those named. Nothing in the app hard-deletes them, so one that is named is new
 *     work. One that nothing names could also be one a raw script deleted, and it is listed instead.
 * - **Left for a person**, each with why:
 *   - a sale whose number the copy gave to another document (resolved by a credit note and a
 *     re-issue, never here);
 *   - a draft, which can be deleted, so it may have been;
 *   - everything else only in the kept copy, counted by kind.
 * - **Never overwritten**: what the copy holds is the org's now. A document in both is not touched.
 *
 * Resumable: one row per document (`fenced_import_items`, the re-seed's id as its run), and every booking
 * checks what it would create first. Kept on the server (`NodeState` `kept-import:<moveId>`).
 */
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { mongo } from 'mongoose'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { FencedImportItem, NodeState } from 'db/models'
import { assertHomeIsHere, HomeElsewhereError, thisNode } from 'db/home/home'
import { countWork } from '../../background/work-in-flight.js'
import { errorWords } from '../duplicate-words.js'
import { logger } from '../../logger/logger.js'
import { pieceOfRun, ServerStopsError } from '../../scheduler/registry.js'
import { recordAuditEntry } from '../audit-log.service.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { readNodeToken } from '../relay/outbox-worker.js'
import { linkedFull } from '../replication/engine.js'
import { ISSUED_SALE_FIELDS, issuedSale } from '../replication/issued-sales.js'
import { BSON } from '../replication/pages.js'
import { finishRun, importMovement, importPlain, importSale, importSession, isListedByItsDocument, keyOf, noteListedMovements, record, type Ctx, type Outcome } from './fenced-import.service.js'
import { FOR_A_PERSON, tallyOf } from './fenced-judge.js'
import { KEPT_NAMED, type KeptSalesPage } from './kept-sales.service.js'
import { readMoveBundle } from './move-bundle.js'
import { MoveError } from './move.service.js'
import { SALE_IDS_MAX } from './sale-ids.js'

type ObjectId = mongo.ObjectId
type Doc = Record<string, any>

/** How long one run holds an import before another tick may take it over (a crash). */
export const KEPT_LEASE_MS = 10 * 60_000
/** The documents a person is shown per kind; the rest are counted. */
const LISTED_MAX = 500

/** What a kept sale or movement may name, imported when only the kept copy has it. */
const NAMED = ['productcategories', 'warehouses', 'contacts', 'products']
/** Read from the kept copy into memory when only it has them: the import's candidates. */
const CANDIDATES = new Set([...NAMED, 'possessions', 'invoices', 'stockmovements'])
/** A movement that moved stock on the site: `confirmMovement` leaves `completed`, older ones say `confirmed`. */
const APPLIED = new Set(['completed', 'confirmed'])
const ID_BATCH = 1000

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v)) as unknown as ObjectId
const db = () => mongoose.connection.db as any
const stateKey = (moveId: string) => `kept-import:${moveId}`
const keptDir = (orgId: string) => join(config.upload.dir, orgId, 'docs', 'reseed')
const keptFile = (orgId: string, moveId: string) => join(keptDir(orgId), `${moveId}.ndjson.zst`)
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/.test(v)

export interface KeptImportState {
  orgId: string
  /** Where the kept sales come from: absent, a re-seed's kept file; `cloud`, lgrai.app's copy, asked page by page (B41). */
  source?: 'cloud'
  /** `ended`: stopped for good before it finished, and never tried again; `code` and `error` say why. */
  state: 'requested' | 'running' | 'done' | 'ended'
  requestedBy: string
  requestedAt: Date
  startedAt?: Date
  /** A run over lgrai.app's copy: when lgrai.app first answered a page of it. A run it has answered never ends as `cloud_too_old`. */
  answeredAt?: Date
  doneAt?: Date
  endedAt?: Date
  /** Why an ended run ended: `cloud_too_old`, lgrai.app has no route for its kept sales yet. */
  code?: 'cloud_too_old'
  leaseUntil?: Date | null
  counts?: Record<string, number>
  /** Only in the kept copy and not brought in, by kind: what a person looks at in the file. */
  keptOnly?: Record<string, number>
  error?: string
}

async function stateOf(moveId: string): Promise<KeptImportState | null> {
  const row: any = await NodeState.findById(stateKey(moveId)).lean()
  return row?.value?.state ? (row.value as KeptImportState) : null
}

/** What a run did not bring in, and what it brought in and a person still has to look at, as a person is shown it: the first LISTED_MAX rows by kind and key. */
async function leftOf(runId: string) {
  const rows = await FencedImportItem.find({ exportId: oid(runId), $or: [{ outcome: { $ne: 'imported' } }, FOR_A_PERSON] }, { coll: 1, docKey: 1, outcome: 1, reason: 1, detail: 1, number: 1 })
    .sort({ coll: 1, docKey: 1 })
    .limit(LISTED_MAX)
    .lean<Array<{ coll: string; docKey: string; outcome: string; reason?: string | null; detail?: string | null; number?: string | null }>>()
  return rows.map(l => ({ coll: l.coll, docKey: l.docKey, outcome: l.outcome, reason: l.reason ?? null, detail: l.detail ?? null, number: l.number ?? null }))
}

/** The re-seeds of this org whose kept copy is on this server, newest first, with what they kept and their import. */
export async function keptOf(orgId: string) {
  if (!isId(orgId)) return []
  let names: string[] = []
  try {
    names = await readdir(keptDir(orgId))
  } catch {
    return []
  }
  const out: any[] = []
  for (const name of names) {
    const m = /^([0-9a-f]{24})\.ndjson\.zst$/.exec(name)
    if (!m) continue
    const moveId = m[1]
    const phase: any = (await NodeState.findById(`move:${moveId}`).lean())?.value ?? null
    const st = await stateOf(moveId)
    out.push({
      moveId,
      at: phase?.at ?? null,
      // Only a re-seed that finished replaced the data; an aborted one put back what it held.
      done: phase?.phase === 'active',
      kept: phase?.kept ? { documents: phase.kept.documents ?? 0, onlyThere: phase.kept.onlyThere ?? 0, sales: phase.kept.sales ?? 0, salesNumbers: phase.kept.salesNumbers ?? [] } : null,
      import: st ? { state: st.state, requestedAt: st.requestedAt, doneAt: st.doneAt ?? null, counts: st.counts ?? null, tally: st.counts ? tallyOf(st.counts) : null, keptOnly: st.keptOnly ?? null, error: st.error ?? null } : null,
      left: st ? await leftOf(moveId) : [],
    })
  }
  return out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
}

/** An org's admin asks, once, for a finished re-seed's kept sales to be brought into the books here. */
export async function requestKeptImport(orgId: string, moveId: string, by: { id: string; operatorCode?: string }) {
  if (!isId(orgId) || !isId(moveId) || !existsSync(keptFile(orgId, moveId))) throw new MoveError(404, 'not_found', 'No such kept copy here.')
  const phase: any = (await NodeState.findById(`move:${moveId}`).lean())?.value ?? null
  if (phase?.phase !== 'active') throw new MoveError(409, 'not_reseeded', 'Only a finished re-seed replaced the data; this one holds nothing to bring in.')
  await assertHomeIsHere(orgId, { fresh: true })
  const now = new Date()
  const value: KeptImportState = { orgId, state: 'requested', requestedBy: by.id, requestedAt: now }
  try {
    await NodeState.create({ _id: stateKey(moveId), value } as any)
  } catch (e: any) {
    if (e?.code === 11000) throw new MoveError(409, 'already_imported', 'This kept copy\'s import was already asked for.')
    throw e
  }
  await recordAuditEntry({ orgId, userId: by.id, operatorCode: by.operatorCode, action: 'import', module: 'admin', entityType: 'org_move', entityId: moveId, entityName: 'kept by the re-seed', changes: [{ field: 'import', oldValue: null, newValue: 'requested' }] })
  return value
}

/**
 * B41: a run that asks lgrai.app for the issued sales its copy of the org kept and this server lacks, and
 * brings them into the books here, at the next tick (`runCloudKept`). Each run has an id of its own, because
 * a later reconcile may keep more. This only queues the run: who may ask for one, and when, is the caller's.
 */
export async function queueCloudKeptRun(orgId: string, by: { id: string }): Promise<KeptImportState & { runId: string }> {
  if (!isId(orgId)) throw new MoveError(404, 'not_found', 'No such organization here.')
  const runId = String(new mongoose.Types.ObjectId())
  const value: KeptImportState = { orgId, source: 'cloud', state: 'requested', requestedBy: by.id, requestedAt: new Date() }
  // The id is new, so this only ever inserts.
  await NodeState.updateOne({ _id: stateKey(runId) }, { $setOnInsert: { value } }, { upsert: true })
  return { runId, ...value }
}

/** A cloud run in one of these states is live: the tick still picks it. */
const LIVE = ['requested', 'running']

/** The cloud run's row under `runId`, inserted only: true when this call made it. */
async function insertCloudRun(runId: string, value: KeptImportState): Promise<boolean> {
  try {
    return (await NodeState.updateOne({ _id: stateKey(runId) }, { $setOnInsert: { value } }, { upsert: true })).upsertedCount > 0
  } catch (e) {
    if ((e as { code?: unknown })?.code === 11000) return false
    throw e
  }
}

/**
 * B41: an org's admin asks for a run of the sales lgrai.app's copy kept, on the server the org lives on, linked at
 * Full, while no cloud run of the org is live. A run that is done or ended does not stop a new one, because a later
 * reconcile may keep more.
 *
 * One run, however many ask at once. The org's marker (`kept-cloud:<orgId>`) names the id of the run it handed
 * out and moves only by one insert or a compare-and-set, so two asks never hold two ids; the run is then inserted
 * under that id, and only the ask whose insert made it is answered. A marker whose run was never written (an ask
 * stopped between the two writes) is taken over by the next ask, which writes that run; one whose run is final
 * moves to a fresh id.
 */
export async function requestCloudKeptImport(orgId: string, by: { id: string; operatorCode?: string }): Promise<KeptImportState & { runId: string }> {
  if (!isId(orgId)) throw new MoveError(404, 'not_found', 'No such organization here.')
  try {
    await assertHomeIsHere(orgId, { fresh: true })
  } catch (e) {
    if (e instanceof HomeElsewhereError) throw new MoveError(409, e.code, e.message)
    throw e
  }
  if (!linkedFull()) throw new MoveError(409, 'not_full', 'This server is not linked at Full: lgrai.app keeps no copy of its data.')
  const busy = () => new MoveError(409, 'already_running', 'A run of the sales lgrai.app\'s copy kept is already asked for.')
  if (await NodeState.exists({ _id: { $regex: '^kept-import:' }, 'value.orgId': orgId, 'value.source': 'cloud', 'value.state': { $in: LIVE } })) throw busy()
  const key = `kept-cloud:${orgId}`
  const held = (await NodeState.findById(key).lean()) as { value?: { runId?: string | null } } | null
  const prior = held?.value?.runId ?? null
  const priorState = prior ? await stateOf(prior) : null
  let runId = prior ?? ''
  if (!prior || priorState) {
    if (priorState && LIVE.includes(priorState.state)) throw busy()
    runId = String(new mongoose.Types.ObjectId())
    const marker = { orgId, runId, at: new Date() }
    if (held) {
      if (!(await NodeState.updateOne({ _id: key, 'value.runId': prior }, { $set: { value: marker } })).modifiedCount) throw busy()
    } else {
      try {
        if (!(await NodeState.updateOne({ _id: key }, { $setOnInsert: { value: marker } }, { upsert: true })).upsertedCount) throw busy()
      } catch (e) {
        if ((e as { code?: unknown })?.code === 11000) throw busy()
        throw e
      }
    }
  }
  const value: KeptImportState = { orgId, source: 'cloud', state: 'requested', requestedBy: by.id, requestedAt: new Date() }
  if (!(await insertCloudRun(runId, value))) throw busy()
  await recordAuditEntry({ orgId, userId: by.id, operatorCode: by.operatorCode, action: 'import', module: 'admin', entityType: 'kept_sales', entityId: runId, entityName: 'kept by lgrai.app\'s copy', changes: [{ field: 'import', oldValue: null, newValue: 'requested' }] })
  return { runId, ...value }
}

/** How many of an org's cloud runs a person is shown. */
const CLOUD_LISTED_MAX = 10

/**
 * B41: the org's runs of the sales lgrai.app's copy kept, newest first, at most CLOUD_LISTED_MAX, each with what it
 * brought in (`counts`) and the rows it did not, shown as a kept file's rows are.
 */
export async function cloudKeptOf(orgId: string) {
  if (!isId(orgId)) return []
  const runs = await NodeState.find({ _id: { $regex: '^kept-import:' }, 'value.orgId': orgId, 'value.source': 'cloud' })
    .sort({ 'value.requestedAt': -1, _id: -1 })
    .limit(CLOUD_LISTED_MAX)
    .lean<Array<{ _id: string; value: KeptImportState }>>()
  return Promise.all(runs.map(async ({ _id, value: st }) => {
    const runId = _id.slice('kept-import:'.length)
    return {
      runId,
      state: st.state,
      requestedAt: st.requestedAt,
      doneAt: st.doneAt ?? null,
      endedAt: st.endedAt ?? null,
      counts: st.counts ?? null,
      tally: st.counts ? tallyOf(st.counts) : null,
      error: st.error ?? null,
      code: st.code ?? null,
      left: await leftOf(runId),
    }
  }))
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────

/**
 * The ids among `ids` this org's data holds now, in `coll`. One this run brought in on an earlier pass
 * is not counted as held: it stays a candidate, so a run cut short finishes it and records it.
 */
async function presentNow(coll: string, ids: unknown[], moveId: string): Promise<Set<string>> {
  const out = new Set<string>()
  for (let i = 0; i < ids.length; i += ID_BATCH) {
    const rows: any[] = await db().collection(coll).find({ _id: { $in: ids.slice(i, i + ID_BATCH) } }, { projection: { _id: 1, importedFrom: 1 } }).toArray()
    for (const r of rows) {
      const ours = r.importedFrom?.kind === 'reseed_kept' && String(r.importedFrom.moveId) === moveId
      if (!ours) out.add(keyOf(r._id))
    }
  }
  return out
}

/** What only the kept copy holds: the candidates, whole, and the rest counted by kind. */
async function onlyInKept(path: string, moveId: string): Promise<{ docs: Map<string, Map<string, Doc>>; counts: Record<string, number>; listed: Set<string> }> {
  const docs = new Map<string, Map<string, Doc>>()
  const counts: Record<string, number> = {}
  // Over the whole kept copy: a bill the copy holds too, or a draft left for a person, moved no stock either.
  const listed = new Set<string>()
  let coll = ''
  let batch: Doc[] = []
  const flush = async () => {
    if (!batch.length) return
    if (coll === 'invoices') for (const d of batch) noteListedMovements(d, listed)
    const here = await presentNow(coll, batch.map(d => d._id), moveId)
    for (const d of batch) {
      if (here.has(keyOf(d._id))) continue
      if (CANDIDATES.has(coll)) {
        if (!docs.has(coll)) docs.set(coll, new Map())
        docs.get(coll)!.set(keyOf(d._id), d)
      } else {
        counts[coll] = (counts[coll] ?? 0) + 1
      }
    }
    batch = []
  }
  const it = readMoveBundle(path)
  for (;;) {
    const r = await it.next()
    if (r.done) break
    if (r.value.kind !== 'doc') continue
    if (r.value.coll !== coll || batch.length >= ID_BATCH) {
      await flush()
      coll = r.value.coll
    }
    batch.push(r.value.doc)
  }
  await flush()
  return { docs, counts, listed }
}

/** The ids a kept sale or movement names, by kind, among what may be imported with it. */
function named(doc: Doc, into: Map<string, Set<string>>): void {
  const add = (coll: string, id: unknown) => {
    if (id === undefined || id === null) return
    if (!into.has(coll)) into.set(coll, new Set())
    into.get(coll)!.add(keyOf(id))
  }
  add('contacts', doc.contactId)
  add('warehouses', doc.fromWarehouseId)
  add('warehouses', doc.toWarehouseId)
  add('warehouses', doc.warehouseId)
  add('warehouses', doc.register?.warehouseId)
  for (const l of doc.lines ?? []) {
    add('products', l?.productId)
    add('warehouses', l?.warehouseId)
  }
}

/** A run over one kept copy, whole: resumable, since every document done has its row. */
async function runKept(moveId: string, st: KeptImportState): Promise<{ counts: Record<string, number>; keptOnly: Record<string, number> }> {
  const orgId = st.orgId
  // ⚠ The writes below are raw: they hold only while the org is written HERE.
  await assertHomeIsHere(orgId, { fresh: true })
  const runId = oid(moveId)
  const ctx: Ctx = { orgId, org: oid(orgId), runId, source: { kind: 'reseed_kept', moveId: runId, nodeId: thisNode() }, by: st.requestedBy, at: new Date() }
  const handle = await onceEach(ctx)
  const { docs, counts: others, listed } = await onlyInKept(keptFile(orgId, moveId), moveId)
  const only = (coll: string) => docs.get(coll) ?? new Map<string, Doc>()
  const keptOnly: Record<string, number> = { ...others }

  // What is brought in: the issued sales, their sessions, the movements that moved stock, and what they name.
  const sales = [...only('invoices').values()].filter(d => d.status !== 'draft')
  const movements = [...only('stockmovements').values()].filter(d => (!d.invoiceId || isListedByItsDocument(d, listed)) && APPLIED.has(String(d.status)))
  const wanted = new Map<string, Set<string>>()
  for (const d of [...sales, ...movements]) named(d, wanted)
  // A product brought in brings its category.
  for (const key of wanted.get('products') ?? []) {
    const p = only('products').get(key)
    if (p?.categoryId) {
      if (!wanted.has('productcategories')) wanted.set('productcategories', new Set())
      wanted.get('productcategories')!.add(keyOf(p.categoryId))
    }
  }
  for (const coll of NAMED) {
    for (const [key, doc] of only(coll)) {
      if (wanted.get(coll)?.has(key)) await handle(coll, key, () => importPlain(ctx, coll, doc))
      else keptOnly[coll] = (keptOnly[coll] ?? 0) + 1
    }
  }
  const sessions = new Set(sales.map(d => (d.register?.sessionId ? keyOf(d.register.sessionId) : '')).filter(Boolean))
  for (const [key, doc] of only('possessions')) {
    if (sessions.has(key)) await handle('possessions', key, () => importSession(ctx, doc))
    else keptOnly.possessions = (keptOnly.possessions ?? 0) + 1
  }
  for (const doc of sales) {
    await handle('invoices', keyOf(doc._id), () => importSale(ctx, doc), doc.register?.sessionId ? keyOf(doc.register.sessionId) : undefined)
  }
  // A draft can be deleted, so it may have been: a person decides, by its number.
  for (const doc of only('invoices').values()) {
    if (doc.status !== 'draft') continue
    await handle('invoices', keyOf(doc._id), async () => ({ outcome: 'skipped', reason: 'kept_draft', detail: 'a draft only in the kept copy', ...(doc.invoiceNumber ? { number: String(doc.invoiceNumber) } : {}) }))
  }
  for (const doc of movements) await handle('stockmovements', keyOf(doc._id), () => importMovement(ctx, doc, listed))
  for (const doc of only('stockmovements').values()) {
    // Made by a sale: the sale's import books its stock again.
    if (doc.invoiceId || APPLIED.has(String(doc.status))) continue
    await handle('stockmovements', keyOf(doc._id), async () => ({ outcome: 'skipped', reason: 'kept_draft', detail: 'a movement that moved nothing on the site', ...(doc.movementNumber ? { number: String(doc.movementNumber) } : {}) }))
  }
  const counts = await pieceOfRun('kept', () => finishRun(orgId, runId, st.requestedBy))
  return { counts, keptOnly }
}

/** Runs each document of a run once: one with a row of the run was done on an earlier tick, or before a crash. */
async function onceEach(ctx: Ctx) {
  const done = new Set(((await FencedImportItem.find({ exportId: ctx.runId }, { coll: 1, docKey: 1 }).lean()) as any[]).map(i => `${i.coll}|${i.docKey}`))
  return async (coll: string, docKey: string, run: () => Promise<Outcome>, sessionKey?: string): Promise<void> => {
    if (done.has(`${coll}|${docKey}`)) return
    await pieceOfRun('kept', async () => record(ctx, coll, docKey, await run(), sessionKey))
    done.add(`${coll}|${docKey}`)
  }
}

// ── The second source: lgrai.app's copy (B41) ────────────────────────────────────────────────

/** The route that answers, page by page, the issued sales lgrai.app's copy holds and this server lacks. */
const KEPT_SALES_ROUTE = '/api/node/v1/reconcile/kept-sales'
/** A page is at most about 4 MiB: time enough for one on a slow line. */
const KEPT_SALES_TIMEOUT_MS = 60_000
/** A run asks for invoices only: a till transaction has no booking rule of its own here yet. */
const CLOUD_COLL = 'invoices'

/** lgrai.app is older than the route: asking again cannot help until it is updated, so the run ends. */
class CloudTooOld extends Error {
  readonly code = 'cloud_too_old' as const
  constructor() {
    super('lgrai.app has no route for the sales its copy kept: it is older than this server, and lgrai.app must be updated first. Then ask for a new run.')
  }
}

/** The code a refusal of the route carries (`{ code: 'not_found', message }`), or null when `text` carries none. */
function routeCode(text: string): string | null {
  try {
    const code = JSON.parse(text)?.code
    return typeof code === 'string' && /^[a-z]+(_[a-z]+)*$/.test(code) ? code : null
  } catch {
    // No JSON at all: a page that is not the route's.
    return null
  }
}

const ofThisRun = (from: any, runId: ObjectId) => from?.kind === 'cloud_kept' && String(from.runId) === String(runId)

/**
 * This server's issued sales of `CLOUD_COLL` above `after`, ascending, as the route takes them: at most
 * `SALE_IDS_MAX`, with `through`, the last of them, when there are more. What this run brought in is left out:
 * lgrai.app then answers it again, so a run cut short between a sale's insert and its booking finishes it.
 */
async function ownIssuedSales(org: ObjectId, runId: ObjectId, after?: string): Promise<{ ids: string[]; through?: string }> {
  const ids: string[] = []
  const filter = { orgId: org, _id: { $type: 'objectId', ...(after ? { $gt: oid(after) } : {}) } }
  const projection = { ...ISSUED_SALE_FIELDS[CLOUD_COLL], 'importedFrom.kind': 1, 'importedFrom.runId': 1 }
  for await (const doc of db().collection(CLOUD_COLL).find(filter, { projection, sort: { _id: 1 } })) {
    if (issuedSale(CLOUD_COLL, doc) === null || ofThisRun(doc.importedFrom, runId)) continue
    if (ids.length === SALE_IDS_MAX) return { ids, through: ids[ids.length - 1] }
    ids.push(String(doc._id))
  }
  return { ids }
}

/** One page of the route, read as it is sent (canonical EJSON), so that every value keeps its BSON type. */
async function askKeptSales(fetchImpl: typeof fetch, ask: Record<string, unknown>): Promise<KeptSalesPage> {
  const token = readNodeToken()
  if (!token) throw new Error('This server holds no token for lgrai.app: it is not linked.')
  const res = await fetchWithTimeout(
    new URL(KEPT_SALES_ROUTE, token.server),
    { method: 'POST', headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' }, body: JSON.stringify(ask) },
    { timeoutMs: KEPT_SALES_TIMEOUT_MS, fetchImpl },
  )
  const text = await res.text()
  // An earlier release of lgrai.app has no such route: its 404 is the API's own (`{ message: 'Not found' }`), with
  // no code of the route's. A 404 with one (`not_found`) is a refusal of the route, and waits like every other failure.
  if (res.status === 404 && !routeCode(text)) throw new CloudTooOld()
  if (!res.ok) throw new Error(`lgrai.app answered ${res.status} when asked for its kept sales: ${text.slice(0, 500)}`)
  const page = BSON.EJSON.parse(text, { relaxed: false }) as KeptSalesPage
  if (page?.coll !== CLOUD_COLL || !Array.isArray(page.sales) || (page.next !== null && !isId(page.next))) throw new Error('lgrai.app answered something that is no page of its kept sales.')
  return page
}

/** A sale of a page. One this server holds, in any state, is left exactly as it is, and listed under a name of its own. */
async function keptSale(ctx: Ctx, sale: Doc): Promise<Outcome> {
  const number = sale.invoiceNumber ? { number: String(sale.invoiceNumber) } : {}
  if (String(sale.orgId) !== ctx.orgId) return { outcome: 'skipped', reason: 'not_this_org', detail: 'lgrai.app answered a sale of another organization', ...number }
  const there: any = await db().collection(CLOUD_COLL).findOne({ _id: sale._id }, { projection: { importedFrom: 1, status: 1, invoiceNumber: 1 } })
  if (there && !ofThisRun(there.importedFrom, ctx.runId)) {
    return { outcome: 'skipped', reason: 'held_here', detail: `this server holds it, ${String(there.status)}, as ${String(there.invoiceNumber ?? 'a document with no number')}: it stays as it is`, ...number }
  }
  return importSale(ctx, sale)
}

/** A run over lgrai.app's kept sales, whole: resumable, since every document done has its row. */
async function runCloudKept(key: string, st: KeptImportState, fetchImpl: typeof fetch): Promise<{ counts: Record<string, number>; keptOnly: Record<string, number> }> {
  const orgId = st.orgId
  // ⚠ The writes below are raw: they hold only while the org is written HERE. lgrai.app keeps a copy
  // of the org's data only at Full, so below it there is nothing to ask for, and it is not asked.
  await assertHomeIsHere(orgId, { fresh: true })
  if (!linkedFull()) throw new Error('This server is not linked at Full: lgrai.app keeps no copy of its data.')
  const runId = oid(key)
  const org = oid(orgId)
  const ctx: Ctx = { orgId, org, runId, source: { kind: 'cloud_kept', runId, nodeId: thisNode() }, by: st.requestedBy, at: new Date() }
  const handle = await onceEach(ctx)
  // Once lgrai.app has answered this run, a 404 with no code of the route's does not end it: a sale an earlier round
  // brought in may still wait for its booking, which a later round gives it. The run waits for the next round instead.
  let answered = Boolean(st.answeredAt)
  let after: string | undefined
  for (;;) {
    const { ids, through } = await ownIssuedSales(org, runId, after)
    const page = await askKeptSales(fetchImpl, { orgId, coll: CLOUD_COLL, ids, ...(after ? { after } : {}), ...(through ? { through } : {}) }).catch((e: unknown) => {
      if (answered && e instanceof CloudTooOld) throw new Error('lgrai.app answered this run before and now has no route for its kept sales: the run is asked again at the next round.')
      throw e
    })
    // On record before anything of the first page comes in, so that a round cut short after this point is on record too.
    if (!answered) {
      await NodeState.updateOne({ _id: stateKey(key) }, { $set: { 'value.answeredAt': new Date() } })
      answered = true
    }
    // What the page's sales name first, as the file's import does; a document this server holds stays as it is.
    for (const coll of KEPT_NAMED) {
      for (const doc of page.named?.[coll] ?? []) {
        if (String(doc.orgId) !== orgId || (await db().collection(coll).findOne({ _id: doc._id }, { projection: { _id: 1 } }))) continue
        await handle(coll, keyOf(doc._id), () => (coll === 'possessions' ? importSession(ctx, doc) : importPlain(ctx, coll, doc)))
      }
    }
    for (const sale of page.sales) {
      await handle(CLOUD_COLL, keyOf(sale._id), () => keptSale(ctx, sale), sale.register?.sessionId ? keyOf(sale.register.sessionId) : undefined)
    }
    // The rest of the range comes after the last sale answered; past the range, the next range starts.
    const next = page.next ?? through
    if (!next) break
    if (after !== undefined && next <= after) throw new Error('lgrai.app answered a page that does not move on.')
    after = next
  }
  return { counts: await pieceOfRun('kept', () => finishRun(orgId, runId, st.requestedBy)), keptOnly: {} }
}

let running = false

/** The server's tick: one requested kept import, run whole, under a lease. `fetchImpl` reaches lgrai.app for a run of its kept sales. */
export async function keptImportTick(now = new Date(), fetchImpl: typeof fetch = fetch): Promise<number> {
  if (running) return 0
  running = true
  try {
    const row: any = await NodeState.findOneAndUpdate(
      {
        _id: { $regex: '^kept-import:' },
        'value.state': { $in: ['requested', 'running'] },
        $or: [{ 'value.leaseUntil': { $exists: false } }, { 'value.leaseUntil': null }, { 'value.leaseUntil': { $lt: now } }],
      },
      { $set: { 'value.state': 'running', 'value.leaseUntil': new Date(now.getTime() + KEPT_LEASE_MS) }, $min: { 'value.startedAt': now } },
      { new: true },
    ).lean()
    if (!row) return 0
    // The re-seed's id for a run over its kept file; the run's own id for one over lgrai.app's copy.
    const moveId = String(row._id).slice('kept-import:'.length)
    const st = row.value as KeptImportState
    const cloud = st.source === 'cloud'
    try {
      const { counts, keptOnly } = cloud ? await runCloudKept(moveId, st, fetchImpl) : await runKept(moveId, st)
      await NodeState.updateOne({ _id: row._id }, { $set: { 'value.state': 'done', 'value.doneAt': new Date(), 'value.counts': counts, 'value.keptOnly': keptOnly, 'value.leaseUntil': null }, $unset: { 'value.error': '' } })
      await recordAuditEntry({
        orgId: st.orgId, userId: st.requestedBy, action: 'import', module: 'admin', entityType: cloud ? 'kept_sales' : 'org_move', entityId: moveId, entityName: cloud ? 'kept by lgrai.app\'s copy' : 'kept by the re-seed',
        changes: Object.entries(counts).map(([field, n]) => ({ field, oldValue: null, newValue: n })),
      })
      logger.warn({ orgId: st.orgId, moveId, source: cloud ? 'cloud' : 'reseed', counts, keptOnly }, 'Kept import: what was kept is in the books here, the rest listed for a person')
      return 1
    } catch (e: any) {
      if (e instanceof ServerStopsError) {
        // Let go of at once: the next process goes on with it, past every document that has its row.
        await countWork('import', 'kept', () => NodeState.updateOne({ _id: row._id }, { $set: { 'value.leaseUntil': null } }))
        logger.info({ orgId: st.orgId, moveId }, 'Kept import: this server stops; the next one goes on with it')
        return 0
      }
      if (e instanceof CloudTooOld) {
        // Not waited for: the run ends, out of the tick's reach, and its state says what a person does first.
        logger.warn({ orgId: st.orgId, moveId, code: e.code }, 'Kept import: lgrai.app is too old to answer; the run ends')
        await NodeState.updateOne({ _id: row._id }, { $set: { 'value.state': 'ended', 'value.endedAt': new Date(), 'value.code': e.code, 'value.error': e.message, 'value.leaseUntil': null } })
        return 0
      }
      logger.error({ orgId: st.orgId, moveId, err: e?.message ?? String(e) }, 'Kept import: the run failed; it goes on at the next tick')
      await NodeState.updateOne({ _id: row._id }, { $set: { 'value.error': errorWords(e).slice(0, 2000), 'value.leaseUntil': null } })
      return 0
    }
  } finally {
    running = false
  }
}

/** Tests only. */
export const _keptFile = keptFile
