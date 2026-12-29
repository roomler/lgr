import { statfs } from 'node:fs/promises'
import { config } from 'config'

/** The disk of the uploads and the backups, or no limit where it does not say. An object, so that a test can stand a small disk in. */
export const uploadsDisk = {
  async free(): Promise<number> {
    return statfs(config.upload.dir).then(d => d.bavail * d.bsize, () => Infinity)
  },
  async size(): Promise<number> {
    return statfs(config.upload.dir).then(d => d.blocks * d.bsize, () => Infinity)
  },
}

/**
 * What stays free for the database, on whose disk a shop's server keeps its backups (#1790). No backup, no safety copy, no restore's
 * files and no upload goes below it.
 *
 * 2 GiB is what the database writes before anybody looks at the disk again: 0.3 GiB of journal files it makes in advance, up to
 * 0.5 GiB of pages a checkpoint writes anew before it lets the old ones go, the 0.5 GiB without which it builds no index (its own
 * limit, `indexBuildMinAvailableDiskSpaceMB`), and a month of a shop's days, twice 10 MB each. Without room for its journal it ends,
 * and the till with it. A tenth of a disk under 20 GiB, the least a server is installed on: what is left there is the shop's too.
 */
const DATABASE_BYTES = 2 * 1024 ** 3
const DATABASE_PART = 0.1
export async function leftForDatabase(): Promise<number> {
  return Math.min(DATABASE_BYTES, (await uploadsDisk.size()) * DATABASE_PART)
}

/** What a refusal for want of room says in numbers. */
export interface RoomNumbers {
  needBytes: number
  freeBytes: number
  floorBytes: number
}

/** A size as a person reads it, for the server's own English sentences. */
export function sizeSaid(bytes: number): string {
  const mb = bytes / 1024 ** 2
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : mb < 1 ? 'less than 1 MB' : `${Math.round(mb)} MB`
}

/** "… 8 MB, and 16 MB are free on this server's disk, of which 2 GB stay for the database". */
export const roomSaid = (r: RoomNumbers) =>
  `${sizeSaid(r.needBytes)}, and ${sizeSaid(r.freeBytes)} are free on this server's disk, of which ${sizeSaid(r.floorBytes)} stay for the database`
