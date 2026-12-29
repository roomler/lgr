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

/**
 * What stays free while the server is updated (#1799): half of that. The new version lies on the disk beside the two that are kept until it
 * is confirmed, about an hour, and what was counted for a month of days is not needed for it: the journal and a checkpoint are 0.8 GiB, and
 * an index is built with more than its 0.5 GiB free. The nights go no lower than {@link leftForDatabase}, so a disk that has settled there
 * has the room for an update of 250 MB, packed, and its backup.
 */
export const leftForUpdate = async () => (await leftForDatabase()) / 2

/** What a refusal for want of room says in numbers. */
export interface RoomNumbers {
  needBytes: number
  freeBytes: number
  floorBytes: number
}

const MB = 1024 ** 2
const GB = 1024 ** 3

/**
 * How much a person has to free, never told as less than it is: to the next MB, from a GB on to the next tenth of one. At least 1 MB, since
 * a disk that something else filled for a moment may have the room again by now.
 */
export function toFree(r: RoomNumbers): number {
  const lacks = Math.max(r.needBytes + r.floorBytes - r.freeBytes, MB)
  return lacks > 1023 * MB ? Math.ceil(lacks / GB * 10) / 10 * GB : Math.ceil(lacks / MB) * MB
}

/** A size as a person reads it, for the server's own English sentences. */
export function sizeSaid(bytes: number): string {
  const mb = bytes / MB
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : mb < 1 ? 'less than 1 MB' : `${Math.round(mb)} MB`
}

/** "… 8 MB, and 1.5 GB are free on this server's disk, where 2.0 GB have to stay free for the database: at least 520 MB have to be freed". */
export const roomSaid = (r: RoomNumbers) =>
  `${sizeSaid(r.needBytes)}, and ${sizeSaid(r.freeBytes)} are free on this server's disk, where ${sizeSaid(r.floorBytes)} have to stay free for the database: at least ${sizeSaid(toFree(r))} have to be freed`
