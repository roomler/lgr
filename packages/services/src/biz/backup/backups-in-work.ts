/**
 * FR-20.150: the backups at work in this process, from memory only. A handover's drain waits for one no longer than its five
 * seconds, so the supervisor asks before it begins (`backupsInWork` of the API's status, `packages/server/src/updates.rs`):
 * the update waits for the backup, and a backup never waits for an update.
 *
 * ⚠ The backup taken before an update is not one of them: the helper that waits for it is the one that hands over.
 */
let atWork = 0

/** How many are at work now. */
export const backupsInWork = (): number => atWork

/** One begins: what ends it, for good at its first call. */
export function backupBegins(): () => void {
  atWork++
  let over = false
  return () => {
    if (!over) atWork--
    over = true
  }
}
