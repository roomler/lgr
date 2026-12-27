/**
 * A master taking an org from lgrai.app (FR-20.79 steps 3–6, plan step P3-6a): its side of the move.
 *
 * Every 10 s on a registered master, it asks global for its moves (`GET /api/node/v1/moves`, the node
 * token the supervisor keeps, out through the supervisor's egress) and does what each one's state asks:
 * - **`copying`**: the org's home here becomes `frozen` at the move's new epoch, so nothing else writes
 *   it; the copy and the files are downloaded and checked against their sha256, imported into an
 *   EMPTY org (raw writes, type-exact) with the org's people and their local credentials, and the
 *   digests of what is now in the database sent back.
 * - **`done`**: the home here becomes `active` at that epoch, and the arrival goes into the org's
 *   audit trail. Its changes are captured from before that (`arriveOrg`), its documents are journaled at the
 *   capture's next tick, and its pages flow to the mirror from the start of a new chain.
 * - **`aborted`**: what it imported is removed, and the home record with it. ⚠ Only for the org this
 *   worker itself froze for that move: it never touches an org that was home here before, and of
 *   the people only those it added, once no other membership here points at them.
 *
 * Each move's progress is kept in `node_state` (`move:<id>`), so a restart picks it up where it was.
 *
 * **A move back to lgrai.app** (FR-20.80, plan step P3-6c, `kind: 'to_global'`) is this server's to
 * freeze and leave, never to copy:
 * - **Asked**: refused (`failed`) while a till session is open, a fiscal command prints or a job runs;
 *   otherwise the move goes into the org's audit trail (here, its home) and the org freezes here
 *   (`OrgHome.state: 'freezing'`: the home gate and the write guard refuse its writes, its pages and
 *   files still go).
 * - **Frozen** for twice the home cache's lifetime plus a capture's round, so every write is
 *   journaled: the journal head goes to global (`drained`), again on every tick, and this server's
 *   digests of the org once global asks for them (`need: 'digests'`, at most once a minute), and with
 *   them the ids of its issued sales in the collections that differ when it asks for those (`need: 'sales'`).
 * - **Done**: the org's home here becomes lgrai.app, at the move's epoch. This server keeps a
 *   read-only copy, and the cloud re-points global signed for the org's desktops (FR-20.82): each
 *   desktop that connects here is handed its own, and follows the org back.
 * - **Aborted**: unfrozen, the org stays home here.
 *
 * **A re-seed** (FR-20.71, plan step P3-7, `kind: 'reseed'`) replaces this server's copy of an org it
 * stays the home of with lgrai.app's, once its database went back underneath the mirror:
 * - **Asked**: refused unless `repl_orgs.wentBack` says this database went back (whatever global's
 *   preflight said), and while a till, a print or a job runs; otherwise the org freezes here and its
 *   page chain is cleared, so nothing continues the old history.
 * - **Frozen** for twice the home cache's lifetime: everything the org holds is KEPT, once, for good
 *   (`docs/reseed/<move>.ndjson.zst`; what this server wrote that lgrai.app never received exists only
 *   there), with what of it the copy lacks; then the org's documents go and the copy's come in, with
 *   its files, and the digests go to global. A failed round is tried again; the org stays frozen.
 * - **Done**: unfrozen, the went-back record cleared and the mark reset, the re-seed in the org's
 *   trail. Legal numbering stays locked until a person records the last numbers here.
 * - **Aborted**: what was replaced is put back from the kept copy first, then the org is unfrozen.
 */
import { dirname, join } from 'node:path'
import { mkdir, open, readdir, rm } from 'node:fs/promises'
import type { mongo } from 'mongoose'
import { config, nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { BackgroundTask, Identity, LocalCredential, NodeState, OrgHome, POSSession, ReplOrg, User } from 'db/models'
import { HOME_CACHE_MS, forgetHome, thisNode } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { recordAuditEntry } from '../audit-log.service.js'
import { leaveTheRest, neverCut } from '../../scheduler/run-signal.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { readNodeToken, type NodeToken } from '../relay/outbox-worker.js'
import { KEEPING_FILE, restoreFilesSidecar } from '../backup/backup-files.service.js'
import { forgetFeedCursors } from '../identity/identity-feed.service.js'
import { applyCredentialChanges } from '../identity/onprem-credentials.service.js'
import { masterSealKey } from '../node/node-seal-key.js'
import { discardMoveImport, fileSha256, importMoveBundle, moveCollections, orgHasData, readMoveBundle, writeMoveBundle, type Digests } from './move-bundle.js'
import { idKey } from '../replication/pages.js'
import { arriveOrg, journalLacks } from '../replication/capture.js'
import { captureOn } from '../replication/engine.js'
import { homeDigests } from './home-digest.js'
import { issuedSaleIds } from './sale-ids.js'
import { drainWaitKept } from './drain-wait.js'
import { waitsForOldCopyRemoval } from './old-copy-wait.js'
import { cloudRepointsKept, keepCloudRepoints } from '../desktop/repoint.service.js'
import { FENCED_CHUNK, fencedExportPath, writeFencedExport } from './fenced-export.service.js'
import { resetJournalHwm } from '../home/series-lock.service.js'
import { refusalWords, takeOver } from './take-over.service.js'
// The take-over (B31) lives in its own file; its licence is reached from here as well.
export { writeTakeOverLicence } from './take-over.service.js'

export type ObjectId = mongo.ObjectId

export interface MoveView {
  id: string
  orgId: string
  /** `to_master` (taken here), `to_global` (left from here), `promote` (fenced here) or `reseed` (replaced here); absent from a global older than P3-6c. */
  kind?: string
  state: string
  epochFrom?: number
  epochTo: number
  /** `promote`: the watermark global held when it took the org over; what this server captured above it waits for the export. */
  fenceCutoff?: number
  /** `promote`: the journal epoch the cutoff counts in. */
  fenceJournalEpoch?: number
  startedBy?: string
  bundle?: { sha256: string; bytes: number }
  files?: { sha256: string; bytes: number }
  /** B31: a `to_master` move that takes over the copy this server's confirmed move back left. Absent on a plain move, and from a global older than B31. */
  takeOver?: TakeOver
}

/** B31: what lgrai.app's confirmed move back from this server verified, as the next move here carries it. */
export interface TakeOver {
  moveBackId: string
  /** The move back's `epochTo`: the epoch of the home row it left here. */
  epoch: number
  digests: Digests
  /** `HOME_LINE_VERSION` of the cloud that verified them. */
  lineVersion: number
}

export interface Phase {
  phase: string
  /** The people this move added here: what an abort may remove again. */
  people?: string[]
  /** What the import answers global with, kept until global has it. */
  copy?: { digests: Record<string, { count: number; sha256: string }>; people: number; credentials: number }
  /** B31, a take-over: what lgrai.app sent, carried by each of its phases. */
  takeOver?: TakeOver
  /** B31, a move back (`left`): this server's digests of the copy it left behind, which lgrai.app verified. */
  digests?: Digests
  /** B31, a take-over from `removing` on: when both proofs passed. Only a phase that carries it may remove the old copy. */
  licence?: { at: Date }
  /** B31, a take-over `refused`, `failed` or `discarded`: what it said. */
  reason?: string
  /** #1387, a take-over `failed`: the code its report gives (`failureCode`), said again with each later report. */
  code?: string
  /** B31, a take-over that ended before its licence: its row is still to be given back (and a refusal said). */
  pending?: boolean
  /**
   * K3 (R2b), a plain move: the home row it froze, as it was before (lgrai.app's, active), written before the freeze.
   * A failure or an abort gives the row back so, with a numbering lock on it. Absent: this move made the row.
   */
  rowBefore?: { epoch: number; since?: Date }
  /** K7, a move from `imported` on, when it kept any: the files here whose other bytes lgrai.app's replaced, kept in `folder` (under the org's folder). */
  keptFiles?: { count: number; folder: string }
  /**
   * What the move waits on here. A move back's `draining`: lgrai.app's word. L7, a plain move whose half import could
   * not be removed: since when, and what failed, until a round removes it. #1681, a promotion's `fenced`: since when its
   * export waits for the journal, and what that lacks.
   */
  waiting?: string | { on: 'removal' | 'journal'; since: Date; detail: string }
}

const DOWNLOAD_MS = 30 * 60_000
let running = false

export const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v)) as unknown as ObjectId
export const key = (moveId: string) => `move:${moveId}`

export async function phaseOf(moveId: string): Promise<Phase | null> {
  const row: any = await NodeState.findById(key(moveId)).lean()
  return row?.value?.phase ? (row.value as Phase) : null
}

export async function setPhase(moveId: string, phase: string, extra: Record<string, unknown> = {}) {
  await NodeState.updateOne({ _id: key(moveId) }, { $set: { value: { phase, at: new Date(), ...extra } } }, { upsert: true })
}

/**
 * B31: what a move's phase keeps into every later one, since `setPhase` replaces the whole value: a take-over's what
 * lgrai.app sent and its licence (R1), a plain move's row as it was before (K3).
 */
export const carried = (at: Phase | null): Partial<Phase> => ({
  ...(at?.takeOver && { takeOver: at.takeOver }),
  ...(at?.licence && { licence: at.licence }),
  ...(at?.rowBefore && { rowBefore: at.rowBefore }),
  ...(at?.keptFiles && { keptFiles: at.keptFiles }),
})

type SealKey = NonNullable<Awaited<ReturnType<typeof masterSealKey>>>

type Fetch = typeof fetch

export function caller(token: NodeToken, fetchImpl: Fetch) {
  return (path: string, init: RequestInit = {}, timeoutMs = 30_000) =>
    fetchWithTimeout(new URL(path, token.server), { ...init, headers: { authorization: `Bearer ${token.token}`, ...(init.headers ?? {}) } }, { timeoutMs, fetchImpl })
}
export type Call = ReturnType<typeof caller>

async function download(call: Call, path: string, to: string, want: { sha256: string; bytes: number }) {
  const res = await call(path, {}, DOWNLOAD_MS)
  if (!res.ok) throw new Error(`${path} answered ${res.status}`)
  await Bun.write(to, res)
  const sha = await fileSha256(to)
  if (sha !== want.sha256) throw new Error(`${path} arrived with another sha256 than global's`)
}

/**
 * #1387: the code a failed copy is reported with, when global words it (`move.service.ts#MOVE_FAILURE_CODES`): the
 * import's refusal of personal data (`PersonalDataStaysError`). Its sentence goes as the reason, as every failure's.
 */
export function failureCode(e: unknown): { code?: string } {
  return (e as { code?: unknown } | null)?.code === 'personal_data_stays' ? { code: 'personal_data_stays' } : {}
}

export async function report(call: Call, moveId: string, path: 'copied' | 'failed' | 'drained', body: unknown) {
  const res = await call(`/api/node/v1/moves/${moveId}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`global answered ${res.status} to ${path}`)
  return res.json().catch(() => ({}))
}

/**
 * What a move imported here, removed: the org's documents, the credentials delivered for it, and
 * the people it added that no membership here points at any more.
 */
export async function discardOrg(orgId: ObjectId, people: readonly string[]): Promise<number> {
  const n = await discardMoveImport(mongoose.connection.db as any, orgId)
  await LocalCredential.deleteMany({ forOrgId: orgId, source: 'lgrai' })
  if (people.length) {
    const still = new Set((await User.distinct('identityId', { identityId: { $in: people } })).map(String))
    const gone = people.filter(id => !still.has(id))
    if (gone.length) await Identity.deleteMany({ _id: { $in: gone } })
  }
  return n
}

/** The home row this take-over froze, given back: to what the move back left, or after the licence to lgrai.app's. Never deleted. */
export async function giveRowBack(m: MoveView, T: TakeOver): Promise<void> {
  const orgId = oid(m.orgId)
  await OrgHome.updateOne({ orgId, home: thisNode(), state: 'frozen', epoch: m.epochTo }, { $set: { home: 'global', epoch: T.epoch, state: 'active', since: new Date() } })
  forgetHome(orgId)
}

/**
 * K3 (R2b): the home row a plain move froze, on its failure or abort. A row that was there before the move goes back
 * as it was, with a numbering lock of an earlier tenure on it; only a row this move made is deleted.
 */
async function unfreezePlain(m: MoveView, rowBefore: Phase['rowBefore']): Promise<void> {
  const orgId = oid(m.orgId)
  const frozen = { orgId, home: thisNode(), state: 'frozen', epoch: m.epochTo }
  if (rowBefore) await OrgHome.updateOne(frozen, { $set: { home: 'global', epoch: rowBefore.epoch, state: 'active', since: rowBefore.since ?? new Date() } })
  else await OrgHome.deleteOne(frozen)
  forgetHome(orgId)
}

/**
 * L7 (B31): what a plain move imported here, removed before the move ends or imports again. A removal that fails keeps
 * the move where it is: its row stays frozen for it, nothing is reported as ended, its phase stays, and the next round
 * takes the step up again. What failed is said in the log and in the phase's `waiting`, once a round; null then.
 */
async function removeHalfImport(m: MoveView, orgId: ObjectId, people: readonly string[]): Promise<number | null> {
  try {
    return await discardOrg(orgId, people)
  } catch (e: any) {
    const err = String(e?.message ?? e)
    logger.error({ orgId: m.orgId, moveId: m.id, err }, 'Move: what this move imported here could not be removed; the move waits, and the next round tries again')
    const was = (await phaseOf(m.id))?.waiting
    const since = typeof was === 'object' && was.on === 'removal' ? was.since : new Date()
    const waiting = { on: 'removal', since, detail: `what this move imported here could not be removed: ${err.slice(0, 400)}` }
    await NodeState.updateOne({ _id: key(m.id) }, { $set: { 'value.waiting': waiting } })
    return null
  }
}

/**
 * A take-over that ended before its licence (`pending`: refused or discarded, its row not yet given back). A round
 * that stopped there ends it on the next: the row goes back if it is still frozen for this move, and a refusal is
 * said once to lgrai.app, while it still copies.
 */
export async function finishEnding(call: Call, m: MoveView, at: Phase): Promise<void> {
  await giveRowBack(m, at.takeOver!)
  if (at.phase === 'refused' && m.state === 'copying') await report(call, m.id, 'failed', { reason: at.reason })
  await NodeState.updateOne({ _id: key(m.id) }, { $unset: { 'value.pending': 1 } })
}

/** K9: the shape of an id that names a folder, a file or an address here: 24 hexadecimal characters, never a separator. */
export const isIdShape = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v)

const malformedSaid = new Set<string>()
/**
 * K9: a move of this server (to it, back from it, a re-seed, a promotion and its export) whose id or organization id
 * is not an id. Nothing is read, written or removed by them, nothing is asked of lgrai.app (the move's address there
 * is built from its id), and this server's log says why, once per process. The same move with its ids passes.
 */
function refuseMalformed(m: MoveView): void {
  const said = `${m.id}\n${m.orgId}`
  if (malformedSaid.has(said)) return
  malformedSaid.add(said)
  const why = 'lgrai.app named this move or its organization by something that is not an id'
  logger.warn({ code: 'malformed_id', moveId: String(m.id).slice(0, 80), orgId: String(m.orgId).slice(0, 80) }, `Move: refused here: ${why}: ${refusalWords('malformed_id')}`)
}

export type Paths = { bundle: string; files: string }
/** Built from both ids, which `takeCopy` holds to an id's shape first (K9). */
export function downloadsOf(m: MoveView): Paths {
  const dir = join(config.upload.dir, m.orgId, 'backups', 'moves')
  return { bundle: join(dir, `move-${m.id}.ndjson.zst`), files: join(dir, `move-${m.id}.files.ndjson.zst`) }
}
export async function downloadBoth(call: Call, m: MoveView, paths: Paths): Promise<void> {
  await mkdir(dirname(paths.bundle), { recursive: true })
  await download(call, `/api/node/v1/moves/${m.id}/bundle`, paths.bundle, m.bundle!)
  await download(call, `/api/node/v1/moves/${m.id}/files`, paths.files, m.files!)
}
export const removeDownloads = (paths: Paths) => Promise.all([rm(paths.bundle, { force: true }), rm(paths.files, { force: true })]).catch(() => {})

/**
 * K7: a move's own folder for the files here whose other bytes lgrai.app's replaced, under the org's folder and
 * beside the downloads: outside the upload tree, so neither a backup nor a move back carries it. Built from both ids.
 */
const keptFilesFolder = (m: MoveView) => `backups/moves/move-${m.id}.kept`
/**
 * How many files a folder holds at any depth; none when it is not there. Counted, so a resumed import says them all.
 * K7a: a copy that a stop left under its temporary name at the top is no kept file.
 */
async function filesIn(dir: string, top = true): Promise<number> {
  // No folder: this move kept nothing. A count is never a reason to fail an import that is already in.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => /* nothing to count */ [])
  let n = 0
  for (const e of entries) {
    if (top && e.name === KEEPING_FILE) continue
    n += e.isDirectory() ? await filesIn(join(dir, e.name), false) : e.isFile() ? 1 : 0
  }
  return n
}

/** K7b: what this move's folder keeps, read from it; nothing when it keeps no file, on the plain path and the take-over alike. */
export async function keptOf(m: MoveView): Promise<Phase['keptFiles']> {
  const folder = keptFilesFolder(m)
  const count = await filesIn(join(config.upload.dir, m.orgId, folder))
  return count ? { count, folder } : undefined
}

/**
 * L1: what a phase that ends a move to this server (refused, failed, discarded) says of the files the move kept: what
 * its record says, else what its folder holds. A stop in the middle of the restore, or a retry, leaves a record that
 * names none while the folder keeps them. A take-over's ends before its licence keep nothing: nothing is restored before it.
 */
export async function keptAtEnd(m: MoveView, at: Phase | null): Promise<Pick<Phase, 'keptFiles'>> {
  const keptFiles = at?.keptFiles ?? (await keptOf(m))
  return keptFiles ? { keptFiles } : {}
}

/** R6: what a failure or an abort past the licence leaves, said to the administrator. */
export const NO_COPY = 'this server holds no copy of the organization now, and its home is lgrai.app again'

async function takeCopy(call: Call, m: MoveView) {
  // K9: both ids name the downloads' folder and files here and the move's address on lgrai.app: first their shape.
  if (!isIdShape(m.id) || !isIdShape(m.orgId)) return refuseMalformed(m)
  // B42: while an administrator removes this server's old copy of the org, the move waits: it reports nothing.
  if (await waitsForOldCopyRemoval(key(m.id), m.orgId)) return
  // B31: lgrai.app names the copy this server's move back left. Only a take-over replaces it; the rest below is a
  // plain move's. ⚠ A take-over stays one when a later view lacks it (a cloud of an older release): the plain path
  // would remove a copy it finds frozen for this move with no proof.
  const at = await phaseOf(m.id)
  const T = m.takeOver ?? at?.takeOver
  const orgId = oid(m.orgId)
  const db = mongoose.connection.db as any
  // K1: once this move has a phase, its phase decides the path: a take-over's carries `takeOver` from its first write
  // on, a plain move's never does. A plain move stopped mid-import here (R6: a take-over that failed past its licence
  // emptied the org, and the next move ran plain) resumes as one. Only a move with no phase yet is decided by what the
  // org holds here: the copy the move back left is taken over, an org with nothing here is a plain move.
  if (T && (at ? !!at.takeOver : await orgHasData(db, orgId))) return takeOver(call, { ...m, takeOver: T }, T)
  const home: any = await OrgHome.findOne({ orgId }).lean()
  const mine = home && home.home === thisNode() && home.state === 'frozen' && home.epoch === m.epochTo
  if (home && !mine && (home.home !== 'global' || home.state !== 'active')) {
    await report(call, m.id, 'failed', { reason: `this server holds the org already (${home.state})` })
    await setPhase(m.id, 'refused', await keptAtEnd(m, at))
    return
  }
  const before = await phaseOf(m.id)
  const people: string[] = before?.people ?? []
  // K3 (R2b): the row as it was before this move froze it (R6 gives lgrai.app's back with a numbering lock on it). Once
  // the row is this move's, only its phase still knows.
  const rowBefore: Phase['rowBefore'] = mine ? before?.rowBefore : home ? { epoch: home.epoch, since: home.since } : undefined
  const carry: Partial<Phase> = rowBefore ? { rowBefore } : {}
  // A retry of this worker's own import starts clean; anything else in the org refuses the move.
  if (mine) {
    if ((await removeHalfImport(m, orgId, people)) === null) return
  } else if (await orgHasData(db, orgId)) {
    await report(call, m.id, 'failed', { reason: 'this server already holds data of the org' })
    await setPhase(m.id, 'refused', await keptAtEnd(m, before))
    return
  }
  const seal = await masterSealKey()
  const nodeId = config.node.id
  if (!seal || !nodeId) {
    await report(call, m.id, 'failed', { reason: 'this server has no seal key or node id yet' })
    await setPhase(m.id, 'failed', { people, ...carry, ...(await keptAtEnd(m, before)) })
    return
  }
  // The phase first, then the freeze: a stop between the two finds the row as it was, and reads it again.
  await setPhase(m.id, 'importing', { people, ...carry })
  await OrgHome.updateOne({ orgId }, { $set: { home: thisNode(), epoch: m.epochTo, state: 'frozen', since: new Date() } }, { upsert: true })
  forgetHome(orgId)

  const paths = downloadsOf(m)
  const held = { people }
  try {
    await downloadBoth(call, m, paths)
    await importCopy(m, held, paths, seal, carry)
  } catch (e: any) {
    // K7c: what the import kept before it failed stays in its folder; the record and the log say what, once.
    const kept = await keptOf(m)
    logger.error({ orgId: m.orgId, moveId: m.id, err: e?.message ?? String(e), ...(kept && { keptFiles: kept.count, keptIn: kept.folder }) }, 'Move: the copy could not be taken')
    // L7: the half import goes before the move ends. One that cannot be removed keeps the move where it is.
    if ((await removeHalfImport(m, orgId, held.people)) === null) return
    await unfreezePlain(m, rowBefore)
    await report(call, m.id, 'failed', { reason: String(e?.message ?? e).slice(0, 500), ...failureCode(e) }).catch(() => {})
    await setPhase(m.id, 'failed', { people: held.people, ...carry, ...(kept && { keptFiles: kept }) })
  } finally {
    await removeDownloads(paths)
  }
  await sendCopied(call, m)
}

/**
 * The copy into an org that holds nothing here (the bundle refuses one that does): its documents, its people and
 * their credentials, then its files. `held.people` grows by the people it adds, what an abort may remove again;
 * `carry` is what each phase of a take-over keeps (R1).
 */
export async function importCopy(m: MoveView, held: { people: string[] }, paths: { bundle: string; files: string }, seal: SealKey, carry: Partial<Phase> = {}): Promise<void> {
  const imported = await importMoveBundle(mongoose.connection.db!, oid(m.orgId), paths.bundle, {
    // FR-25 §3.11 (#1387): a move's first import here refuses personal data; a re-seed and its rollback never do.
    refusePersonalData: true,
    onNewPeople: async ids => {
      held.people = [...new Set([...held.people, ...ids.map(String)])]
      await setPhase(m.id, 'importing', { people: held.people, ...carry })
    },
    applyCredentials: items => applyCredentialChanges(items, seal, config.node.id!),
  })
  // K7b: every move keeps a file here whose other bytes lgrai.app's replace, as the newer ones may be only here.
  const files = await restoreFilesSidecar(paths.files, m.orgId, { keepDiffering: join(config.upload.dir, m.orgId, keptFilesFolder(m)) })
  if (files.checksumFailures.length || files.refused.length) {
    throw new Error(`${files.checksumFailures.length} files arrived damaged and ${files.refused.length} were refused`)
  }
  // What changed about these people on lgrai.app while the copy travelled reaches them next.
  await forgetFeedCursors()
  const copy = { digests: imported.digests, people: imported.people, credentials: imported.credentials }
  const keptFiles = await keptOf(m)
  await setPhase(m.id, 'imported', { people: held.people, copy, ...carry, ...(keptFiles && { keptFiles }) })
  logger.info({ orgId: m.orgId, moveId: m.id, documents: imported.documents, people: imported.people, credentials: imported.credentials, files: files.written, ...(keptFiles && { keptFiles: keptFiles.count, keptIn: keptFiles.folder }) }, 'Move: the copy is imported here')
}

/**
 * The digests to global (FR-20.79 step 4). A report lost on the way is sent again on the next tick,
 * and the import stays: only global's answer decides whether the move goes on.
 */
export async function sendCopied(call: Call, m: MoveView) {
  const at = await phaseOf(m.id)
  if (at?.phase !== 'imported' || !at.copy) return
  let answer: any
  try {
    answer = await report(call, m.id, 'copied', at.copy)
  } catch (e: any) {
    logger.warn({ orgId: m.orgId, moveId: m.id, err: e?.message ?? String(e) }, 'Move: the digests did not reach lgrai.app; sent again on the next round')
    return
  }
  await setPhase(m.id, answer?.ok === false ? 'mismatch' : 'reported', { people: at.people ?? [], ...carried(at) })
  logger.info({ orgId: m.orgId, moveId: m.id, ok: answer?.ok !== false, mismatch: answer?.mismatch }, 'Move: lgrai.app answered the copy\'s digests')
}

async function activate(m: MoveView, at: Phase) {
  const orgId = oid(m.orgId)
  // ⚠ Captured before it may be written: a stop between the two leaves it frozen, and the next round goes on.
  await arriveOrg(mongoose.connection.db!, orgId)
  const r = await OrgHome.updateOne({ orgId, home: thisNode(), epoch: m.epochTo, state: 'frozen' }, { $set: { state: 'active', since: new Date() } })
  forgetHome(orgId)
  if (r.modifiedCount) {
    // The org's own record of where it lives, written where it lives now (it reaches global as mirror).
    if (m.startedBy) {
      // B31: a take-over says which copy it replaced, the one its move back left here.
      const entityName = at.takeOver ? `from lgrai.app, replacing the copy of the move back ${at.takeOver.moveBackId}` : 'from lgrai.app'
      // K7: and where it kept the files whose other bytes lgrai.app's replaced.
      const kept = at.keptFiles?.count ? [{ field: 'files', oldValue: `${at.keptFiles.count} ${at.keptFiles.count === 1 ? 'file' : 'files'} with other bytes than lgrai.app's, kept in ${at.keptFiles.folder}`, newValue: 'lgrai.app\'s bytes' }] : []
      await recordAuditEntry({ orgId: m.orgId, userId: m.startedBy, action: 'update', module: 'admin', entityType: 'org_move', entityId: m.id, entityName, changes: [{ field: 'home', oldValue: 'global', newValue: thisNode() }, ...kept] })
    }
    logger.info({ orgId: m.orgId, epoch: m.epochTo }, 'Move: the org is home here now')
    // B31 (R2a): an earlier tenure's went-back record goes. It is recorded once, so a surviving one would keep the next unrecorded.
    await ReplOrg.collection.updateOne({ orgId }, { $unset: { wentBack: '' } })
    // P3-7: an org that left and came back starts a new journal; its old mark would read as a rewind.
    await resetJournalHwm(m.orgId).catch(() => {})
  }
  await setPhase(m.id, 'active', { people: at.people ?? [], ...carried(at) })
}

/**
 * lgrai.app ended a take-over (R1, R6). Before the licence the row goes back to what the move back left and nothing is
 * removed; after it the org is emptied here, and its row goes back to lgrai.app's, never deleted.
 */
async function discardTakeOver(call: Call, m: MoveView, at: Phase): Promise<void> {
  const T = at.takeOver!
  logger.warn({ orgId: m.orgId, moveId: m.id, licensed: !!at.licence }, 'Take-over: aborted on lgrai.app')
  if (!at.licence) {
    // Exactly one of this and the licence, both out of `takingOver`: one written meanwhile is the next round's to end.
    const r = await NodeState.updateOne({ _id: key(m.id), 'value.phase': 'takingOver', 'value.takeOver.moveBackId': T.moveBackId }, { $set: { 'value.phase': 'discarded', 'value.at': new Date(), 'value.pending': true } })
    if (r.modifiedCount) await finishEnding(call, m, { ...at, phase: 'discarded' })
    return
  }
  await discardOrg(oid(m.orgId), at.people ?? [])
  await giveRowBack(m, T)
  await setPhase(m.id, 'discarded', { people: at.people ?? [], reason: `lgrai.app ended the move after the old copy was removed: ${NO_COPY}`, ...carried(at), ...(await keptAtEnd(m, at)) })
}

async function discard(call: Call, m: MoveView, at: Phase) {
  if (at.takeOver) return discardTakeOver(call, m, at)
  const orgId = oid(m.orgId)
  if (await OrgHome.exists({ orgId, home: thisNode(), epoch: m.epochTo, state: 'frozen' })) {
    // L7: the abort is not taken while what the move imported is still here.
    const n = await removeHalfImport(m, orgId, at.people ?? [])
    if (n === null) return
    await unfreezePlain(m, at.rowBefore)
    logger.warn({ orgId: m.orgId, moveId: m.id, documents: n }, 'Move: aborted on lgrai.app; what was imported here is removed')
  }
  await setPhase(m.id, 'discarded', await keptAtEnd(m, at))
}

// ── A move back to lgrai.app (FR-20.80, plan step P3-6c) ─────────────────────────────────────────

/** From the freeze: no process here acts on a cached "home is here" any more, and the capture's next round has run. */
export const DRAIN_AFTER_MS = 2 * HOME_CACHE_MS + 10_000
/** This server's digests of the org, sent at most this often while global still finds a difference. */
const DIGESTS_EVERY_MS = 60_000
const LIVE_STATES = new Set(['freezing', 'copying', 'verifying'])

/** Why the org cannot leave now, or null: what a freeze would cut off. */
async function busyReason(orgId: ObjectId, fiscalBusy: () => number): Promise<string | null> {
  if (await POSSession.exists({ orgId, status: { $in: ['opening_control', 'open', 'closing_control'] } })) return 'a till session is open: close it first'
  if (fiscalBusy() > 0) return 'a fiscal device is printing'
  if (await BackgroundTask.exists({ orgId, status: { $in: ['pending', 'processing'] } })) return 'a background job of the organisation is running'
  return null
}

/** The org's journal head here, and the journal's epoch: what global's mirror must reach. */
async function journalHead(orgId: ObjectId): Promise<{ head: number; journalEpoch?: number }> {
  const db = mongoose.connection.db as any
  const [org, engine] = await Promise.all([db.collection('repl_orgs').findOne({ orgId }), db.collection('repl_engine').findOne({ _id: 'engine' })])
  return { head: org?.seq ?? 0, ...(engine?.journalEpoch ? { journalEpoch: engine.journalEpoch } : {}) }
}

/**
 * The move is done: the org lives on lgrai.app, and this server keeps a read-only copy. `repoints`,
 * global's signed instructions for the org's desktops, are kept first: from the switch on, this
 * server's desktop socket hands each desktop its own.
 */
async function leave(m: MoveView, repoints?: unknown): Promise<void> {
  if (repoints !== undefined) {
    const n = await keepCloudRepoints(m.orgId, m.epochTo, repoints)
    logger.info({ orgId: m.orgId, desktops: n }, 'Move back: the re-points for the organisation\'s desktops are kept')
  }
  const orgId = oid(m.orgId)
  // B31: this server's own record of the copy it leaves behind. The org is frozen, so these are the digests lgrai.app
  // verified; a later move here that takes the copy over checks first that the two records agree. ⚠ The record
  // first, while the row still says freezing: a stop between the two finds the org frozen here and leaves again on
  // the next round, so the row never says lgrai.app without this record beside it.
  const digests = await homeDigests(mongoose.connection.db!, orgId)
  await setPhase(m.id, 'left', { digests })
  const r = await OrgHome.updateOne({ orgId, home: thisNode(), state: 'freezing', epoch: m.epochFrom }, { $set: { home: 'global', epoch: m.epochTo, state: 'active', since: new Date() } })
  forgetHome(orgId)
  if (r.modifiedCount) logger.info({ orgId: m.orgId, epoch: m.epochTo }, 'Move back: the organisation lives on lgrai.app again; this server keeps a read-only copy')
}

/** The move was aborted: the org is unfrozen, and stays home here. */
async function unfreezeHere(m: MoveView): Promise<void> {
  const orgId = oid(m.orgId)
  const r = await OrgHome.updateOne({ orgId, home: thisNode(), state: 'freezing', epoch: m.epochFrom }, { $set: { state: 'active', since: new Date() } })
  forgetHome(orgId)
  await setPhase(m.id, 'unfrozen')
  if (r.modifiedCount) logger.warn({ orgId: m.orgId, moveId: m.id }, 'Move back: aborted on lgrai.app; the organisation is unfrozen here')
}

/** One step of a move back. True when something was done. */
async function moveBack(call: Call, m: MoveView, at: Phase | null, now: Date, fiscalBusy: () => number): Promise<boolean> {
  // K9: both ids name the move's addresses on lgrai.app and its record here: first their shape, before the freeze.
  if (!isIdShape(m.id) || !isIdShape(m.orgId)) {
    refuseMalformed(m)
    return false
  }
  const orgId = oid(m.orgId)
  const home: any = await OrgHome.findOne({ orgId }).lean()
  const frozenHere = home?.home === thisNode() && home.state === 'freezing' && home.epoch === m.epochFrom
  if (m.state === 'done') {
    // Still frozen here, whatever the phase says: `leave` was never reached, or stopped before the row (its record first).
    if (!frozenHere) return false
    // The answer that said so was lost: global signs the desktops' re-points again when asked.
    let repoints: unknown
    if (!(await cloudRepointsKept(m.orgId, m.epochTo))) {
      const answer: any = await report(call, m.id, 'drained', { head: (await journalHead(orgId)).head }).catch(() => null)
      repoints = answer?.ok === true ? answer.repoints : undefined
    }
    await leave(m, repoints)
    return true
  }
  if (m.state === 'aborted') {
    if (!frozenHere) return false
    await unfreezeHere(m)
    return true
  }
  if (!LIVE_STATES.has(m.state) || at?.phase === 'refused') return false

  if (!at || (at.phase !== 'frozen' && at.phase !== 'draining')) {
    if (frozenHere) {
      // Frozen by this worker before a restart lost the note: carry on from now.
      await setPhase(m.id, 'frozen', { frozenAt: now })
      return true
    }
    const homeHere = home?.home === thisNode() && home.state === 'active' && home.epoch === m.epochFrom
    const why = !homeHere ? `this server is not the organisation's home at epoch ${m.epochFrom}` : await busyReason(orgId, fiscalBusy)
    if (why) {
      await report(call, m.id, 'failed', { reason: why }).catch(() => {})
      await setPhase(m.id, 'refused', { reason: why })
      logger.warn({ orgId: m.orgId, moveId: m.id, reason: why }, 'Move back: refused here')
      return true
    }
    // The org's own record of where it goes, written while it is still home here; it reaches the mirror.
    if (m.startedBy) {
      await recordAuditEntry({ orgId: m.orgId, userId: m.startedBy, action: 'update', module: 'admin', entityType: 'org_move', entityId: m.id, entityName: 'to lgrai.app', changes: [{ field: 'home', oldValue: thisNode(), newValue: 'global' }] })
    }
    await OrgHome.updateOne({ orgId, home: thisNode(), state: 'active', epoch: m.epochFrom }, { $set: { state: 'freezing', since: now } })
    forgetHome(orgId)
    await setPhase(m.id, 'frozen', { frozenAt: now })
    logger.info({ orgId: m.orgId, moveId: m.id }, 'Move back: the organisation is frozen here, and goes back to lgrai.app once its mirror holds everything')
    return true
  }

  const frozenAt = new Date((at as any).frozenAt ?? now)
  if (now.getTime() - frozenAt.getTime() < DRAIN_AFTER_MS) return false
  const { head, journalEpoch } = await journalHead(orgId)
  let answer: any = await report(call, m.id, 'drained', { head, ...(journalEpoch ? { journalEpoch } : {}) })
  let digestsAt = (at as any).digestsAt as string | undefined
  let digests: Digests | undefined
  if (answer?.need === 'digests' && (!digestsAt || now.getTime() - new Date(digestsAt).getTime() >= DIGESTS_EVERY_MS)) {
    digests = await homeDigests(mongoose.connection.db as any, orgId)
    digestsAt = now.toISOString()
    answer = await report(call, m.id, 'drained', { head, ...(journalEpoch ? { journalEpoch } : {}), digests })
  }
  // B31 (R10): asked in the answer to those digests, the ids of the issued sales in the collections that differ.
  if (answer?.need === 'sales' && digests) answer = await report(call, m.id, 'drained', { head, ...(journalEpoch ? { journalEpoch } : {}), digests, sales: await issuedSaleIds(mongoose.connection.db!, orgId, Array.isArray(answer.of) ? answer.of : []) })
  if (answer?.ok === true) {
    await leave(m, answer.repoints)
  } else if (answer?.ok === false) {
    await unfreezeHere(m)
  } else {
    // R12: with since when and the latest detail, when lgrai.app says them (`drain-wait.ts`): the banner reads them.
    const waiting = answer?.wait ?? answer?.need ?? 'unknown'
    await setPhase(m.id, 'draining', { frozenAt, waiting, ...(digestsAt ? { digestsAt } : {}), ...drainWaitKept(answer, waiting, at, m.orgId) })
  }
  return true
}

/**
 * FR-20.8, FR-20.81 (P3-6d): lgrai.app promoted its mirror of an org while this server was away. The
 * org's home is global now, one epoch up: this server FENCES itself for it. It writes nothing more of
 * the org (the home gate and the write guard refuse a fenced home), never resumes on its own, and what
 * it captured above `fenceCutoff` waits to be exported (FR-20.84).
 */
async function fenceHere(m: MoveView): Promise<boolean> {
  if (m.state !== 'done') return false
  // K9: the fence writes the move's record by its id, and its export (`exportFenced`) is built from both ids. A
  // promotion that names either by something that is not an id fences nothing here; the export refuses and says so.
  if (!isIdShape(m.id) || !isIdShape(m.orgId)) return false
  const orgId = oid(m.orgId)
  const r = await OrgHome.updateOne(
    { orgId, home: thisNode(), epoch: { $lt: m.epochTo } },
    { $set: { home: 'global', epoch: m.epochTo, state: 'fenced', fenceCutoff: m.fenceCutoff ?? 0, since: new Date() } },
  )
  forgetHome(orgId)
  if (!r.modifiedCount) return false
  await setPhase(m.id, 'fenced')
  logger.error({ orgId: m.orgId, epoch: m.epochTo, fenceCutoff: m.fenceCutoff }, 'Promotion: lgrai.app took this organisation over while this server was away; it is FENCED here, and writes nothing more of it')
  return true
}

// ── A re-seed from lgrai.app's copy (FR-20.71, plan step P3-7) ─────────────────────────────────

interface Kept {
  /** Under the org's tree (`docs/reseed/…`), so its backups carry it. */
  file: string
  documents: number
  onlyThere: number
  sales: number
  salesNumbers: string[]
}

/** What a re-seed replaced, kept for good: what this server wrote that lgrai.app never received is only there. */
const keptPath = (orgId: string, moveId: string) => join(config.upload.dir, orgId, 'docs', 'reseed', `${moveId}.ndjson.zst`)
/** Phases in which the org here may hold the copy's documents, in part or whole. */
const REPLACED_PHASES: ReadonlySet<string> = new Set(['replacing', 'imported', 'mismatch', 'reported'])

/**
 * What the org holds here that the copy does not: documents only here, and the issued sales among
 * them (an invoice with its number, never a draft). Read before anything is replaced.
 */
async function notInCopy(db: any, orgId: ObjectId, bundlePath: string): Promise<Pick<Kept, 'onlyThere' | 'sales' | 'salesNumbers'>> {
  const inCopy = new Set<string>()
  const it = readMoveBundle(bundlePath)
  for (;;) {
    const r = await it.next()
    if (r.done) break
    if (r.value.kind === 'doc') inCopy.add(`${r.value.coll}|${idKey(r.value.doc._id)}`)
  }
  let onlyThere = 0
  let sales = 0
  const salesNumbers: string[] = []
  for (const e of moveCollections()) {
    const sale = e.collection === 'invoices'
    const filter = e.orgPath === '_id' ? { _id: orgId } : { orgId }
    for await (const d of db.collection(e.collection).find(filter, { projection: { _id: 1, ...(sale ? { invoiceNumber: 1, status: 1 } : {}) }, promoteValues: false })) {
      if (inCopy.has(`${e.collection}|${idKey(d._id)}`)) continue
      onlyThere++
      if (sale && d.status !== 'draft' && typeof d.invoiceNumber === 'string') {
        sales++
        if (salesNumbers.length < 50) salesNumbers.push(d.invoiceNumber)
      }
    }
  }
  return { onlyThere, sales, salesNumbers }
}

/** Put back what a re-seed replaced, from the copy it kept: an aborted re-seed changes nothing. */
async function rollBackReseed(m: MoveView): Promise<void> {
  const db = mongoose.connection.db as any
  const orgId = oid(m.orgId)
  await discardMoveImport(db, orgId)
  await importMoveBundle(db, orgId, keptPath(m.orgId, m.id))
}

/**
 * This server's side of a re-seed. Checked here again, whatever global's preflight said: only a
 * database that went back underneath the mirror (`repl_orgs.wentBack`) is replaced. Then the org
 * freezes, waits out the home cache, keeps everything it holds (once), and takes the copy; the report
 * flips the move, and the org is unfrozen with a new chain to send. An abort puts back what it held.
 */
async function reseedHere(call: Call, m: MoveView, at: Phase | null, now: Date, fiscalBusy: () => number): Promise<boolean> {
  // K9b: both ids name the re-seed's downloads and kept copy here and its address on lgrai.app: first their shape,
  // before the org freezes and before anything is asked, written or removed.
  if (!isIdShape(m.id) || !isIdShape(m.orgId)) {
    refuseMalformed(m)
    return false
  }
  const orgId = oid(m.orgId)
  const home: any = await OrgHome.findOne({ orgId }).lean()
  const frozenHere = home?.home === thisNode() && home.state === 'frozen' && home.epoch === m.epochTo
  const phase = at?.phase
  const kept = (at as any)?.kept as Kept | undefined
  if (m.state === 'done') {
    if (!frozenHere || (phase !== 'imported' && phase !== 'reported')) return false
    const r = await OrgHome.updateOne({ orgId, home: thisNode(), state: 'frozen', epoch: m.epochTo }, { $set: { state: 'active', since: new Date() } })
    forgetHome(orgId)
    if (r.modifiedCount) {
      // A new chain from here on: the history that went back is behind it, and the mark starts again.
      await ReplOrg.collection.updateOne({ orgId }, { $unset: { wentBack: '' } })
      await resetJournalHwm(m.orgId).catch(() => {})
      if (m.startedBy) {
        await recordAuditEntry({ orgId: m.orgId, userId: m.startedBy, action: 'update', module: 'admin', entityType: 'org_move', entityId: m.id, entityName: 're-seeded from lgrai.app\'s copy', changes: [{ field: 'data', oldValue: kept ? `${kept.documents} documents, kept in ${kept.file}` : 'this server\'s copy', newValue: 'lgrai.app\'s copy' }] }).catch(() => {})
      }
      logger.warn({ orgId: m.orgId, kept: kept?.file, onlyThere: kept?.onlyThere, sales: kept?.sales }, 'Re-seed: the organisation holds lgrai.app\'s copy here; legal numbering waits for the site\'s last numbers')
    }
    await setPhase(m.id, 'active', { kept })
    return true
  }
  if (m.state === 'aborted') {
    if (!frozenHere) return false
    if (phase && REPLACED_PHASES.has(phase)) {
      try {
        await rollBackReseed(m)
      } catch (e: any) {
        // Left frozen: an org half replaced is not one to write.
        logger.error({ orgId: m.orgId, moveId: m.id, err: e?.message ?? String(e), kept: kept?.file }, 'Re-seed: aborted, and what it replaced could not be put back; the organisation stays FROZEN here')
        return false
      }
    }
    await OrgHome.updateOne({ orgId, home: thisNode(), state: 'frozen', epoch: m.epochTo }, { $set: { state: 'active', since: new Date() } })
    forgetHome(orgId)
    await setPhase(m.id, 'unfrozen', { kept })
    logger.warn({ orgId: m.orgId, moveId: m.id }, 'Re-seed: aborted on lgrai.app; the organisation is unfrozen here, as it was')
    return true
  }
  if (phase === 'refused' || phase === 'reported' || phase === 'mismatch') return false
  if (phase === 'imported') {
    await sendReseeded(call, m)
    return true
  }
  if (m.state !== 'copying' || !m.bundle || !m.files) return false

  if (!phase) {
    const repl: any = await ReplOrg.findOne({ orgId }, { wentBack: 1 }).lean()
    const homeHere = home?.home === thisNode() && home.state === 'active' && home.epoch === m.epochFrom
    const why = !homeHere
      ? `this server is not the organisation's home at epoch ${m.epochFrom}`
      : !repl?.wentBack
        ? 'this server\'s database did not go back underneath lgrai.app\'s copy: a re-seed would replace what it holds with an older copy'
        : await busyReason(orgId, fiscalBusy)
    if (why) {
      await report(call, m.id, 'failed', { reason: why }).catch(() => {})
      await setPhase(m.id, 'refused', { reason: why })
      logger.warn({ orgId: m.orgId, moveId: m.id, reason: why }, 'Re-seed: refused here')
      return true
    }
    await OrgHome.updateOne({ orgId, home: thisNode(), state: 'active', epoch: m.epochFrom }, { $set: { state: 'frozen', since: now } })
    forgetHome(orgId)
    // No page continues the old chain while the org is replaced: lgrai.app starts a new one at the flip.
    await ReplOrg.collection.updateOne({ orgId }, { $set: { pages: [] } })
    await setPhase(m.id, 'frozen', { frozenAt: now })
    logger.warn({ orgId: m.orgId, moveId: m.id }, 'Re-seed: the organisation is frozen here, to be replaced by lgrai.app\'s copy')
    return true
  }
  // A write a process made on a cached "home is here" lands before what is kept is read.
  const frozenAt = new Date((at as any).frozenAt ?? now)
  if (phase === 'frozen' && now.getTime() - frozenAt.getTime() < 2 * HOME_CACHE_MS) return false
  if (phase !== 'frozen' && phase !== 'replacing') return false
  await replaceHere(call, m, frozenAt, kept)
  return true
}

/**
 * Keep what the org holds (once), then replace it with the copy and its files, and report. Its paths are built from
 * both ids, which `reseedHere` holds to an id's shape first (K9b).
 */
async function replaceHere(call: Call, m: MoveView, frozenAt: Date, already?: Kept): Promise<void> {
  const orgId = oid(m.orgId)
  const db = mongoose.connection.db as any
  const dir = join(config.upload.dir, m.orgId, 'backups', 'moves')
  await mkdir(dir, { recursive: true })
  const bundlePath = join(dir, `move-${m.id}.ndjson.zst`)
  const filesPath = join(dir, `move-${m.id}.files.ndjson.zst`)
  let kept = already
  try {
    const seal = await masterSealKey()
    const nodeId = config.node.id
    if (!seal || !nodeId) throw new Error('this server has no seal key or node id yet')
    await download(call, `/api/node/v1/moves/${m.id}/bundle`, bundlePath, m.bundle!)
    await download(call, `/api/node/v1/moves/${m.id}/files`, filesPath, m.files!)
    if (!kept) {
      // ⚠ Kept ONCE, before the first write: from then on the org here holds the copy's documents.
      const w = await writeMoveBundle(db, orgId, keptPath(m.orgId, m.id))
      kept = { file: `docs/reseed/${m.id}.ndjson.zst`, documents: w.documents, ...(await notInCopy(db, orgId, bundlePath)) }
      await setPhase(m.id, 'replacing', { frozenAt, kept })
    }
    // From the start each time: the org's documents out, the copy's in.
    await discardMoveImport(db, orgId)
    const imported = await importMoveBundle(db, orgId, bundlePath, { applyCredentials: items => applyCredentialChanges(items, seal, nodeId) })
    const files = await restoreFilesSidecar(filesPath, m.orgId)
    if (files.checksumFailures.length || files.refused.length) {
      throw new Error(`${files.checksumFailures.length} files arrived damaged and ${files.refused.length} were refused`)
    }
    // What changed about these people on lgrai.app while this server was behind reaches them next.
    await forgetFeedCursors()
    await setPhase(m.id, 'imported', { frozenAt, kept, copy: { digests: imported.digests, people: imported.people, credentials: imported.credentials } })
    logger.warn({ orgId: m.orgId, moveId: m.id, documents: imported.documents, files: files.written, kept: kept.file, onlyThere: kept.onlyThere, sales: kept.sales }, 'Re-seed: lgrai.app\'s copy replaced the organisation here; what it replaced is kept')
  } catch (e: any) {
    // Tried again on the next tick: the copy stays on lgrai.app until the move ends, and the org stays frozen.
    logger.error({ orgId: m.orgId, moveId: m.id, err: e?.message ?? String(e) }, 'Re-seed: this round failed; the next one tries again')
  } finally {
    await rm(bundlePath, { force: true }).catch(() => {})
    await rm(filesPath, { force: true }).catch(() => {})
  }
  await sendReseeded(call, m)
}

/** The digests to global, with what was replaced. A report lost on the way is sent again next tick. */
async function sendReseeded(call: Call, m: MoveView): Promise<void> {
  const at: any = await phaseOf(m.id)
  if (at?.phase !== 'imported' || !at.copy) return
  let answer: any
  try {
    answer = await report(call, m.id, 'copied', { ...at.copy, ...(at.kept ? { replaced: at.kept } : {}) })
  } catch (e: any) {
    logger.warn({ orgId: m.orgId, moveId: m.id, err: e?.message ?? String(e) }, 'Re-seed: the digests did not reach lgrai.app; sent again on the next round')
    return
  }
  await setPhase(m.id, answer?.ok === false ? 'mismatch' : 'reported', { frozenAt: at.frozenAt, kept: at.kept })
}

const exportKey = (moveId: string) => `fenced-export:${moveId}`
/** At most this many chunks of an export a tick: the link is the shop's, and other work waits. */
const CHUNKS_PER_TICK = 16
/** An export waits this long for the journal to hold everything; then it takes every document instead (#1681). */
export const EXPORT_WAITS_MS = 30 * 60_000
/** From the fence: no process here acts on a cached "home is here" any more. */
const FENCE_SETTLES_MS = 2 * HOME_CACHE_MS

/**
 * #1681: how the export of an org fenced at `fencedAt` is built now: from its `journal` once that holds all the org wrote,
 * `everything` when it never did, null while it waits (said in the phase, for the banner, and once in the log). ⚠ The
 * export is built once and never replaced: what the journal lacks then is in no export.
 */
async function exportFrom(m: MoveView, at: Phase | null, fencedAt: Date, now: Date): Promise<'journal' | 'everything' | null> {
  // Not linked at Full: nothing is journaled, and nothing will be. It goes as the journal is.
  if (!captureOn()) return 'journal'
  const detail = await journalLacks(mongoose.connection.db!, oid(m.orgId), new Date(fencedAt.getTime() + FENCE_SETTLES_MS))
  if (!detail) return 'journal'
  const was = typeof at?.waiting === 'object' && at.waiting.on === 'journal' ? at.waiting : null
  const since = was ? new Date(was.since) : now
  const ids = { orgId: m.orgId, moveId: m.id, since, detail }
  if (now.getTime() - since.getTime() >= EXPORT_WAITS_MS) {
    logger.error(ids, 'Fenced export: the journal never came to hold everything; every document of the organisation is exported instead, and a document deleted meanwhile may be in no list')
    return 'everything'
  }
  if (!was) logger.warn(ids, 'Fenced export: it waits until the journal holds everything this server wrote')
  await setPhase(m.id, 'fenced', { orgId: m.orgId, waiting: { on: 'journal', since, detail } })
  return null
}

/**
 * FR-20.84 (P3-6e): once fenced, everything this server captured above the cutoff, exported for
 * lgrai.app, where a person reviews it and brings it in through the audited import. Built once and
 * kept here for good (under the org's `docs/`, so its backups carry it); sent in chunks at the offset
 * global holds, so a cut link resumes. Global never imports it on its own. Built only once the journal
 * holds everything the org wrote here (`exportFrom`).
 */
async function exportFenced(call: Call, m: MoveView, at: Phase | null, now: Date): Promise<boolean> {
  // K9: both ids name the export's file here and its address on lgrai.app: first their shape.
  if (!isIdShape(m.id) || !isIdShape(m.orgId)) {
    refuseMalformed(m)
    return false
  }
  if (m.state !== 'done' || at?.phase === 'uploaded' || at?.phase === 'refused_by_global') return false
  const orgId = oid(m.orgId)
  const home: any = await OrgHome.findOne({ orgId }).lean()
  // Fenced for THIS promotion: a later move of the org here is another story.
  if (home?.state !== 'fenced' || home.epoch !== m.epochTo) return false
  const path = fencedExportPath(m.orgId, m.id)
  const kept: any = ((await NodeState.findById(exportKey(m.id)).lean()) as any)?.value
  if (!kept?.sha256) {
    const from = await exportFrom(m, at, home.since, now)
    if (!from) return false
    const everything = from === 'everything'
    const w = await writeFencedExport(mongoose.connection.db as any, { orgId, nodeId: thisNode(), moveId: m.id, cutoff: m.fenceCutoff ?? 0, journalEpoch: m.fenceJournalEpoch, everything }, path)
    const value = { ...(everything ? { everything } : {}), sha256: w.sha256, size: w.size, documents: w.documents, deleted: w.deleted, files: w.files, missingFiles: w.missingFiles, at: new Date() }
    await NodeState.updateOne({ _id: exportKey(m.id) }, { $set: { value } }, { upsert: true })
    await setPhase(m.id, 'exported')
    logger.warn({ orgId: m.orgId, moveId: m.id, cutoff: m.fenceCutoff, ...value }, 'Fenced export: what this server did after the cutoff is exported for lgrai.app, and kept here')
    return true
  }
  const base = `/api/node/v1/moves/${m.id}/fenced-export`
  const res = await call(base)
  if (!res.ok) throw new Error(`global answered ${res.status} to the export's status`)
  let st: any = await res.json()
  const fh = await open(path, 'r')
  try {
    for (let n = 0; n < CHUNKS_PER_TICK && st.state !== 'received' && st.state !== 'refused'; n++) {
      const offset = Number(st.received) || 0
      const len = Math.min(FENCED_CHUNK, kept.size - offset)
      if (len <= 0) break
      const chunk = Buffer.alloc(len)
      await fh.read(chunk, 0, len, offset)
      const put = await call(`${base}?offset=${offset}&size=${kept.size}&sha256=${kept.sha256}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: chunk }, 120_000)
      const body: any = await put.json().catch(() => ({}))
      // Global holds another offset (a lost answer, another pod): go on from there.
      if (put.status === 409 && body?.code === 'offset') st = { state: 'receiving', received: body.received }
      else if (!put.ok) throw new Error(`global answered ${put.status} (${body?.code ?? ''}) to a chunk of the export`)
      else st = body
    }
  } finally {
    await fh.close()
  }
  if (st.state === 'received') {
    await setPhase(m.id, 'uploaded')
    logger.warn({ orgId: m.orgId, moveId: m.id }, 'Fenced export: lgrai.app has it, for a person to review')
  } else if (st.state === 'refused') {
    // Kept here as well: a person brings it in by hand once they know why.
    await setPhase(m.id, 'refused_by_global', { error: st.error })
    logger.error({ orgId: m.orgId, moveId: m.id, error: st.error }, 'Fenced export: lgrai.app refused it; it stays here')
  }
  return true
}

/**
 * A plain move's step this round (a take-over's too). B31 (R1): one stopped before its licence resumes at its proofs
 * (`takingOver`); one stopped after it, at the removal (`removing`); one that ended before it and stopped before its row
 * went back, there (`pending`).
 */
async function plainStep(call: Call, m: MoveView, at: Phase | null): Promise<boolean> {
  if (at?.pending && at.takeOver) await finishEnding(call, m, at)
  else if (m.state === 'copying' && m.bundle && m.files && (at === null || ['importing', 'failed', 'takingOver', 'removing'].includes(at.phase))) await takeCopy(call, m)
  else if (m.state === 'copying' && at?.phase === 'imported') await sendCopied(call, m)
  else if (m.state === 'done' && (at?.phase === 'reported' || at?.phase === 'imported')) await activate(m, at)
  else if (m.state === 'aborted' && at !== null && !['discarded', 'refused'].includes(at.phase)) await discard(call, m, at)
  else return false
  return true
}

/**
 * L9: everything this round does for one move, from the read of its phase on. A throw ends this move's round only: the
 * round says it once, with the move's id, and goes on to the next move.
 */
async function oneMove(call: Call, m: MoveView, now: Date, fiscalBusy: () => number): Promise<boolean> {
  const at = await phaseOf(m.id)
  // FR-20.71 (P3-7): this server's copy of the org replaced by lgrai.app's. The home stays here.
  if (m.kind === 'reseed') return reseedHere(call, m, at, now, fiscalBusy)
  if (m.kind === 'promote') return (await fenceHere(m)) || exportFenced(call, m, at, now)
  // ⚠ First: a move back is left from here, never imported or discarded.
  if (m.kind === 'to_global') return moveBack(call, m, at, now, fiscalBusy)
  return plainStep(call, m, at)
}

/** The master's scheduler tick. One pass at a time; a failure is retried on the next. */
export async function moveWorkerTick(now = new Date(), fetchImpl: Fetch = fetch, fiscalBusy: () => number = () => 0): Promise<number> {
  if (nodeRole() !== 'master' || running) return 0
  const token = readNodeToken(config.outbox.tokenFile, now.getTime())
  if (!token) return 0
  running = true
  let acted = 0
  try {
    const call = caller(token, fetchImpl)
    let moves: MoveView[]
    try {
      const res = await call('/api/node/v1/moves')
      if (!res.ok) return 0
      moves = ((await res.json()) as any)?.moves ?? []
    } catch (e: any) {
      logger.warn({ err: e?.message ?? String(e) }, 'Move: lgrai.app could not be asked about moves this round')
      return 0
    }
    for (const m of moves) {
      // #1283: the schedulers are paused for a handover: no move's step begins now.
      if (leaveTheRest()) break
      // ⚠ Never cut: a copy that stops arriving is a move that FAILED, for good, and said so to lgrai.app.
      if (await neverCut(() => oneMove(call, m, now, fiscalBusy)).catch(e => {
        logger.warn({ orgId: m?.orgId, moveId: m?.id, kind: m?.kind, err: e?.message ?? String(e) }, 'Move: this round failed for this move; the next round tries again')
        return false
      })) acted++
    }
  } catch (e: any) {
    logger.warn({ err: e?.message ?? String(e) }, 'Move: this round stopped early; the next one tries again')
  } finally {
    running = false
  }
  return acted
}
