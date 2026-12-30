/** What a master's supervisor last wrote of itself: `state/status.json`, every 30 s, beside the node's token (`status_file.rs`). */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { config } from 'config'

/** A status file older than this: the supervisor is not writing it. */
const STALE_MS = 2 * 60_000

/** What it last wrote, however old, or null. */
export async function readSupervisor(): Promise<any> {
  const token = config.outbox.tokenFile
  try {
    return token ? JSON.parse(await readFile(join(dirname(token), 'status.json'), 'utf8')) : null
  } catch {
    return null
  }
}

/** Whether what it wrote is of now. */
export function supervisorFresh(sup: any, now = Date.now()): boolean {
  return !!sup?.writtenAt && now - new Date(sup.writtenAt).getTime() < STALE_MS
}
