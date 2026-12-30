import { randomBytes } from 'node:crypto'
import { BackupRun, Org } from 'db/models'
import { homeScope } from 'db/home/home'
import type { BackupDestinationResult } from './backup-destinations.service.js'
import { BackupFolderSilent, folderAt } from './backup-folder.js'
import { roomBeforeUpdate, roomOfNights } from './backup-room.js'
import { runBackupForOrg } from './backup-runner.service.js'
import { asABackup } from './backups-in-work.js'
import { roomSaid } from './upload-disk.js'
import { orgLocalParts } from '../digest/digest-time.js'
import { zoneOrBulgarian } from '../local-day.js'

/**
 * FR-20.20 (plan step P1-8d): the backup a master takes before it switches to a new version.
 *
 * "A backup first, then migrations, then a health check." The update helper asks for it, through
 * the supervisor and this API's control socket, after the new version is downloaded and verified
 * and just before the switch: the OLD version, which is known to work, backs up the data the new
 * one is about to migrate. No backup, no switch (the helper's rule): the version is tried again at
 * a later chance, and downloaded again for it, since the helper's next run removes a version it did
 * not switch to.
 *
 * - Every org homed on this node, each its own bundle: the rows (`variant: 'data'`), which is what
 *   a migration changes. The files are not touched by one, and the nightly run carries them.
 * - Written where every backup goes (the PV and its local copy, FR-20.21, then the off-site
 *   destinations) under its own claim and file name, so it never takes or overwrites a night's.
 * - Mailed to nobody: an update a week would otherwise put a sealed bundle in the digest
 *   recipient's inbox each time.
 */
export interface PreUpdateBackup {
  ok: boolean
  runs: Array<{ orgId: string; slug?: string; status: string; reason?: string; filename?: string; bytes?: number }>
}

/**
 * The stamp of one backup before an update, which names both its claim and its file (#981).
 *
 * ⚠ Unique to each call, not just to its second. The run is forced, and two forced builders on one
 * claim and one file race: the second takes the first one's claim over and writes the same file,
 * and the row's recorded sha256 may then describe neither. The update helper asks once per switch,
 * but `lgr-server backup now` can be asked twice within a second. The field lanes did that, and the
 * second backup wrote over the first one's file. The milliseconds and a random tail make each
 * stamp unique, and the second still comes first, so the stamps sort as they did.
 */
export function preUpdateStamp(now: Date, tail = randomBytes(3).toString('hex')): string {
  const iso = now.toISOString()
  return `pre-update-${iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${iso.slice(20, 23)}-${tail}`
}

const orgsHere = async (): Promise<any[]> => Org.find({ ...(await homeScope('_id')) }, { _id: 1, slug: 1, settings: 1 }).lean().exec()

/** What the update helper hears of the room, and how much has to be freed where there is none. */
export type UpdateRoom = { ok: true } | { ok: false; reason: string }

/** Begins as every claim before an update does, so that the page and the mail say it of the update (`roomTold`). One a day, however often it is tried. */
const NO_ROOM_CLAIM = 'pre-update-room'

/**
 * #1799: is there room for the new version and the backup before it? The helper asks before it downloads: on a disk that had settled at what
 * stays free for the database the version was downloaded and unpacked first, the backup found no room, and so again at every try. Older
 * nights give way for both. Where they cannot give it, nothing is downloaded or removed, and each organisation's page and mail say how much
 * to free.
 */
export async function roomForUpdate(version: { peakBytes: number; staysBytes: number }, now = new Date()): Promise<UpdateRoom> {
  const orgs = await orgsHere()
  const room = await roomBeforeUpdate(orgs.map(org => String(org._id)), version)
  if (!room) return { ok: true }
  const reason = `the new version and the backup before it need ${roomSaid(room)}`
  for (const org of orgs) {
    const orgId = String(org._id)
    const { date } = orgLocalParts(now, zoneOrBulgarian(org.settings?.timezone))
    const nights = await roomOfNights(orgId, 'full')
    await BackupRun.updateOne(
      { orgId, kind: 'full', date, claimKey: NO_ROOM_CLAIM },
      { $set: { status: 'failed', source: 'manual', variant: 'data', reason, reasonCode: 'no_room', startedAt: now, failedAt: now, completedAt: null, ...(nights ? { room: { ...nights, ...room } } : {}) } },
      { upsert: true },
    ).exec()
  }
  return { ok: false, reason }
}

/** The same backup, asked for by a person (`lgr-server backup now`): an update waits for it, as for any other (FR-20.150). */
export const backupByHand = (): Promise<PreUpdateBackup> => asABackup(() => backupBeforeUpdate())

/** How long the whole of it may take. ⚠ Under the two hours for which the supervisor and its helper wait, so that they hear why. */
export const beforeUpdate = { limitMs: 110 * 60_000 }
/** Those that were given up and have not ended. */
const left = new Set<Date>()

/**
 * #1883: it answers in time, whatever hangs. ⚠ A copy that the backup folder does not take fails it, though the bundle is on this server's
 * disk: the update waits for the backup that belongs before it, the next night tries again, and a person may go on without
 * (`update apply --no-backup`). One given up that still hangs is not joined by another.
 */
export async function backupBeforeUpdate(now = new Date()): Promise<PreUpdateBackup> {
  const orgs = await orgsHere()
  const runs: PreUpdateBackup['runs'] = []
  const failed = (org: any, reason: string) => runs.push({ orgId: String(org._id), slug: org.slug, status: 'failed', reason })
  const said = () => ({ ok: runs.every(r => r.status !== 'failed' && r.status !== 'not_run'), runs: [...runs] })
  const [before] = left
  if (before && orgs.length) {
    failed(orgs[0], `the backup before an update that began at ${before.toISOString()} has not ended: restart the server at a quiet moment`)
    return said()
  }
  const over = new AbortController()
  const taking = backUpEach(orgs, now, runs, over.signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), beforeUpdate.limitMs) })
  try {
    if ((await Promise.race([taking, late])) !== 'late') return said()
  } finally {
    clearTimeout(timer)
  }
  const folder = folderAt(over.signal)
  failed(orgs[Math.min(runs.length, orgs.length - 1)], folder ? new BackupFolderSilent(folder, ' in time').message : `the backup has not ended after ${Math.round(beforeUpdate.limitMs / 60_000)} minutes`)
  const answer = said()
  left.add(now)
  void taking.finally(() => left.delete(now))
  over.abort()
  return answer
}

/** One after the other, each outcome put into `runs`: until one finds that the backup folder does not answer, or `signal` is aborted. */
async function backUpEach(orgs: any[], now: Date, runs: PreUpdateBackup['runs'], signal: AbortSignal): Promise<void> {
  // One stamp for the whole run: the bundles of one update share it, and no other run does.
  const stamp = preUpdateStamp(now)
  for (const org of orgs) {
    if (signal.aborted) return
    const orgId = String(org._id)
    try {
      const { date } = orgLocalParts(now, zoneOrBulgarian(org.settings?.timezone)) // #1402: never UTC
      const outcome: any = await runBackupForOrg(orgId, date, {
        kind: 'full',
        variant: 'data',
        source: 'manual',
        force: true,
        claimKey: stamp,
        filenameSuffix: stamp,
        mail: false,
        // #1790: without it the server would never be updated once its disk is full. It is rows alone: a night at most.
        olderGiveWay: true,
        // FR-20.126 (B47 mend): what the restore reads it by, never its file name (`restore-newer.ts`).
        reason: 'pre-update',
        signal,
      })
      const silent = outcome?.destinations?.find((d: BackupDestinationResult) => d.silent)
      runs.push({
        orgId,
        slug: org.slug,
        status: silent ? 'failed' : outcome?.status ?? 'not_run',
        reason: silent?.reason ?? outcome?.reason,
        filename: outcome?.filename,
        bytes: outcome?.bytes,
      })
      if (silent) return
    } catch (e: any) {
      runs.push({ orgId, slug: org.slug, status: 'failed', reason: e?.message || 'the backup failed' })
    }
  }
}
