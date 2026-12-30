/**
 * The names of our own (`ownName`, `.<id>.part`) that a server which ended in the middle left among an organisation's files (#1812): nothing
 * else ever takes one away. Once a day each is looked at, and this DELETES. One goes only where all of this holds:
 *
 * - it is such a name, to the letter, outside `backups/` (which has its own: `pruneUploads`), and nothing touched it for a day;
 * - the same bytes stand under a real name, and a row that names it says that these are its bytes: a person opens them there;
 * - the organisation's home is here, and no restore, move or import of it is at work.
 *
 * ⚠ Any other stays, for good: it can be all there is of a paper. It is logged once.
 */
import { lstat, readdir, rm } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { config } from 'config'
import { assertHomeIsHere, homeScope } from 'db/home/home'
import { DocFile, FencedExport, File as FileModel, LIVE_MOVE_STATES, NodeState, Org, OrgMove } from 'db/models'
import { logger } from '../../logger/logger.js'
import { restoreAtWork } from '../backup/restore-alive.js'
import { shaOf } from '../backup/whole-file.js'
import { movesInWork } from '../move/moves-in-work.js'
import { isOwnName } from './place-file.js'
import { resolveStored } from './stored-path.js'

const DAY_MS = 24 * 60 * 60 * 1000
/** A look a day: the tick comes every few hours, and not to the minute. */
const EVERY_MS = 23 * 60 * 60 * 1000
const IMPORT_AT_WORK = ['requested', 'running']

const stateId = (orgId: string) => `private-names:${orgId}`

/** One look at each organisation whose last is a day ago. How many it took. Never throws for one of them. */
export async function sweepPrivateNames(now = new Date()): Promise<number> {
  let taken = 0
  for (const { _id } of await Org.find(await homeScope('_id'), { _id: 1 }).lean()) {
    try { taken += await sweepOrg(String(_id), now) } catch (err) {
      logger.warn({ err, orgId: String(_id) }, 'the names a stopped server left among the files could not be looked at')
    }
  }
  return taken
}

async function sweepOrg(orgId: string, now: Date): Promise<number> {
  const last = (await NodeState.findById(stateId(orgId)).lean())?.value as { at?: Date; kept?: string[] } | undefined
  if (last?.at && now.getTime() - new Date(last.at).getTime() < EVERY_MS) return 0
  const root = join(config.upload.dir, orgId)
  const kept: string[] = []
  let taken = 0
  let bytes = 0
  for (const path of await ownNamesIn(root)) {
    const it = await about(path)
    if (!it || now.getTime() - it.touched < DAY_MS) continue
    const opened = await isOpenedElsewhere(orgId, path)
    // Asked before each: what has begun since the last one changes the rows and the files. The next tick looks again.
    if (!(await isAtRest(orgId))) return taken
    if (!opened) { kept.push(relative(root, path).split(sep).join('/')); continue }
    await rm(path)
    taken++
    bytes += it.size
  }
  const known = new Set(last?.kept)
  const news = kept.filter(p => !known.has(p))
  if (taken) logger.info({ orgId, taken, bytes }, 'names a stopped server left among the files are taken away: each paper is opened under its own')
  if (news.length) logger.warn({ orgId, kept: news.slice(0, 50), count: news.length }, 'a stopped server left files that no row opens under another name: they stay')
  await NodeState.updateOne({ _id: stateId(orgId) }, { $set: { 'value.at': now, 'value.kept': kept.slice(0, 1000) } }, { upsert: true })
  return taken
}

/** Each of our own names in an organisation's folder but its backups. */
async function ownNamesIn(root: string): Promise<string[]> {
  const found: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e })
  for (const top of entries) {
    if (top.name.toLowerCase() === 'backups') continue
    if (top.isDirectory()) {
      for (const e of await readdir(join(root, top.name), { withFileTypes: true, recursive: true })) if (e.isFile() && isOwnName(e.name)) found.push(join(e.parentPath, e.name))
    } else if (top.isFile() && isOwnName(top.name)) found.push(join(root, top.name))
  }
  return found
}

/** ⚠ The change time too: a second name of an old paper has the paper's own dates, and only that one is of the moment it was given. */
async function about(path: string): Promise<{ size: number; touched: number } | null> {
  const s = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e })
  // Of somebody at work just now: it is gone again.
  return s && { size: s.size, touched: Math.max(s.mtimeMs, s.ctimeMs, s.birthtimeMs) }
}

/** Whether a row opens these very bytes under a real name. A document in the archive of its year does not count: its file is not there. */
async function isOpenedElsewhere(orgId: string, path: string): Promise<boolean> {
  const sum = await shaOf(path)
  const [docs, files] = await Promise.all([
    DocFile.find({ orgId, currentChecksum: sum, archived: { $ne: true } }, { currentPath: 1 }).lean(),
    FileModel.find({ orgId, sha256: sum, storageProvider: { $in: ['local', null] } }, { storagePath: 1 }).lean(),
  ])
  for (const stored of new Set([...docs.map(d => d.currentPath), ...files.map(f => f.storagePath)])) {
    let there: string
    try { there = resolveStored(stored, orgId) } catch { continue /* a path that is no place here opens nothing */ }
    // ⚠ Read, never believed: the row can be of bytes that are gone.
    if (!isOwnName(basename(there)) && await shaOf(there).catch(() => /* nothing opens there */ null) === sum) return true
  }
  return false
}

/** Whether nothing that changes an organisation's rows and files together is at work, and its home is here. */
async function isAtRest(orgId: string): Promise<boolean> {
  if (!(await assertHomeIsHere(orgId, { fresh: true }).then(() => true, () => false))) return false
  if (await restoreAtWork(orgId) || (await movesInWork()).length) return false
  const [move, fenced, kept] = await Promise.all([
    OrgMove.exists({ orgId, state: { $in: LIVE_MOVE_STATES } }),
    FencedExport.exists({ orgId, 'import.state': { $in: IMPORT_AT_WORK } }),
    NodeState.exists({ _id: /^kept-import:/, 'value.orgId': orgId, 'value.state': { $in: IMPORT_AT_WORK } }),
  ])
  return !move && !fenced && !kept
}
