/**
 * A master's own status page (FR-20.98, FR-20.50, plan step P3-8b), for an org's admins on the
 * server itself, offline above all, when nothing of it reaches lgrai.app:
 * - **the supervisor**, as it last wrote itself (`state/status.json`, every 30 s): its version, its
 *   children (mongod, the API), the uplink's two sockets and the mirror's pacing, the update, the
 *   data volume and the oplog's reach. Older than two minutes, the page says the supervisor is not
 *   writing;
 * - **the org on this server**: whether it is written here, its journal and how far lgrai.app's copy
 *   holds it (as lgrai.app last said, `/self`), its last backup, what waits for the internet, its
 *   fiscal devices and its desktops;
 * - **the Прил. 32 fields** (FR-20.50, т. 5, 7, 10–13), ready to copy: the trader re-files them within
 *   seven days of a change of topology (чл. 52з(1)). With them, where an inspector reaches the server
 *   (FR-20.47, P3-8e: `inspection.service.ts`).
 *
 * ⚠ One server may hold several orgs: an org's admin sees this org's licence, backups and devices,
 * never another's.
 */
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { config, nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { BackupRun, Desktop, FiscalDevice, OrgHome, Outbox, ReplEngine, ReplOrg } from 'db/models'
import { thisNode } from 'db/home/home'
import { currentLan } from '../desktop/desktop.service.js'
import { roomTold } from '../backup/backup-status.service.js'
import { lastSelfAnswer } from '../home/series-lock.service.js'
import { ENGINE_ID, unseededSince } from '../replication/capture.js'
import { JOURNALED_STATES, captureOn } from '../replication/engine.js'
import { inspectionOf, inspectionView, type TunnelReach } from './inspection.service.js'
import { ALARM_AT } from './node-alarms.js'
import { returnFailedOf } from './node.service.js'

/** A status file older than this: the supervisor is not writing it. */
const STALE_MS = 2 * 60_000
/** A desktop seen this recently is online. */
const ONLINE_MS = 5 * 60_000

const oid = (v: string) => new mongoose.Types.ObjectId(v)

function statusFile(): string | null {
  const token = config.outbox.tokenFile
  return token ? join(dirname(token), 'status.json') : null
}

/** #1850: why a socket's last try failed, where the page has words for it (`egress.rs#ProxyRefused`). */
const PROXY_CAUSES = ['proxy_login', 'proxy_login_network', 'proxy_refused']

/**
 * The proxy that refuses this server, by either socket's last try. ⚠ Only a cause the page knows: the error itself names
 * the proxy's address, and stays in `lgr-server status` and the log.
 */
function proxyCauseOf(sup: any): string | null {
  return [sup?.uplink?.interactive?.cause, sup?.uplink?.bulk?.cause].find(c => PROXY_CAUSES.includes(c)) ?? null
}

/** host:port of the database, as the API reaches it: what Прил. 32 calls the DB address. */
function databaseAddress(): string | null {
  try {
    const u = new URL(config.mongodb.uri)
    return u.host || null
  } catch {
    return null
  }
}

/** What the supervisor last wrote of itself, or null. */
async function readSupervisor(): Promise<any> {
  const file = statusFile()
  try {
    return file ? JSON.parse(await readFile(file, 'utf8')) : null
  } catch {
    return null
  }
}

function reachOf(sup: any, orgId: string): TunnelReach {
  const org = (lastSelfAnswer()?.body?.orgs ?? []).find((o: any) => o?.id === orgId)
  return { linkLevel: sup?.registration?.linkLevel ?? null, address: typeof org?.address === 'string' ? org.address : null }
}

/**
 * #1287, "The turn": whether the version this server runs is still on its own trial, by the word the supervisor's status
 * says (`apiWatch.underWatch`, B44): its API has not yet served its five clean minutes. Null when it cannot say (no
 * status, a stale one, or a supervisor from before B44): the turn reads that as on trial, never as clean. Never on
 * trial where no supervisor runs (lgrai.app).
 */
export async function serverOnTrial(now = Date.now()): Promise<boolean | null> {
  if (nodeRole() !== 'master') return false
  const sup = await readSupervisor()
  if (!sup?.writtenAt || now - new Date(sup.writtenAt).getTime() > STALE_MS) return null
  const word = sup.apiWatch?.underWatch
  return typeof word === 'boolean' ? word : null
}

/** FR-20.47 (P3-8e): what the server offers for the tunnel now: its link, and the org's address. */
export async function tunnelReach(orgId: string): Promise<TunnelReach> {
  return reachOf(await readSupervisor(), orgId)
}

export async function serverStatus(orgId: string, now = new Date()): Promise<Record<string, unknown> | null> {
  if (nodeRole() !== 'master' || !/^[0-9a-f]{24}$/.test(orgId)) return null
  const sup = await readSupervisor()
  const writtenAt = sup?.writtenAt ? new Date(sup.writtenAt) : null
  const org = oid(orgId)
  const [home, repl, engine, backup, outboxQueued, devices, desktops, inspection]: [any, any, any, any, number, any[], any[], Awaited<ReturnType<typeof inspectionOf>>] = await Promise.all([
    OrgHome.findOne({ orgId: org }, { home: 1, epoch: 1, state: 1, seriesFrozen: 1, since: 1 }).lean(),
    ReplOrg.findOne({ orgId: org }, { seq: 1, seededAt: 1, seededEpoch: 1 }).lean(),
    ReplEngine.findById(ENGINE_ID, { journalEpoch: 1, epochAt: 1, failing: 1 }).lean(),
    BackupRun.findOne({ orgId: org, status: 'completed', completedAt: { $exists: true } }, { completedAt: 1 }).sort({ completedAt: -1 }).lean(),
    Outbox.countDocuments({ orgId: org, state: { $in: ['queued', 'sending'] } }),
    FiscalDevice.find({ orgId: org, isActive: { $ne: false } }, { name: 1, deviceNumber: 1, manufacturer: 1, connectionType: 1, status: 1 }).lean(),
    Desktop.find({ orgId: org, status: 'active' }, { name: 1, lastSeenAt: 1 }).lean(),
    inspectionOf(orgId),
  ])
  const self = lastSelfAnswer()
  const mirror = (self?.body?.mirrors ?? []).find((m: any) => m.orgId === orgId) ?? null
  const head = Number(repl?.seq ?? 0)
  const watermark = mirror ? Number(mirror.watermark ?? 0) : null
  const online = desktops.filter(d => d.lastSeenAt && now.getTime() - new Date(d.lastSeenAt).getTime() < ONLINE_MS).length
  // This org's own, never another's on the same server.
  const held = (Array.isArray(sup?.licences) ? sup.licences : []).find((l: any) => l?.orgId === orgId) ?? null
  const licence = held ? { plan: held.plan ?? null, paidThrough: held.paidThrough ?? null, graceDays: held.graceDays ?? null, error: held.error ?? null } : null
  const u = sup?.update
  const update = u && typeof u === 'object'
    ? {
        state: u.state ?? null, running: u.running ?? null, available: u.available ?? null, reason: u.reason ?? null, blockedWindows: u.blockedWindows ?? 0, alarm: !!u.alarm, supto: u.supto ?? null, suptoWaiting: u.suptoWaiting ?? null,
        // #952: a failing update's error and its next try (none from a supervisor before it).
        error: u.error ?? null, failedAt: u.failedAt ?? null, nextTryAt: u.nextTryAt ?? null,
        returnFailed: returnFailedOf(u) ?? null, lastStep: u.lastStep === true,
      }
    : null
  // #356/#380: the address watch, and another machine claiming this server's LAN address as it
  // last recorded one. The record outlives the conflict, so `current` says whether it was seen in the
  // last 15 minutes (`node-alarms.ts`'s window).
  const a = sup?.addressCheck
  const c = a?.conflict
  const seenAt = c?.at ? new Date(c.at).getTime() : Number.NaN
  const addressCheck = a && typeof a === 'object'
    ? {
        on: !!a.on,
        reason: a.reason ?? null,
        address: a.address ?? null,
        conflict: c && typeof c === 'object'
          ? { address: c.address ?? null, otherMac: c.otherMac ?? null, firstSeen: c.firstSeen ?? null, at: c.at ?? null, probableClone: !!c.probableClone, current: Number.isFinite(seenAt) && now.getTime() - seenAt <= ALARM_AT.conflictSecs * 1000 }
          : null,
        // FR-20.130: Windows' own check, which looks when the address is taken. Its supervisor says so (`arp_windows.rs`).
        byWindows: a.by === 'windows',
        notLookedAt: a.notLookedAt ?? null,
        // #1701: its fixed address, which Windows found taken and does not use until the computer starts again. Of now,
        // where the conflict is a record: gone at the first look that finds the address in use.
        notUsed: a.notUsed ?? null,
      }
    : null
  // FR-20.15: whether the oplog keeps its thirty days, and why not, as the supervisor's routine last
  // held it (`oplog_retention.rs`). Null from a supervisor before it, or one with no mongod of its own.
  const ret = sup?.oplogRetention
  const oplogRetention = ret && typeof ret === 'object'
    ? {
        kept: typeof ret.kept === 'boolean' ? ret.kept : null, reason: ret.reason ?? null, wantHours: ret.wantHours ?? null, hours: ret.hours ?? null,
        freeBytes: ret.freeBytes ?? null, totalBytes: ret.totalBytes ?? null, floorBytes: ret.floorBytes ?? null, resumeBytes: ret.resumeBytes ?? null,
        error: ret.error ?? null, checkedAt: ret.checkedAt ?? null,
      }
    : null
  // #370/#373: replaced system libraries the night restart waits to load, and its alarm.
  const n = sup?.nightRestart
  // FR-20.130: a supervisor that could not read whether one waits says `pending` too, with no library named and
  // why in `unread`. Since when is not known then, whatever it knew of before.
  const unsure = !!n?.unread && !n.libraries?.length
  const nightRestart = n && typeof n === 'object' && n.pending === true
    ? {
        since: unsure ? null : n.since ?? null, waiting: n.waiting ?? null, blockedNights: n.blockedNights ?? 0, alarm: !!n.alarm,
        // FR-20.130: on Windows it is the machine that waits to be restarted, by Windows itself. Only that
        // supervisor says the active hours (`night_restart_windows.rs`).
        byWindows: 'activeHours' in n,
      }
    : null
  // FR-20 P1-2: what the database says of itself, as the supervisor's routine reads it: mongod's
  // version, what its data is compatible with, and where the raise of that version stands.
  const d = sup?.database
  const database = d && typeof d === 'object'
    ? { version: d.version ?? null, compatibility: d.compatibility ?? null, binaries: d.binaries ?? null, state: d.state ?? null, reason: d.reason ?? null, error: d.error ?? null, behindSince: d.behindSince ?? null }
    : null
  // FR-20 P1-2: the last version the update helper refused to switch to, when, and the supervisor's
  // own reason. Said whether or not lgrai.app offers that version: a server with no link has no
  // offer to hang it on. Absent from a supervisor before the routine.
  const r = sup?.updateRefused
  const updateRefused = r && typeof r === 'object' && typeof r.version === 'string' && r.version
    ? { version: r.version as string, at: r.at ?? null, reason: r.reason ?? null }
    : null
  // #1062: a version installed by a package that restarted nothing. It runs, and the update helper
  // watches it, from the service's next start. Absent from a supervisor before #1062.
  const waitsForRestart = typeof sup?.waitsForRestart === 'string' && sup.waitsForRestart ? sup.waitsForRestart as string : null
  // B52: after a handover another version's API serves under this supervisor. What an org is told runs is that one: null
  // while they are one version, and from a supervisor that does not say.
  const handedOverTo = typeof sup?.apiVersion === 'string' && typeof sup.homeVersion === 'string' && sup.apiVersion !== sup.homeVersion ? sup.apiVersion as string : null
  // Where desktops reach it, as the supervisor publishes it (FR-20.30): what pairing codes name.
  const lanUrl = currentLan().url ?? null
  return {
    supervisor: sup
      ? {
          version: handedOverTo ?? sup.version ?? null,
          // #1062: the version its home says it is, which the update helper confirms an update by.
          homeVersion: handedOverTo ?? (typeof sup.homeVersion === 'string' ? sup.homeVersion : null),
          uptimeSecs: sup.uptimeSecs ?? null,
          writtenAt,
          fresh: !!writtenAt && now.getTime() - writtenAt.getTime() < STALE_MS,
          children: (sup.children ?? []).map((c: any) => ({ name: c.name, state: c.state, failures: c.failures ?? 0 })),
          uplink: {
            interactive: sup.uplink?.interactive?.state ?? null,
            bulk: sup.uplink?.bulk?.state ?? null,
            pacing: sup.uplink?.bulk?.pacing ?? null,
            proxyCause: proxyCauseOf(sup),
          },
          update,
          addressCheck,
          nightRestart,
          disk: sup.disk ?? null,
          oplogRetention,
          oplogWindowSecs: sup.oplogWindowSecs ?? null,
          database,
          updateRefused,
          waitsForRestart,
          linkLevel: sup.registration?.linkLevel ?? null,
        }
      : null,
    org: {
      home: home ? { here: home.home === thisNode(), state: home.state, epoch: home.epoch, numberingLocked: !!home.seriesFrozen?.since } : null,
      capture: captureOn(),
      journalHead: head,
      // #1681: since when this server has not journaled all of the org's documents, or no change at all: until it has, its copy gets nothing.
      unseededSince: engine && captureOn() && home?.home === thisNode() && JOURNALED_STATES.includes(home.state) ? unseededSince(repl, engine, home.since) : null,
      // As lgrai.app last said it: null when it has not been heard from this start.
      mirror: mirror ? { watermark, behind: Math.max(0, head - (watermark ?? 0)), lastPageAt: mirror.lastPageAt ?? null, heardAt: self!.at } : null,
      lastBackupAt: backup?.completedAt ?? null,
      backupRoom: await roomTold(orgId),
      outboxQueued,
      licence,
      fiscalDevices: devices.map(d => ({ name: d.name, deviceNumber: d.deviceNumber, manufacturer: d.manufacturer, connectionType: d.connectionType, status: d.status })),
      desktops: { active: desktops.length, online },
    },
    // FR-20.50: what the trader's Прил. 32 asks of the installation, as this server is now.
    pril32: {
      installation: 'lan',
      host: hostname(),
      lanUrl,
      databaseAddress: databaseAddress(),
      database: 'MongoDB',
      mirror: sup?.registration?.server ?? null,
      linkLevel: sup?.registration?.linkLevel ?? null,
      desktops: desktops.length,
      version: handedOverTo ?? sup?.version ?? null,
      // FR-20.50: the SUPTO version that runs, as the supervisor says it.
      supto: u?.supto ?? null,
      // FR-20.47 (P3-8e): where an inspector reaches this server (Н-18 чл. 52и(1)).
      inspection: inspectionView(inspection, reachOf(sup, orgId)),
    },
  }
}
