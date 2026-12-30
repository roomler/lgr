import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { config, nodeRole } from 'config'
import { BackupRun, Org, RestoreRun, type IBackupRoom } from 'db/models'
import { homeScope } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { bundleDir } from './backup-bundle.service.js'
import { sizeToPack } from './backup-files.service.js'
import { mayGiveWay, NIGHTS_THAT_STAY, nightsAmong, takeAway } from './backup-retention.js'
import { pruneSafety, pruneUploads } from './backup-uploads.js'
import { STOPPED_AFTER_MS } from './restore-alive.js'
import { leftForDatabase, leftForUpdate, roomSaid, uploadsDisk, type RoomNumbers } from './upload-disk.js'

/**
 * #1790: a backup never takes the room the database needs, and where the disk has none for the next one the oldest give way.
 *
 * Before a backup is made it is asked whether it can fit at all, with what may go counted in: where it cannot, it fails in words, and
 * nothing was written or removed. Where it can, nothing goes yet either. An old backup goes at the moment the disk needs its room, while the new
 * one is being written, one at a time. So a backup that fails for another reason has cost none, or no more than it had written, and the
 * room is there for the next try. The rows are made and read back first, which is where most of that would show.
 *
 * #1799: and none goes for nothing. What is needed is what is still to be written, no more; where all that may go cannot give it, none goes.
 */

/** A backup, or a restore's safety copy, for which the disk has no room. Its words have the numbers on a shop's own server: lgrai.app's disk is nobody's to know. */
export class NoRoomError extends Error {
  readonly code = 'backup_no_room'
  constructor(readonly room: RoomNumbers, /** Whether it was seen before anything was written. */ readonly before: boolean) {
    super(nodeRole() === 'master' ? `this backup needs ${roomSaid(room)}` : 'this server has not enough free disk space for this backup')
  }
}

export interface BackupRoom {
  needBytes: number
  /** What it leaves free for the database. */
  floorBytes: number
  /** Asked before each piece is written. Makes room where that is this backup's to do, and throws a {@link NoRoomError} where there is none. */
  beforeWriting(bytes: number): Promise<void>
}

export interface RoomAsk {
  kind: 'full' | 'delta'
  /** Whether it carries files, and of which tree (`buildFilesSidecar`). */
  files?: 'org' | 'docs'
  /**
   * Whether older backups may go for it: a night and a backup before an update. A press of a button and a restore take nobody's night:
   * they are refused in words, and the person decides.
   */
  olderGiveWay: boolean
  /** A backup before an update: it may go down to {@link leftForUpdate}, since the version it is taken for lies on the disk by then (#1799). */
  beforeUpdate?: boolean
  /** The backup itself, by its day and what stands behind it in its name. */
  making?: { day: string; suffix: string }
}

/** The disk is asked again after so many bytes at most; sooner where what stays free is less than eight times that, and near the floor. */
const STEP_BYTES = 4 * 1024 ** 2
const stepFor = (floorBytes: number) => Math.min(STEP_BYTES, floorBytes / 8)

/**
 * What the rows of a backup take, by the last one's figures: the bundle, and while it is written the rows that wait beside it on the disk,
 * quickly packed (about a tenth of what they are). A first one is held by {@link BackupRoom.beforeWriting} alone.
 */
export async function roomForRows(orgId: string): Promise<{ bundle: number; making: number }> {
  const last: any = await BackupRun.findOne({ orgId, status: 'completed', bytes: { $gt: 0 } }, { bytes: 1, 'collections.bytes': 1 }).sort({ startedAt: -1 }).lean().exec()
  const plain = (last?.collections ?? []).reduce((n: number, c: any) => n + (c.bytes || 0), 0)
  const bundle = Math.ceil((last?.bytes ?? 0) * 1.1)
  return { bundle, making: bundle + Math.ceil(plain / 8) }
}

/** What the files will take: what they took last, and what came since, never more than all of them. What a shop keeps does not pack smaller. */
async function roomForFiles(orgId: string, tree: 'org' | 'docs'): Promise<number> {
  const last: any = await BackupRun.findOne({ orgId, status: 'completed', filesBytes: { $gt: 0 } }, { filesBytes: 1, startedAt: 1 }).sort({ startedAt: -1 }).lean().exec()
  const size = await sizeToPack(orgId, tree === 'org', last?.startedAt)
  return Math.ceil(Math.min(size.all, last ? last.filesBytes + size.changed : Infinity) * 1.02)
}

/** Whose backups may give way: on a shop's own server every organisation's on its disk, on lgrai.app nobody's but one's own. */
async function sharing(orgId: string): Promise<string[]> {
  if (nodeRole() !== 'master') return [orgId]
  const orgs = await Org.find({ ...(await homeScope('_id')) }, { _id: 1 }).lean().exec()
  return [...new Set([orgId, ...orgs.map((o: any) => String(o._id))])]
}

interface Giver { orgId: string; takes: number; ways: Array<{ names: string[]; bytes: number }> }

/** What each organisation's backups take on the disk, and which of them may go, in their order. */
async function giversTo(orgId: string, ask: RoomAsk): Promise<Giver[]> {
  const givers: Giver[] = []
  for (const id of await sharing(orgId)) {
    const names = await readdir(bundleDir(id)).catch(() => /* it has none */ [] as string[])
    const size = new Map<string, number>()
    for (const name of names) size.set(name, await stat(join(bundleDir(id), name)).then(s => (s.isFile() ? s.size : 0), () => 0))
    // One that is being inspected or restored is read to the end.
    const read = new Set<string>((await RestoreRun.distinct('source.filename', { orgId: id, status: 'running', aliveAt: { $gte: new Date(Date.now() - STOPPED_AFTER_MS) } }).exec()) as string[])
    givers.push({
      orgId: id,
      takes: [...size.values()].reduce((a, b) => a + b, 0),
      ways: mayGiveWay(names, ask.kind, id === orgId ? ask.making : undefined)
        .filter(way => !way.some(name => read.has(name)))
        .map(way => ({ names: way, bytes: way.reduce((n, name) => n + size.get(name)!, 0) })),
    })
  }
  return givers
}

/** One at a time makes room: two would each take away for the same bytes. */
let making: Promise<unknown> = Promise.resolve()
function alone<T>(work: () => Promise<T>): Promise<T> {
  const turn = making.then(work)
  making = turn.catch(() => { /* its own caller hears it */ })
  return turn
}

/** What room is made for. */
interface Wanted {
  floorBytes: number
  /** What is written next. */
  nextBytes: number
  /** All that is still to be written, as far as it is known. */
  restBytes: number
  /** What is left alone besides, where older backups can give it. */
  marginBytes: number
}

/** `yes`: what may go gives the margin too, or it is there. `no`: it cannot. `stuck`: one was removed and its room did not come free. */
type MarginKept = 'yes' | 'no' | 'stuck'

/**
 * Takes older backups away until there is room for what is wanted: each time the next one of the organisation whose backups take the
 * most room, so that those that share a disk come to about the same, and nobody pays for another's files.
 *
 * ⚠ None goes where all of them together cannot give what is still to be written, nor for the margin where they cannot give that besides
 * (#1799): on a disk within a few MB of the floor a small organisation lost eleven nights for it, and the backup failed all the same.
 */
async function makeRoom(givers: Giver[], forOrg: string, want: Wanted): Promise<MarginKept> {
  for (;;) {
    const free = await uploadsDisk.free()
    const mayGo = givers.flatMap(g => g.ways).reduce((n, way) => n + way.bytes, 0)
    const canGive = (margin: number) => free + mayGo >= want.floorBytes + margin + Math.max(want.nextBytes, want.restBytes)
    const kept = canGive(want.marginBytes)
    const wanted = want.floorBytes + (kept ? want.marginBytes : 0) + want.nextBytes
    if (free >= wanted || !(kept || canGive(0))) return kept ? 'yes' : 'no'
    const giver = givers.filter(g => g.ways.length).sort((a, b) => b.takes - a.takes)[0]
    const way = giver?.ways.shift()
    if (!giver || !way) return kept ? 'yes' : 'no'
    const removed = await takeAway(giver.orgId, way.names)
    if (removed.length < way.names.length) continue
    giver.takes -= way.bytes
    logger.warn({ orgId: giver.orgId, for: forOrg, removed, bytes: way.bytes, freeBytes: free, wantedBytes: wanted }, 'Backup: an older one gave way, the disk had no room for the next')
    if (!(await cameFree(free, way.bytes))) {
      logger.error({ orgId: giver.orgId, removed }, 'Backup: a backup was removed and its room did not come free (a snapshot of the disk, or a program that reads it): no other goes for this one')
      return 'stuck'
    }
  }
}

/** Whether the disk has the room of what was removed. Some say it only after a moment. */
async function cameFree(before: number, bytes: number): Promise<boolean> {
  for (let tries = 0; tries < 20; tries++) {
    if (await uploadsDisk.free() >= before + bytes / 2) return true
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return false
}

/**
 * The room for one backup, asked before anything of it is written: throws a {@link NoRoomError} where it cannot fit whatever goes.
 * Undefined where the disk does not say how much is free.
 */
export async function roomForBackup(orgId: string, ask: RoomAsk): Promise<BackupRoom | undefined> {
  if (await uploadsDisk.free() === Infinity) return undefined
  const floorBytes = ask.beforeUpdate ? await leftForUpdate() : await leftForDatabase()
  const rows = await roomForRows(orgId)
  // The rows no longer wait when the files are packed.
  const needBytes = Math.max(rows.making, rows.bundle + (ask.files ? await roomForFiles(orgId, ask.files) : 0))
  const lacks = async () => needBytes + floorBytes - await uploadsDisk.free()

  if (await lacks() > 0 && ask.olderGiveWay) {
    // What nobody misses goes first: what a server that ended left half written, and safety copies past those that are kept.
    for (const id of await sharing(orgId)) await pruneUploads(id)
    await pruneSafety(orgId)
  }
  const missing = await lacks()
  if (missing > 0) {
    const mayGo = ask.olderGiveWay ? (await giversTo(orgId, ask)).flatMap(g => g.ways).reduce((n, way) => n + way.bytes, 0) : 0
    if (mayGo < missing) throw new NoRoomError({ needBytes, freeBytes: await uploadsDisk.free(), floorBytes }, true)
  }

  // It leaves the room of one more backup of the rows alone too, where older ones can give it: a person's, or a restore's safety copy.
  let marginBytes = ask.beforeUpdate ? 0 : rows.making
  let mayTake = ask.olderGiveWay
  const step = stepFor(floorBytes)
  let written = 0
  /** What may be written before the disk is asked again. */
  let granted = 0
  /** What was written since the margin was looked after: at every step, as before #1799, so that a night never goes for it alone where none went. */
  let since = step
  return {
    needBytes,
    floorBytes,
    async beforeWriting(bytes) {
      since += bytes
      const look = since >= step
      if (look) since = 0
      if (look || bytes > granted) {
        const restBytes = needBytes - written
        const margin = look ? marginBytes : 0
        const nextBytes = look ? Math.max(bytes, Math.min(step, restBytes)) : bytes
        // ⚠ One reading for both questions. What was written just now comes to the disk between two of them: the first said that there is
        // room, the second that there is none, and the night failed with older ones beside it that would have given way.
        let freeBytes = await uploadsDisk.free()
        if (mayTake && freeBytes < floorBytes + margin + nextBytes) {
          const kept = await alone(async () => makeRoom(await giversTo(orgId, ask), orgId, { floorBytes, nextBytes, restBytes, marginBytes: margin }))
          if (kept === 'stuck') mayTake = false
          if (kept !== 'yes') marginBytes = 0
          freeBytes = await uploadsDisk.free()
        }
        if (freeBytes - bytes < floorBytes) throw new NoRoomError({ needBytes: Math.max(needBytes, written + bytes), freeBytes, floorBytes }, false)
        granted = Math.max(bytes, Math.min(step, freeBytes - floorBytes))
      }
      granted -= bytes
      written += bytes
    },
  }
}

/**
 * #1799: the room for an update, asked by the update helper before it downloads the version: what the version takes at most while it is
 * unpacked (`peakBytes`) and once it is (`staysBytes`), both 0 where it goes to another disk, and the backups before the switch. Older
 * backups give way for it as for a night, where they can give all of it. Null when there is room, else the numbers of what is missing.
 */
export async function roomBeforeUpdate(orgIds: string[], version: { peakBytes: number; staysBytes: number }): Promise<RoomNumbers | null> {
  if (await uploadsDisk.free() === Infinity) return null
  const floorBytes = await leftForUpdate()
  // One backup is made after the other, and each stays.
  let bundles = 0
  let waits = 0
  for (const id of orgIds) {
    const rows = await roomForRows(id)
    bundles += rows.bundle
    waits = Math.max(waits, rows.making - rows.bundle)
  }
  const needBytes = Math.max(version.peakBytes, version.staysBytes + bundles + waits)
  const lacks = async () => needBytes + floorBytes - await uploadsDisk.free()
  if (await lacks() > 0 && orgIds[0]) {
    for (const id of orgIds) {
      await pruneUploads(id)
      await pruneSafety(id)
    }
    const first = orgIds[0]
    await alone(async () => makeRoom(await giversTo(first, { kind: 'full', olderGiveWay: true }), first, { floorBytes, nextBytes: needBytes, restBytes: needBytes, marginBytes: 0 }))
  }
  return await lacks() > 0 ? { needBytes, freeBytes: await uploadsDisk.free(), floorBytes } : null
}

/** The system's own word that the disk, or the part of it that a quota gives this server, is full. */
const FULL = new Set(['ENOSPC', 'EDQUOT'])
export const isNoRoom = (e: any): boolean => e instanceof NoRoomError || FULL.has(e?.code)

/**
 * What stopped a backup, as a {@link NoRoomError} where the disk was full all the same: something else wrote to it faster than it is asked.
 * Asked once what the backup had written is gone, so that what is free is what the next try finds (#1799). Behind a quota that is nothing,
 * whatever the disk has.
 */
export async function whyItFailed(e: any, room: BackupRoom | undefined): Promise<any> {
  if (e instanceof NoRoomError) return e.before ? e : new NoRoomError({ ...e.room, freeBytes: await uploadsDisk.free() }, false)
  if (!isNoRoom(e) || !room) return e
  return new NoRoomError({ needBytes: room.needBytes, freeBytes: e.code === 'EDQUOT' ? 0 : await uploadsDisk.free(), floorBytes: room.floorBytes }, false)
}

/** Makes the safety copy of a restore within the room there is. It takes no backup away: the one that is restored may be among them. */
export async function withinSafetyRoom<T>(orgId: string, make: (beforeWriting?: BackupRoom['beforeWriting']) => Promise<T>): Promise<T> {
  let room: BackupRoom | undefined
  try {
    room = await roomForBackup(orgId, { kind: 'full', olderGiveWay: false })
    return await make(room?.beforeWriting)
  } catch (e) {
    const why = await whyItFailed(e, room)
    if (!(why instanceof NoRoomError)) throw e
    throw Object.assign(new Error(`the safety copy that a restore takes first needs ${roomSaid(why.room)}. Nothing was changed`), { code: 'restore_safety_no_room', room: why.room })
  }
}

/**
 * What a run says of the room for the nights, on a shop's own server: how many there are, how many are set, and for about how many the disk
 * has room, at what a night of all its organisations took last. Told while there is room, since then a person can still do something.
 * `tonight`: what this night took, whose run is not written yet.
 */
export async function roomOfNights(orgId: string, kind: 'full' | 'delta', tonight?: number): Promise<IBackupRoom | undefined> {
  const freeBytes = await uploadsDisk.free()
  if (nodeRole() !== 'master' || freeBytes === Infinity) return undefined
  const floorBytes = await leftForDatabase()
  const nights = nightsAmong(await readdir(bundleDir(orgId)).catch(() => /* it has none */ [] as string[]), kind)
  let nightBytes = 0
  for (const id of await sharing(orgId)) {
    if (id === orgId && tonight) {
      nightBytes += tonight
      continue
    }
    const last: any = await BackupRun.findOne({ orgId: id, kind, claimKey: 'scheduled', status: 'completed' }, { bytes: 1, filesBytes: 1 }).sort({ startedAt: -1 }).lean().exec()
    nightBytes += (last?.bytes ?? 0) + (last?.filesBytes ?? 0)
  }
  const keep = Math.max(config.backup.keepPerOrg, 1)
  const more = nightBytes ? Math.floor((freeBytes - floorBytes - (await roomForRows(orgId)).making) / nightBytes) : keep
  // Never told as fewer than those that stay whatever happens (#1799).
  const stay = Math.min(nights, NIGHTS_THAT_STAY)
  return { freeBytes, totalBytes: await uploadsDisk.size(), floorBytes, nightBytes, nights, keep, fits: Math.min(keep, Math.max(nights + more, stay)) }
}
