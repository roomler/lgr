import { readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { logger } from '../../logger/logger.js'
import { RestoreRun } from 'db/models'
import { bundleDir } from './backup-bundle.service.js'
import { backupBegins } from './backups-in-work.js'
import { STOPPED_AFTER_MS } from './restore-alive.js'
import { roomSaid, uploadsDisk } from './upload-disk.js'
import { RESTORE_PART } from './whole-file.js'

/**
 * #1729: the uploaded bundles on the disk. An organisation keeps the newest few for a few days: the person has the file, and can
 * send it again.
 */
export const UPLOADS_KEPT = 3
const UPLOAD_DAYS = 3
/** A file still arriving is written to all the while; one untouched for this long was left by a server that died. */
const LEFT_BEHIND_MS = 60 * 60 * 1000
/** What an upload leaves free on the disk, whatever it holds. */
const LEAVE_FREE_BYTES = 5 * 1024 ** 3
const LEAVE_FREE_PART = 0.1

/** `<UPLOAD_DIR>/<orgId>/backups/uploads`: where an uploaded bundle lands. */
export function uploadStagingDir(orgId: string): string {
  return join(bundleDir(orgId), 'uploads')
}

/** An uploaded bundle's name on the disk: when it came, and its own, which is somebody's text, in a safe alphabet. */
export function uploadName(given: string, now = Date.now()): string {
  return `${now}-${String(given || 'bundle').replace(/[^A-Za-z0-9._-]/g, '-').slice(-200)}`
}
const FILES_END = '.files.ndjson.zst'

/**
 * #1744: the files bundles that may belong to a bundle, the newest first: the one beside it under its name, and for an uploaded one
 * those uploaded under its name, whichever came first. Each upload's own time stands before its name.
 */
export async function filesBundlesOf(orgId: string, bundlePath: string): Promise<Array<{ path: string; uploaded: boolean }>> {
  const beside = bundlePath.replace(/(\.ndjson)?\.zst$/, FILES_END)
  if (dirname(resolve(bundlePath)) !== resolve(uploadStagingDir(orgId))) return [{ path: beside, uploaded: false }]
  const own = (name: string) => name.replace(/^\d+-/, '')
  const names = (await readdir(uploadStagingDir(orgId)).catch(() => /* nothing was ever put there */ [] as string[])).filter(name => own(name) === own(basename(beside)))
  return names.sort((a, b) => parseInt(b) - parseInt(a)).map(name => ({ path: join(uploadStagingDir(orgId), name), uploaded: true }))
}

/**
 * #1790: takes away what a restore of this organisation that was killed left half written. Asked by the next one, before it looks at the
 * room, and only by a restore: no two of an organisation work at a time (`assertOnlyRestore`), and one that works writes to its half
 * file all the while.
 */
export async function pruneRestoreHalves(orgId: string, now = Date.now()): Promise<void> {
  const names = await readdir(bundleDir(orgId)).catch(() => /* it has no backups */ [] as string[])
  for (const path of names.filter(name => name.startsWith(RESTORE_PART) && name.endsWith('.part')).map(name => join(bundleDir(orgId), name))) {
    const at = await stat(path).then(s => s.mtimeMs, () => NaN)
    if (now - at > STOPPED_AFTER_MS) await rm(path, { force: true }).catch(() => { /* `pruneUploads` tries again */ })
  }
}

/** Takes away the organisation's old uploads, all but the newest `keep`, and what a server that died left half written. */
export async function pruneUploads(orgId: string, keep = UPLOADS_KEPT, now = Date.now()): Promise<string[]> {
  const removed: string[] = []
  // A restore's unpacked rows stand beside its bundle, and a backup's half beside where it was going (#1744), wherever that is.
  const folders = (await readdir(bundleDir(orgId), { withFileTypes: true }).catch(() => /* it has no backups */ [])).filter(e => e.isDirectory())
  for (const dir of [bundleDir(orgId), ...folders.map(e => join(bundleDir(orgId), e.name))]) {
    const names = await readdir(dir).catch(() => /* nothing was ever put there */ [] as string[])
    const files = (await Promise.all(names.map(async name => ({ name, at: await stat(join(dir, name)).then(s => (s.isFile() ? s.mtimeMs : NaN), () => NaN) }))))
      .filter(f => !Number.isNaN(f.at)).sort((a, b) => b.at - a.at)
    const half = (name: string) => /^\..+\.(part|rows)$/.test(name)
    // The unpacked rows of a long restore are only read: a day, where an upload is an hour.
    const gone = files.filter(f => half(f.name) && now - f.at > (f.name.endsWith('.rows') ? 24 : 1) * LEFT_BEHIND_MS)
    if (dir === uploadStagingDir(orgId)) {
      gone.push(...files.filter(f => !half(f.name)).filter((f, i) => i >= keep || now - f.at > UPLOAD_DAYS * 24 * 60 * 60 * 1000))
    }
    for (const f of gone) {
      try {
        await rm(join(dir, f.name))
        removed.push(f.name)
      } catch (e) {
        logger.warn({ orgId, file: f.name, err: e instanceof Error ? e.message : String(e) }, 'An old upload could not be removed')
      }
    }
  }
  return removed
}

/** How many safety copies an organisation keeps: every restore takes one. */
export const SAFETY_KEPT = 5

/**
 * Takes away an organisation's old safety copies, all but the newest, and as many again of those a restore needs that did not end
 * well: it stopped half way, or its way back failed, or not all its files came, and a person restores that copy. So too the copy that such
 * a restore was made from (#1812): the person tries it again.
 */
export async function pruneSafety(orgId: string): Promise<string[]> {
  const dir = join(bundleDir(orgId), 'safety')
  const copies = (await readdir(dir).catch(() => /* it never restored */ [] as string[])).filter(f => f.endsWith('.ndjson.zst') && !f.endsWith(FILES_END))
  // Their name ends in the instant they were taken at, the same length in all of them.
  const old = copies.sort((a, b) => (a.slice(-STAMPED) < b.slice(-STAMPED) ? 1 : -1)).slice(SAFETY_KEPT)
  if (!old.length) return []
  const needed = new Set([
    ...await RestoreRun.distinct('safetyFilename', { orgId, safetyFilename: { $in: old }, status: { $in: ['failed', 'running', 'incomplete'] } }).exec(),
    ...await RestoreRun.distinct('source.filename', { orgId, 'source.filename': { $in: old }, mode: { $ne: 'inspect' }, status: { $in: ['failed', 'running', 'incomplete', 'rolled_back'] } }).exec(),
  ])
  const kept = new Set(old.filter(f => needed.has(f)).slice(0, SAFETY_KEPT))
  const removed: string[] = []
  for (const f of old.filter(name => !kept.has(name))) {
    try {
      // The files it holds (#1804) go with it, and first: without the copy nobody asks for them again.
      await rm(join(dir, f.replace(/\.ndjson\.zst$/, FILES_END)), { force: true })
      await rm(join(dir, f))
      removed.push(f)
    } catch (e) {
      logger.warn({ orgId, file: f, err: e instanceof Error ? e.message : String(e) }, 'An old safety copy could not be removed')
    }
  }
  return removed
}

/** A safety copy a person can restore. `files`: it has those its restore wrote over, or was about to. `mode`: of the restore it was made before. */
export interface SafetyCopy { filename: string; path: string; at: Date; mode: string; bundleDate?: string; by?: string; files: boolean }

/** #1812: the safety copies that are there, the newest first: only those a restore of this organisation recorded. `path` is what a restore names as its source. */
export async function safetyCopies(orgId: string): Promise<SafetyCopy[]> {
  const there = new Set(await readdir(join(bundleDir(orgId), 'safety')).catch(() => /* it never restored */ [] as string[]))
  const runs = await RestoreRun.find({ orgId, safetyFilename: { $in: [...there] } }, { safetyFilename: 1, mode: 1, startedAt: 1, bundleDate: 1, actorEmail: 1 }).sort({ startedAt: -1 }).lean().exec()
  return runs.map(r => ({
    filename: r.safetyFilename!, path: `safety/${r.safetyFilename}`, at: r.startedAt, mode: r.mode, bundleDate: r.bundleDate, by: r.actorEmail,
    files: there.has(r.safetyFilename!.replace(/\.ndjson\.zst$/, FILES_END)),
  }))
}
const STAMPED = '2026-01-01T00-00-00-000Z.ndjson.zst'.length

/** The organisations with an upload on its way, and what it says it will take. */
const arriving = new Map<string, number>()
/** All of it, this one's too: what of it has come already is counted twice, on the side of the disk. */
const onTheirWay = () => [...arriving.values()].reduce((a, b) => a + b, 0)
const refusal = (code: string, message: string) => Object.assign(new Error(message), { code })

/**
 * Makes room for one more upload and lets it in, or refuses in words: one at a time for an organisation, and only while the disk
 * keeps its reserve. Call what it answers when the upload has ended, however it did.
 */
export async function admitUpload(orgId: string, bytes: number): Promise<() => void> {
  if (arriving.has(orgId)) throw refusal('backup_upload_running', 'Another bundle of this organisation is being uploaded right now. Wait until it has arrived')
  arriving.set(orgId, bytes)
  const over = backupBegins() // FR-20.150: an update waits for it
  try {
    await pruneUploads(orgId, UPLOADS_KEPT - 1)
    // Never less than the database's own (`leftForDatabase`): a person can send the file again, or free some room first.
    const room = { needBytes: onTheirWay(), freeBytes: await uploadsDisk.free(), floorBytes: Math.min(LEAVE_FREE_BYTES, (await uploadsDisk.size()) * LEAVE_FREE_PART) }
    if (room.freeBytes - room.needBytes < room.floorBytes) {
      throw Object.assign(refusal('backup_upload_no_room', `That bundle needs ${roomSaid(room)} and the shop's own files`), { room })
    }
  } catch (e) {
    arriving.delete(orgId)
    over()
    throw e
  }
  return () => {
    arriving.delete(orgId)
    over()
  }
}
