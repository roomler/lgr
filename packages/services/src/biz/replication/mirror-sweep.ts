/**
 * The files of the mirror that no row of their org names any more (B32, #1101).
 *
 * lgrai.app keeps every file an org homed on a server ever sent it (`mirror-blobs.ts`). A pass counts
 * those no row names, and one that has been unnamed for thirty days goes in a later pass.
 *
 * - ⚠ **It starts as a report.** Unless `MIRROR_FILES_SWEEP=remove`, a pass removes nothing: it logs what it
 *   would remove and keeps it on `mirror_state.filesSweep`, which the Servers page shows. A pass every six hours
 *   (`MIRROR_FILES_SWEEP_INTERVAL_MS`; 0 turns the passes off).
 * - **The grace starts when a pass first finds the file unnamed**, so nothing is old enough on the day this
 *   goes live. A pass that finds it named again ends it, and so does the page that names it (`apply.ts#filesNamed`): no pass
 *   can tell that a file was named and unnamed again since the one before.
 * - **Named is asked again at the delete**, of every place that can name a file (`mirror-file-names.ts`), in the
 *   transaction that takes the record away. That transaction writes the org's `mirror_state`, as each page's
 *   does, so a page that applies meanwhile and the removal cannot both commit.
 * - **Held**: while the org moves, is seeded again, reconciled, restored or backed up, while its server says it
 *   went back, a page is refused or a document is set aside, or when its rows cannot be read whole, nothing goes and no grace starts.
 * - Only an org whose home is a server, only its content store (`<org>/blobs`), and only on lgrai.app. What
 *   lgrai.app held of the org from before its move stays where it was.
 */
import { randomUUID } from 'node:crypto'
import { readdir, rename, unlink } from 'node:fs/promises'
import type { ClientSession, mongo } from 'mongoose'
import { config, nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { BackupRun, LIVE_MOVE_STATES, MirrorBlob, MirrorDeadLetter, MirrorState, OrgHome, OrgMove, RestoreRun, ServerNode, type IMirrorFilesSweep, type MirrorSweepHold } from 'db/models'
import { homeOf } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { askStands, saidWentBack } from './reconcile.js'
import { blobDir, blobPath, partPath, serially, sizeOf } from './mirror-blobs.js'
import { readFileNames, type FileNames } from './mirror-file-names.js'

/** From the pass that first found a file unnamed until one may remove it. */
export const SWEEP_GRACE_MS = 30 * 24 * 3600_000
/** Files one transaction decides. */
const BATCH = 20

type Session = mongo.ClientSession

/** The transaction found the org held: nothing of the batch goes. */
class Held extends Error {}

/** Why no file of `orgId` may go now. Read in the removal's transaction too. */
async function holdsOf(orgId: string, session: Session | null = null): Promise<MirrorSweepHold[]> {
  const s = session as unknown as ClientSession | null
  const held: MirrorSweepHold[] = []
  const home: any = await OrgHome.findOne({ orgId }).session(s).lean()
  if (!home || home.home === 'global') return ['not_mirrored']
  if (home.state !== 'active') held.push('moving')
  else if (await OrgMove.exists({ orgId, state: { $in: [...LIVE_MOVE_STATES] } }).session(s)) held.push('moving')
  const st: any = await MirrorState.findOne({ orgId }).session(s).lean()
  if (!st?.chainHash) held.push('no_copy')
  // The server's pages are refused: the copy is not what the server holds, or is about to be seeded again.
  if (st?.refused) held.push('pages_refused')
  // It is seeded again from this copy, files and all.
  if (saidWentBack(await ServerNode.findOne({ _id: home.home }, { orgState: 1 }).session(s).lean(), orgId)) held.push('went_back')
  if (st?.reconcileRequired || askStands(st) || (st?.reconcile && !st.reconcile.doneAt)) held.push('reconciling')
  // A document set aside may name a file, and the copy does not hold it.
  if (await MirrorDeadLetter.exists({ orgId, status: 'open' }).session(s)) held.push('documents_set_aside')
  if (await RestoreRun.exists({ orgId, status: 'running' }).session(s)) held.push('restoring')
  if (await BackupRun.exists({ orgId, status: 'running' }).session(s)) held.push('backing_up')
  return held
}

const db = () => mongoose.connection.db as unknown as mongo.Db
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v))

/** Whether a row names `blob`: by its content, or by the id of a row that named it and is not in the copy. */
function isNamed(names: FileNames, blob: any): boolean {
  if (names.contents.has(blob.sha256)) return true
  if (!names.dangling.size) return false
  // Never seen named: any of those ids may be the one that did.
  return !blob.namedBy?.length || blob.namedBy.some((id: unknown) => names.dangling.has(String(id)))
}

const bytesOf = (b: any): number => (b.state === 'ok' ? b.size ?? 0 : b.state === 'partial' ? b.offset ?? 0 : 0)
const bytes = (list: any[]) => list.reduce((n, b) => n + bytesOf(b), 0)

/** Take the records of those of `batch` no row names now. Their files are then nobody's. */
async function forget(orgId: string, batch: any[], cutoff: Date, now: Date): Promise<any[]> {
  let gone: any[] = []
  const session = mongoose.connection.getClient().startSession() as unknown as Session
  try {
    await session.withTransaction(async () => {
      gone = []
      // ⚠ First, and always: every page writes this row in its transaction, so one that applies now and this conflict.
      const st = await MirrorState.updateOne({ orgId }, { $set: { filesSweptAt: now } }, { session: session as unknown as ClientSession })
      const held = await holdsOf(orgId, session)
      if (!st.matchedCount || held.length) throw new Held(held.join(', '))
      const names = await readFileNames(db(), oid(orgId) as unknown as mongo.ObjectId, session)
      for (const b of batch) {
        if (isNamed(names, b)) continue
        const r = await MirrorBlob.deleteOne({ _id: b._id, orgId, sha256: b.sha256, unnamedSince: { $lte: cutoff } }, { session: session as unknown as ClientSession })
        if (r.deletedCount) gone.push(b)
      }
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' })
  } finally {
    await session.endSession()
  }
  return gone
}

/**
 * Remove the file of a record just taken away. A page may have named the content again since, and the server
 * be sending it: set aside under another name first, it is put back when a record exists again.
 */
async function removeFile(orgId: string, b: any): Promise<boolean> {
  return serially(`${orgId}:${b.sha256}`, async () => {
    for (const path of [blobPath(orgId, b.sha256), partPath(orgId, b.sha256)]) {
      if ((await sizeOf(path)) === null) continue
      const aside = `${path}.gone-${randomUUID()}`
      try {
        await rename(path, aside)
        if (await MirrorBlob.exists({ orgId, sha256: b.sha256 })) {
          if ((await sizeOf(path)) === null) await rename(aside, path)
          else await unlink(aside)
          return false
        }
        await unlink(aside)
      } catch (err) {
        // Its record comes back as it was, so the next pass tries again.
        if ((await sizeOf(aside)) !== null) await rename(aside, path).catch(e => logger.warn({ orgId, aside, err: String(e) }, 'Mirror sweep: a file set aside could not be put back'))
        const { _id, ...rest } = b
        await MirrorBlob.updateOne({ orgId, sha256: b.sha256 }, { $setOnInsert: rest }, { upsert: true, timestamps: false })
        throw err
      }
    }
    return true
  })
}

/** Files in the org's store that no record knows (a process that died between the record and its file). */
async function straysOf(orgId: string, blobs: any[]): Promise<number> {
  const known = new Set(blobs.flatMap(b => [b.sha256, `${b.sha256}.part`]))
  const names = await readdir(blobDir(orgId)).catch((e: any) => { if (e?.code === 'ENOENT') return []; throw e })
  return names.filter(n => !known.has(n)).length
}

/** One pass over `orgId`'s mirrored files. Null for an org whose home is not a server. */
export async function sweepOrgFiles(orgId: string, now = new Date(), removes = config.mirror.sweepRemoves): Promise<IMirrorFilesSweep | null> {
  if (nodeRole() !== 'global') return null
  const home = await homeOf(orgId, { fresh: true })
  if (home.home === 'global') return null
  const cutoff = new Date(now.getTime() - SWEEP_GRACE_MS)
  const blobs: any[] = await MirrorBlob.find({ orgId }).lean()
  const report: IMirrorFilesSweep = {
    at: now, mode: removes ? 'remove' : 'report', held: await holdsOf(orgId), files: blobs.filter(b => b.state === 'ok').length, bytes: bytes(blobs),
    unnamed: 0, unnamedBytes: 0, due: 0, dueBytes: 0, removed: 0, removedBytes: 0, strays: 0, hashless: 0, unknownIds: 0, unknownSample: [],
  }
  if (home.state !== 'active' && !report.held.includes('moving')) report.held.push('moving')
  try {
    report.strays = await straysOf(orgId, blobs)
    const names = await readFileNames(db(), oid(orgId) as unknown as mongo.ObjectId)
    report.hashless = names.hashless
    // Files, and not one row that names any: a copy that is not whole, never an org without files.
    if (blobs.length && !names.contents.size) report.held.push('no_rows')
    const unnamed = blobs.filter(b => !isNamed(names, b))
    const gone = new Set(unnamed.map(b => b.sha256))
    const ops: any[] = []
    const known = new Set(blobs.flatMap(b => (b.namedBy ?? []).map(String)))
    // As this pass read it: a page that named the file since (`filesNamed`) wrote the record, and the next pass decides.
    const asRead = (b: any) => ({ _id: b._id, orgId, updatedAt: b.updatedAt ?? null })
    for (const b of blobs) {
      if (gone.has(b.sha256)) {
        if (!b.unnamedSince && !report.held.length) ops.push({ updateOne: { filter: { ...asRead(b), unnamedSince: { $exists: false } }, update: { $set: { unnamedSince: now } } } })
        continue
      }
      const was = (b.namedBy ?? []).map(String).sort()
      // ⚠ Never an id dropped: a row that gives it may be set aside now and back later, and nothing else says what it means.
      const by = [...new Set([...(names.contents.get(b.sha256) ?? []), ...was])].sort()
      for (const id of by) known.add(id)
      if (by.length && by.join() !== was.join()) ops.push({ updateOne: { filter: asRead(b), update: { $set: { namedBy: by.map(oid) } } } })
      if (b.unnamedSince) ops.push({ updateOne: { filter: { _id: b._id, orgId }, update: { $unset: { unnamedSince: '' } } } })
    }
    if (ops.length) await MirrorBlob.bulkWrite(ops, { ordered: false })
    const unknown = [...names.dangling].map(String).filter(id => !known.has(id))
    Object.assign(report, { unknownIds: unknown.length, unknownSample: unknown.slice(0, 5) })
    // Only what an EARLIER pass marked, thirty days ago or more.
    const due = unnamed.filter(b => b.unnamedSince && new Date(b.unnamedSince) <= cutoff)
    const marks = unnamed.map(b => +new Date(b.unnamedSince ?? now))
    Object.assign(report, { unnamed: unnamed.length, unnamedBytes: bytes(unnamed), due: due.length, dueBytes: bytes(due), ...(marks.length ? { oldest: new Date(marks.reduce((a, b) => Math.min(a, b))) } : {}) })
    if (removes && !report.held.length) {
      for (let i = 0; i < due.length; i += BATCH) {
        for (const b of await forget(orgId, due.slice(i, i + BATCH), cutoff, now)) {
          if (!(await removeFile(orgId, b))) continue
          report.removed++
          report.removedBytes += bytesOf(b)
          logger.info({ orgId, sha256: b.sha256, bytes: bytesOf(b), unnamedSince: b.unnamedSince }, 'Mirror sweep: a file no row names any more is removed')
        }
      }
    }
  } catch (e) {
    report.held.push(e instanceof Held ? 'changed_meanwhile' : 'unreadable')
    report.detail = (e instanceof Error ? e.message : String(e)).slice(0, 300)
    logger.warn({ orgId, err: report.detail }, 'Mirror sweep: the org\'s files are left as they are')
  }
  await MirrorState.updateOne({ orgId }, { $set: { filesSweep: report, ...(report.removed ? { filesRemoved: { at: now, files: report.removed, bytes: report.removedBytes } } : {}) } })
  logger.info({ orgId, nodeId: home.home, ...report }, report.mode === 'report' ? 'Mirror sweep: report only, nothing removed' : 'Mirror sweep: a pass over an org\'s files')
  return report
}

/** A pass over every org whose home is a server; returns how many files went. */
export async function mirrorSweepTick(now = new Date()): Promise<number> {
  if (nodeRole() !== 'global') return 0
  let removed = 0
  const homes: any[] = await OrgHome.find({ home: { $ne: 'global' } }, { orgId: 1 }).lean()
  for (const h of homes) {
    try {
      removed += (await sweepOrgFiles(String(h.orgId), now))?.removed ?? 0
    } catch (err) {
      logger.warn({ orgId: String(h.orgId), err: err instanceof Error ? err.message : String(err) }, 'Mirror sweep: an org\'s pass failed; nothing of it was removed after that')
    }
  }
  return removed
}

/** For the Servers page: what the last pass found, and the last that removed anything. */
export async function mirrorSweepStatus(orgId: string): Promise<(IMirrorFilesSweep & { lastRemoved: { at: Date; files: number; bytes: number } | null; graceDays: number }) | null> {
  const st: any = await MirrorState.findOne({ orgId }, { filesSweep: 1, filesRemoved: 1 }).lean()
  return st?.filesSweep ? { ...st.filesSweep, lastRemoved: st.filesRemoved ?? null, graceDays: SWEEP_GRACE_MS / (24 * 3600_000) } : null
}
