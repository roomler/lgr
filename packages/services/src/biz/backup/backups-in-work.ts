/**
 * FR-20.150: the backups at work in this process, from memory only. A handover's drain waits for one no longer than its five
 * seconds, and a restart cuts it, so the supervisor asks before either begins (`backupsInWorkSecs` of the API's status,
 * `packages/server/src/updates.rs`): the update waits for the backup, and a backup never waits for an update. A restore, the upload
 * of a backup and `lgr-server backup now` are among them: cut, each is made again from its start, or by a person.
 *
 * ⚠ The backup taken before an update is not one of them: the helper that waits for it is the one that switches.
 * ⚠ What begins here has its name in `packages/server/src/install.rs#BACKUPS`, by which a try that it held is known.
 */
let nextId = 0
const began = new Map<number, number>()

/** For how many whole seconds each has run, the oldest first, on a clock that a correction of the machine's does not move. */
export const backupsInWorkSecs = (now = performance.now()): number[] =>
  [...began.values()].map(at => Math.max(0, Math.floor((now - at) / 1000))).sort((a, b) => b - a)

/** One begins: what ends it, for good at its first call. */
export function backupBegins(): () => void {
  const id = ++nextId
  began.set(id, performance.now())
  return () => { began.delete(id) }
}

/** `run`, one of them until it settles, either way. */
export async function asABackup<T>(run: () => Promise<T>): Promise<T> {
  const over = backupBegins()
  try {
    return await run()
  } finally {
    over()
  }
}
