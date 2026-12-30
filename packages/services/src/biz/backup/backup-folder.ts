/**
 * #1883: a visit to the backup folder (`BACKUP_LOCAL_PATH`), bounded. It may be a share, and a call on a share whose server went away
 * may block for good (NFS `hard`, CIFS). ⚠ Nothing ends such a call, and it keeps one of the process's few threads for files. So the
 * visit is left to it, and while one is left no other begins: one thread is lost, however many nights go by. Once the call comes back,
 * the visit ends at its next step and takes its half copy away, and the folder is visited again.
 */
export const folderLimits = {
  /** How long one step may take: a disk that has to start, a slow network's megabyte. Not the whole visit: a night's files are gigabytes. */
  answerMs: 5 * 60_000,
}

/** ⚠ The update helper knows it by these words (`packages/server/src/install.rs#FOLDER_SILENT`), with the folder behind them. */
export const FOLDER_SILENT = 'the backup folder does not answer: '

export class BackupFolderSilent extends Error {
  constructor(base: string, more = '') {
    super(`${FOLDER_SILENT}${base}${more}. Turn on the device it is on, or connect it again`)
    this.name = 'BackupFolderSilent'
  }
}

/** The folders with a visit that was given up and has not come back. */
const left = new Map<string, number>()
/** The folder each caller with a limit of its own is at. */
const at = new WeakMap<AbortSignal, string>()

/** The folder that the work under `signal` is at now. */
export const folderAt = (signal: AbortSignal): string | undefined => at.get(signal)

/**
 * `visit`, which says `alive()` after each step on the folder. Rejects with {@link BackupFolderSilent} where one took too long, where an
 * earlier visit still hangs, and once `signal` is aborted. ⚠ `alive()` throws once the visit was given up: what it opened is closed in a
 * `finally`.
 */
export async function atTheBackupFolder<T>(base: string, visit: (alive: () => void) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (left.has(base)) throw new BackupFolderSilent(base)
  let gaveUp: BackupFolderSilent | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let giveUp!: (e: BackupFolderSilent) => void
  const silent = new Promise<never>((_, reject) => { giveUp = e => { gaveUp ??= e; reject(e) } })
  const alive = () => {
    if (gaveUp) throw gaveUp
    clearTimeout(timer)
    timer = setTimeout(() => giveUp(new BackupFolderSilent(base)), folderLimits.answerMs)
  }
  const cut = () => giveUp(new BackupFolderSilent(base, ' in time'))
  signal?.addEventListener('abort', cut)
  if (signal) at.set(signal, base)
  alive()
  const visiting = visit(alive)
  try {
    return await Promise.race([visiting, silent])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cut)
    if (signal) at.delete(signal)
    if (gaveUp) {
      left.set(base, (left.get(base) ?? 0) + 1)
      const back = () => {
        const more = left.get(base)! - 1
        if (more) left.set(base, more)
        else left.delete(base)
      }
      visiting.then(back, back)
    }
  }
}
