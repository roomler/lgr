import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'

/**
 * #1883: a visit to the backup folder (`BACKUP_LOCAL_PATH`), bounded. It may be a share, and a call on a share whose server went away
 * may block for good (NFS `hard`, CIFS). ⚠ Nothing ends such a call, and it keeps one of the process's few threads for files: as many as
 * the machine has processors, and with none left no file is read and nobody signs in.
 *
 * So the folder has ONE turn, and every call on it is made in that turn, whoever makes it: a night's copy, the mark of the legal numbers
 * each minute. A dead folder then holds one thread, however many visits and nights go by. Who comes while a call hangs there is refused
 * at once; once it comes back the folder is visited again.
 */
export const folderLimits = {
  /** How long one step may take: a disk that has to start, a slow network's megabytes. Not the whole visit: a night's files are gigabytes. */
  answerMs: 5 * 60_000,
}

/** ⚠ The update helper knows it by these words (`packages/server/src/install.rs#FOLDER_SILENT`), with the folder behind them. */
export const FOLDER_SILENT = 'the backup folder does not answer: '

export class BackupFolderSilent extends Error {
  constructor(base: string, more = '', then = '') {
    super(`${FOLDER_SILENT}${base}${more}. Turn on the device it is on, or connect it again${then}`)
    this.name = 'BackupFolderSilent'
  }
}

/** Where a call has hung before this visit: a folder that was mounted anew is known by its mount, and a restart ends it in any case. */
const STILL = '; if it answers and this stays, restart the server at a quiet moment'

/** One call on the folder, in its turn. `cleanup`: made though the visit was given up, to close or remove what it left. */
export type AtFolder = <T>(call: () => Promise<T>, cleanup?: 'cleanup') => Promise<T>

export interface VisitLimits {
  /** Ends the visit. */
  signal?: AbortSignal
  /** The whole visit's limit, for one that somebody waits for. Without it each step has `folderLimits.answerMs`. */
  wholeMs?: number
}

/** A folder's turn. */
interface Turn {
  last: Promise<void>
  /** How many are in it, the one whose call runs among them. */
  inIt: number
  /** Since when a call runs there, and the longest limit it has outlasted. */
  since?: number
  silentMs: number
}
const turns = new Map<string, Turn>()
/** The folder each caller with a limit of its own is at. */
const at = new WeakMap<AbortSignal, string>()

/** The folder that the work under `signal` is at now. */
export const folderAt = (signal: AbortSignal): string | undefined => at.get(signal)

/** An object, so that a test can mount a folder anew. */
export const mounts = {
  /**
   * The mount that holds `path`, by Linux's own list, which asks no share; '' where there is none (Windows, whose calls on a share end by
   * themselves). A folder mounted anew under its path has another, and the call that hangs belongs to the one before. ⚠ `path` as it is
   * written: a link is not followed, since that asks the disk.
   */
  of(path: string): string {
    let list = ''
    try {
      list = readFileSync('/proc/self/mountinfo', 'utf8')
    } catch { /* not Linux */ }
    return mountIn(list, resolve(path))
  },
  /** The process's threads for files (`config.rs` gives a master's at least 8). */
  threads: () => Number(process.env.UV_THREADPOOL_SIZE) || availableParallelism(),
}

/** The deepest mount above `path` in a `mountinfo`, the last of those at one place. */
export function mountIn(list: string, path: string): string {
  let found = ''
  let depth = 0
  for (const line of list.split('\n')) {
    const [id, , dev, , point] = line.split(' ')
    if (!point) continue
    const dir = point.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    if (dir.length >= depth && (path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`))) {
      found = `${id} ${dev}`
      depth = dir.length
    }
  }
  return found
}

/**
 * `visit`, whose every call on the folder goes through the `there` it is given. Rejects with {@link BackupFolderSilent} where a call, or the
 * wait for its turn, took too long, at once where one hangs there already, and once `signal` is aborted. ⚠ `there` throws once the visit was
 * given up: what was opened is closed in a `finally`, as `cleanup`.
 */
export async function atTheBackupFolder<T>(base: string, visit: (there: AtFolder) => Promise<T>, { signal, wholeMs }: VisitLimits = {}): Promise<T> {
  const limitMs = wholeMs ?? folderLimits.answerMs
  const mount = `${mounts.of(base)} ${base}`
  // Mounted anew, it may hang anew: never on the last thread.
  const hanging = [...turns].filter(([key, t]) => key !== mount && t.silentMs > 0).length
  if (hanging && hanging + 1 >= mounts.threads()) throw new BackupFolderSilent(base, '', STILL)

  let gaveUp: BackupFolderSilent | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let reject!: (e: BackupFolderSilent) => void
  const silent = new Promise<never>((_, no) => { reject = no })
  silent.catch(() => { /* it is thrown to whoever waits for the visit */ })
  const giveUp = (e: BackupFolderSilent) => { reject(gaveUp ??= e) }
  const wait = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const turn = turns.get(mount)
      if (turn?.since !== undefined) turn.silentMs = Math.max(turn.silentMs, limitMs)
      giveUp(new BackupFolderSilent(base))
    }, limitMs)
  }
  const there: AtFolder = async (call, cleanup) => {
    const goesOn = () => { if (gaveUp && !cleanup) throw gaveUp }
    goesOn()
    const turn = turns.get(mount) ?? { last: Promise.resolve(), inIt: 0, silentMs: 0 }
    if (turn.since !== undefined && Math.max(turn.silentMs, performance.now() - turn.since) >= limitMs) {
      giveUp(new BackupFolderSilent(base, '', STILL))
      goesOn()
    }
    turns.set(mount, turn)
    turn.inIt++
    const before = turn.last
    let over!: () => void
    turn.last = new Promise<void>(done => { over = done })
    const stepped = wholeMs === undefined && !gaveUp
    if (stepped) wait()
    try {
      await before
      goesOn()
      turn.since = performance.now()
      if (stepped && !gaveUp) wait()
      return await call()
    } finally {
      if (stepped) clearTimeout(timer)
      turn.since = undefined
      turn.silentMs = 0
      if (!--turn.inIt) turns.delete(mount)
      over()
    }
  }
  const cut = () => giveUp(new BackupFolderSilent(base, ' in time'))
  signal?.addEventListener('abort', cut)
  if (signal) at.set(signal, base)
  if (wholeMs !== undefined) wait()
  try {
    return await Promise.race([visit(there), silent])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cut)
    if (signal) at.delete(signal)
  }
}
