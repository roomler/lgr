/**
 * A mark of the legal counters, kept OUTSIDE the database, on every master (FR-20.51, plan A.7.5,
 * gjovanov/lgr#549).
 *
 * A database put back from outside the app (a copied data folder, a dump, a disk image, a VM
 * snapshot) brings its counters back with it: the server would issue again the invoice numbers, cash
 * sales and УНП it already gave customers, and Н-18 wants each of them once. The journal's own mark
 * (`journalHwmTick`) cannot see that on an Air-gapped master, which captures nothing, so its `seq`
 * never grows. This mark watches the counters themselves, whatever `captureOn()` says:
 *
 * - **Beside the node token** (`state/legal-mark.json`), never inside the database it watches: per
 *   org written here, per legal series (`prefix|year`, as `legalCounters` reads them), the highest
 *   counter this server's database was seen to hold. Checked at the API's start, before it serves,
 *   and every minute (`series-lock-tick`).
 * - **A copy on the backup drive** (`<BACKUP_LOCAL_PATH>/LGR/State/legal-mark-<node>.json`), where
 *   a master's nightly copies go: restoring a system-disk image takes the mark beside the database
 *   back with it, and leaves the backup drive alone. Used only where the location is there and NOT on
 *   the data's own disk (the rule `pushBundleToLocalPath` applies: an unplugged drive leaves an empty
 *   mount point on the system disk, and a copy there goes back with the disk). The base path is never
 *   created.
 * - **The mark is the higher of the two, series by series.** A counter below it means the database
 *   went back, and legal numbering LOCKS (`restored`) until a person records the last numbers; the
 *   unlock resumes above the mark too (`recordLastNumbers`). A counter above it raises it. A mark is
 *   never lowered, and an older copy (a rotated drive brought back) is simply brought up to date:
 *   only a database BELOW a mark locks anything.
 * - **Only an org written here and `active`.** A move into this server or a re-seed replaces the
 *   org's data while it is `frozen` (`move-worker.service.ts`), and the import's empty counters read
 *   against an earlier stay's mark would lock an org arriving whole.
 * - **The drive is bounded** (`onDrive`): `BACKUP_LOCAL_PATH` may be a share, and a share whose
 *   server went away blocks a `stat` for good, while the API's start and the minute's other checks
 *   wait on this one. Past 10 s, or while a call there still hangs, a backup's too, the drive counts as
 *   not there for that tick; the mark beside the database and the counters are checked regardless.
 * - **An I/O error is not damage.** A mark that is no JSON, or no mark, is kept aside under a dated
 *   name and a new one starts. One that could not be READ (held by a backup tool or an antivirus, a
 *   permission) is left as it is and not written that minute, and the unlock refuses (503
 *   `mark_unreadable`) rather than resume below a floor it could not read.
 * - **Nor below the drive's, unasked** (FR-20.154, #1891): where a drive is set and gives no numbers, the unlock is
 *   refused, and a person goes on without them by a yes of its own (`recordLastNumbers`). The tick goes on as ever.
 * - **The drive's copy says since when it is kept** (FR-20.155, #1907, `kept`): after a disk went back, the check at the start writes
 *   the put-back numbers onto a drive that holds none, and that copy then agrees with them. The unlock takes the copy's word only
 *   where it can know what the disk forgot (`knowsMore`); everywhere else it asks for the same yes.
 * - **Of the damaged copies kept aside, the first three and the newest stay** (#1918, `sweepAsides`), in both places. Looked through
 *   behind the check, which waits for none of it.
 *
 * What it cannot see: a revert of the database AND of the backup drive, or a server with no backup
 * drive whose whole disk went back. The runbook's procedure covers that (lock numbering by hand
 * before selling, `POST /numbering/lock`; docs/guides/server-install.md). The window is a minute:
 * numbers issued after the last tick and before the image was taken are the fiscal device's evidence
 * for the person, as ever (`device-witness.service.ts`).
 */
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { config, nodeRole } from 'config'
import { OrgHome } from 'db/models'
import { thisNode } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { localDisk } from '../backup/backup-destinations.service.js'
import { atTheBackupFolder, BackupFolderSilent, type AtFolder } from '../backup/backup-folder.js'
import { legalCounterKey, legalCounters } from '../sequence.service.js'
import { lockLegalSeries } from './series-lock.service.js'

/** Which copy held a series' mark: the one beside the database, or the backup drive's. */
export type MarkSource = 'local' | 'drive'

interface SeriesMark { last: number; at: string }
/**
 * FR-20.155: since when the drive's copy is kept for an org. `begun`: the first moment, and never moved. `until` and `again`: it was away
 * after that (another drive in its place, no room on it): its last number is of `until`, and at `again` it was brought up from this
 * server's own disk. ⚠ On the drive only, beside `orgs`: servers to 0.1.18 read the file without it, and leave it out when they write.
 */
interface Kept { begun: string; until?: string; again?: string }
interface MarkFile { v: 1; node: string; orgs: Record<string, Record<string, SeriesMark>>; kept: Record<string, Kept> }
type Merged = Record<string, Record<string, SeriesMark & { from: MarkSource }>>

/**
 * No real counter goes past these: a mark beyond one is damage, never a floor. A УНП is 7 digits. A
 * sales document's number is up to TEN (ЗДДС чл. 114, ал. 1, т. 2), and a series that goes on from
 * another system's numbers stands there already: under a nine-digit ceiling its mark was dropped at
 * every read, so that series had no mark at all.
 */
const UNP_MAX = 9_999_999
const SERIES_MAX = 9_999_999_999

/** Beside the node token, in the server's state: the supervisor names that file whether it exists or not. */
export function legalMarkFile(): string | null {
  const token = config.outbox.tokenFile
  return token ? join(dirname(token), 'legal-mark.json') : null
}

/**
 * How long the backup location may take to answer one operation. A share whose server went away
 * blocks a `stat` for good (NFS `hard`, CIFS) or for a minute (a UNC path), and the API's start and
 * every detector of the minute wait on this tick. An object, so that a test need not wait.
 */
export const driveLimits = {
  wholeMs: 10_000,
  /** FR-20.154: how long it has to have been silent before a person may go on without it: the minute they are told to wait, less what the try itself takes. */
  stillMs: 50_000,
}
/**
 * When this process started: a disk goes back while the server is stopped. An object, so that a test can start it again.
 * ⚠ Only ever moved earlier (`tick`, where the clock was put back): earlier can only ask once more.
 */
export const thisStart = { at: Date.now() }
/** A call on this server's own disk, which takes no turn. */
const here: AtFolder = call => call()

/**
 * A visit to the backup location, bounded as a whole, in the folder's one turn, which a night's copy takes too (`backup-folder.ts`,
 * #1883). Past the bound, or while a call hangs there, whoever made it, the drive counts as not there: a hung share holds
 * neither the start nor the minute's checks, and no more than one thread. Never throws.
 */
async function onDrive<T>(base: string, visit: (there: AtFolder) => Promise<T>): Promise<{ value: T } | { why: string; reason: DriveReason }> {
  try {
    return { value: await atTheBackupFolder(base, visit, { wholeMs: driveLimits.wholeMs }) }
  } catch (e: any) {
    return { why: e instanceof BackupFolderSilent ? e.message : `the backup location ${base} failed: ${e?.message ?? e}`, reason: reasonOf(e) }
  }
}

/**
 * FR-20.154: why the drive's numbers are not known. `missing`: the drive is not there, or it is and holds none of this server.
 * `silent`: anything else, which may pass: no answer in time, a turn that a copy has, an error.
 */
type DriveLack = 'silent' | 'missing'
/** What the page says of it, in the person's language. `no_answer`: also every error that is none of the others. */
export type DriveReason = 'no_answer' | 'no_rights' | 'not_found' | 'no_numbers' | 'no_org'
const reasonOf = (e: any): DriveReason => (e?.code === 'EACCES' || e?.code === 'EPERM' ? 'no_rights' : 'no_answer')

/** Where the backup drive's copy goes, or why it cannot. */
async function driveTarget(base: string, there: AtFolder): Promise<{ file: string | null; why?: string; lack?: DriveLack; reason?: DriveReason }> {
  const node = thisNode()
  if (!node) return { file: null, why: 'this server has no node id yet' }
  // ⚠ Only these two say that nothing is there: a share that is down answers another error (`EUNKNOWN` on Windows), or nothing.
  let lack: DriveLack = 'missing'
  let reason: DriveReason = 'not_found'
  const isThere = await there(() => stat(base).then(s => s.isDirectory(), e => {
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') [lack, reason] = ['silent', reasonOf(e)]
    return false
  }))
  if (!isThere) return { file: null, lack, reason, why: `the backup location ${base} is not there (a drive unplugged, or a share down)` }
  if (await there(() => localDisk.sameAsData(base))) {
    return { file: null, reason: 'not_found', why: `the backup location ${base} is on this server's own disk, where a copy goes back with the disk` }
  }
  return { file: join(base, 'LGR', 'State', `legal-mark-${node.replace(/[^A-Za-z0-9._-]/g, '_')}.json`) }
}

/**
 * The backup drive's copy (this server's only: another's says nothing of it) and where it is
 * written, bounded. No `file`: none is kept now, `why` says why; no `why` either, none is configured.
 * `damaged`: there is one and it is no mark, so it is written again. `lack`: a drive is set and gave no mark of this server.
 */
async function readDrive(): Promise<DriveRead> {
  const base = config.backup.localPath
  const read: DriveRead = base ? await lookAtDrive(base) : { file: null, mark: null }
  if (base && !read.mark) read.lack ??= 'missing'
  if (read.lack !== 'silent') silentSince = null
  else if (silentSince?.base !== base) silentSince = { base, at: performance.now() }
  return read
}

interface DriveRead { file: string | null; why?: string; mark: MarkFile | null; damaged?: string; lack?: DriveLack; reason?: DriveReason }
/** Since when each look at the drive, the minute's too, found it silent. */
let silentSince: { base: string; at: number } | null = null

async function lookAtDrive(base: string): Promise<DriveRead> {
  const got = await onDrive(base, async there => {
    const target = await driveTarget(base, there)
    return { ...target, read: target.file ? await readMark(target.file, there) : null }
  })
  if ('why' in got) return { file: null, ...got, lack: 'silent', mark: null }
  const { file, why, lack, reason, read } = got.value
  if (!file) return { file: null, why, lack, reason, mark: null }
  if (read?.ioError) return { file: null, lack: 'silent', reason: read.reason, why: `the copy on the backup drive could not be read: ${read.ioError}`, mark: null }
  return {
    file,
    mark: read?.mark && read.mark.node === thisNode() ? read.mark : null,
    ...(read?.damaged ? { damaged: read.damaged } : {}),
  }
}

/**
 * What a mark file holds, every entry checked. `damaged`: the file is there and is no mark (kept
 * aside, a new one starts). `ioError`: it could not be read at all (a backup tool or an antivirus
 * holding it, a permission), which says nothing of what it holds: never handled as damage.
 */
async function readMark(file: string, there: AtFolder = here): Promise<{ mark: MarkFile | null; damaged?: string; ioError?: string; reason?: DriveReason }> {
  let text: string
  try {
    text = await there(() => readFile(file, 'utf8'))
  } catch (e: any) {
    return e?.code === 'ENOENT' ? { mark: null } : { mark: null, ioError: e?.message ?? String(e), reason: reasonOf(e) }
  }
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch (e: any) {
    return { mark: null, damaged: `not JSON: ${e?.message ?? e}` }
  }
  if (!raw || typeof raw !== 'object' || !raw.orgs || typeof raw.orgs !== 'object') return { mark: null, damaged: 'not a mark of legal counters' }
  const orgs: MarkFile['orgs'] = {}
  for (const [org, series] of Object.entries<any>(raw.orgs)) {
    if (!/^[0-9a-f]{24}$/.test(org) || !series || typeof series !== 'object') continue
    for (const [key, m] of Object.entries<any>(series)) {
      const cut = key.lastIndexOf('|')
      const prefix = key.slice(0, cut)
      const year = Number(key.slice(cut + 1))
      const last = Number(m?.last)
      if (cut < 1 || !Number.isSafeInteger(year) || legalCounterKey(prefix, year) !== key) continue
      if (!Number.isSafeInteger(last) || last < 0 || last > (prefix.startsWith('UNP-') ? UNP_MAX : SERIES_MAX)) continue
      ;(orgs[org] ??= {})[key] = { last, at: typeof m?.at === 'string' ? m.at : new Date(0).toISOString() }
    }
  }
  const kept: MarkFile['kept'] = {}
  for (const org of Object.keys(orgs)) if (typeof raw.kept?.[org]?.begun === 'string') kept[org] = raw.kept[org]
  return { mark: { v: 1, node: typeof raw.node === 'string' ? raw.node : '', orgs, kept } }
}

/** The higher of the two copies, series by series; on a tie, the one beside the database. */
function merge(local: MarkFile | null, drive: MarkFile | null): Merged {
  const out: Merged = {}
  for (const [copy, from] of [[local, 'local'], [drive, 'drive']] as const) {
    for (const [org, series] of Object.entries(copy?.orgs ?? {})) {
      for (const [key, m] of Object.entries(series)) {
        const held = out[org]?.[key]
        if (!held || m.last > held.last) (out[org] ??= {})[key] = { ...m, from }
      }
    }
  }
  return out
}

/**
 * #1918: `kept` with no date later than now: one that a clock ahead wrote, or that is no date, is now's. ⚠ Read back, not only written:
 * a drive that cannot be written keeps the wrong one.
 */
function notToCome(kept: Kept, now: Date): Kept {
  const by = (at: string) => (Date.parse(at) <= now.getTime() ? at : now.toISOString())
  return { ...kept, begun: by(kept.begun), ...(kept.until ? { until: by(kept.until) } : {}), ...(kept.again ? { again: by(kept.again) } : {}) }
}

/** Since when the drive's copy, as it was found, is kept for each org of `orgs`. `local`: the mark beside the database, as it was found. */
function keptSince(orgs: Merged, drive: MarkFile | null, local: MarkFile | null, now: Date): MarkFile['kept'] {
  const at = now.toISOString()
  const kept: MarkFile['kept'] = {}
  for (const org of Object.keys(orgs).sort()) {
    const was = drive?.kept[org]
    const there = drive?.orgs[org] ?? {}
    const missed = Object.entries(local?.orgs[org] ?? {}).some(([key, m]) => m.last > (there[key]?.last ?? -1))
    kept[org] = !was ? { begun: at } : notToCome(!missed ? was : { begun: was.begun, until: Object.values(there).map(m => m.at).sort().at(-1), again: at }, now)
  }
  return kept
}

/**
 * Whether the drive's copy knows what this server's own disk may have forgotten: it is higher than the database, and it was there, whole,
 * before this start, since a disk goes back while the server is stopped. ⚠ A copy that agrees with the database shows nothing, however old:
 * it may have been begun at an earlier start, from the numbers of the disk that had gone back.
 */
async function knowsMore(orgId: string, { orgs, kept }: MarkFile): Promise<boolean> {
  const held = new Map((await legalCounters([orgId])).map(c => [`${c.prefix}|${c.year}`, c.last]))
  const { begun, again } = kept[orgId] ?? {}
  return Math.max(Date.parse(begun ?? ''), again ? Date.parse(again) : 0) < thisStart.at
    && Object.entries(orgs[orgId] ?? {}).some(([key, m]) => m.last > (held.get(key) ?? 0))
}

/** The file as written: keys sorted, so two marks holding the same compare equal as text. */
function canonical(node: string, orgs: Record<string, Record<string, SeriesMark>>, kept?: MarkFile['kept']): string {
  const sorted: MarkFile['orgs'] = {}
  for (const org of Object.keys(orgs).sort()) {
    sorted[org] = {}
    for (const key of Object.keys(orgs[org]).sort()) sorted[org][key] = { last: orgs[org][key].last, at: orgs[org][key].at }
  }
  return JSON.stringify({ v: 1, node, orgs: sorted, ...(kept ? { kept } : {}) })
}

async function writeAtomic(file: string, text: string, there: AtFolder = here): Promise<void> {
  await there(() => mkdir(dirname(file), { recursive: true }))
  const tmp = `${file}.tmp`
  await there(() => writeFile(tmp, text))
  await there(() => rename(tmp, file))
}

/** A warning when a condition starts, and a line when it ends: never one a minute. */
const conditions = new Map<string, string>()
function condition(key: string, now: string | null, warn: (text: string) => void, ended?: string) {
  const was = conditions.get(key) ?? null
  if (now === was) return
  if (now) {
    conditions.set(key, now)
    warn(now)
  } else {
    conditions.delete(key)
    if (ended) logger.info({ condition: key }, ended)
  }
}

/** #1918: how many damaged copies stay, as they were first found, beside the newest. An object, so that a test can wait for the last look, or hold it. */
export const asides = {
  first: 3,
  list: (folder: string) => readdir(folder, { withFileTypes: true }),
  swept: Promise.resolve() as Promise<unknown>,
}
type Visit = <T>(work: (there: AtFolder) => Promise<T>) => Promise<{ value: T } | { why: string }>
const onDisk: Visit = async work => work(here).then(value => ({ value }), (e: any) => ({ why: e?.message ?? String(e) }))

/** A damaged copy, put aside under a dated name: its new name, or why it is still where it was. */
async function putAside(file: string, now: Date, visit: Visit): Promise<{ made?: string; why?: string }> {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const made = `${file}.unreadable-${stamp}`
  const moved = await visit(there => there(() => rename(file, made)))
  // Without the date, the reason is the same text each minute, and is logged once.
  return 'why' in moved ? { why: moved.why.replaceAll(stamp, '<date>') } : { made }
}

/** What `putAside` adds to the file's name, and the count that `sweepAsides` adds to the newest. */
const ASIDE = /^\.unreadable-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-nr(\d+))?$/

/**
 * #1918: of the copies put aside from `file`, the first ones and the newest (`made`) stay, and the newest's name then says how many there
 * were: a drive that spoils its copy each minute made one a minute. ⚠ Only files named as `putAside` names them: a person's own file or
 * folder beside them stays. Returns how many there were, once some were removed.
 */
async function sweepAsides(file: string, made: string, there: AtFolder): Promise<number | null> {
  const [folder, own, newest] = [dirname(file), basename(file), basename(made)]
  const nr = (name: string) => Number(ASIDE.exec(name.slice(own.length))?.[1] ?? 0)
  const all = (await there(() => asides.list(folder)))
    .filter(e => e.isFile() && e.name.startsWith(own) && ASIDE.test(e.name.slice(own.length))).map(e => e.name).sort()
  // The last by its date stays as well: it is newer than `made` where the clock was put back.
  const stay = new Set([newest, all.at(-1), ...all.filter(name => name !== newest && !nr(name)).slice(0, asides.first)])
  let uncounted = 0
  for (const name of all) {
    if (stay.has(name)) continue
    if (await there(() => unlink(join(folder, name)).then(() => true, () => false)) && !nr(name)) uncounted++
  }
  const said = Math.max(0, ...all.map(nr))
  if (!said && !uncounted) return null
  const total = said ? said + uncounted + 1 : all.length
  await there(() => rename(made, `${made}-nr${total}`))
  return total
}

/** Behind the check, one look at a time, on the drive within the bound of every visit there. Never throws. */
function sweepLater(file: string, made: string, visit: Visit): void {
  asides.swept = asides.swept.then(() => visit(there => sweepAsides(file, made, there))).then(swept => {
    if ('why' in swept) condition(`asides ${file}`, swept.why, err => logger.warn({ file, err }, 'Legal mark: the damaged copies kept aside could not be looked through'))
    else if (swept.value) condition(`asides ${file}`, 'many', () => logger.warn({ file, total: swept.value }, `Legal mark: of the damaged copies kept aside the first ${asides.first} and the newest stay; the newest's name says how many there were`))
  })
}

const label = (key: string) => key.replace('|', ' ')

/**
 * Compare each active org's legal counters with the mark: below it, the database went back and the
 * org's legal series lock (the mark stays, as the evidence); above it, the mark moves up. Then both
 * copies are written, where they differ from it. Returns how many orgs it locked. Never throws.
 */
async function tick(now: Date): Promise<number> {
  if (nodeRole() !== 'master') return 0
  const file = legalMarkFile()
  if (!file) return 0
  const node = thisNode()
  // #1918: the clock was put back since the start, which was then no later than now, by this clock. Else a copy begun in this run looks older than it.
  thisStart.at = Math.min(thisStart.at, now.getTime())
  try {
    const homes: any[] = await OrgHome.find({ home: node, state: 'active' }, { orgId: 1 }).lean()
    const local = await readMark(file)
    // Damaged: kept aside under its own name, never overwritten (a mark that cannot be read is still
    // somebody's evidence), and a new one starts from the drive's copy and the counters.
    const localAside = local.damaged ? await putAside(file, now, onDisk) : {}
    condition('local-damaged', local.damaged ? `${local.damaged} ${localAside.why ?? ''}` : null,
      () => logger.error({ file, err: local.damaged, notKeptAside: localAside.why }, localAside.why
        ? 'Legal mark: the mark beside the database is damaged and could not be kept aside; a new one is written over it, from the backup drive\'s copy and the counters'
        : 'Legal mark: the mark beside the database is damaged; it is kept aside and a new one starts from the backup drive\'s copy and the counters'))
    // Not read at all: the file stays as it is and is not written this minute. The counters are still
    // held against the drive's copy, and against this file again once it reads.
    condition('local-io', local.ioError ?? null,
      err => logger.warn({ file, err }, 'Legal mark: the mark beside the database could not be read this minute; it is left as it is'),
      'Legal mark: the mark beside the database is read again')
    // Bounded: a share that does not answer is a drive not there, and the rest of the check goes on.
    const drive = await readDrive()
    condition('drive', drive.why ?? null, why => logger.warn({ why }, 'Legal mark: no copy on the backup drive, so a restore of the whole system disk would go unseen'), 'Legal mark: the copy on the backup drive is kept again')
    const base = config.backup.localPath
    const atDrive: Visit = work => onDrive(base, work)
    const driveCopy = drive.file
    const driveAside = drive.damaged ? await putAside(driveCopy!, now, atDrive) : {}
    condition('drive-damaged', drive.damaged ? `${drive.damaged} ${driveAside.why ?? ''}` : null,
      () => logger.error({ file: driveCopy, err: drive.damaged, notKeptAside: driveAside.why }, driveAside.why
        ? 'Legal mark: the backup drive\'s copy is damaged and could not be kept aside; it is left as it is, with nothing written over it, and the next minute tries again'
        : 'Legal mark: the backup drive\'s copy is damaged; it is kept aside and written again'))
    // Never written over: the next minute tries again.
    if (driveAside.why) drive.file = null
    const driveMark = drive.mark
    const merged = merge(local.mark, driveMark)

    const counters = new Map<string, Map<string, number>>()
    for (const c of await legalCounters(homes.map(h => h.orgId))) {
      const held = counters.get(c.orgId) ?? new Map<string, number>()
      held.set(`${c.prefix}|${c.year}`, c.last)
      counters.set(c.orgId, held)
    }

    let locked = 0
    for (const h of homes) {
      const org = String(h.orgId)
      const marks = merged[org] ?? {}
      const held = counters.get(org) ?? new Map<string, number>()
      const below = Object.entries(marks).filter(([key, m]) => (held.get(key) ?? 0) < m.last)
      if (below.length) {
        const shown = below.slice(0, 3).map(([key, m]) =>
          `${label(key)} is at ${held.get(key) ?? 0} here, and this server had issued up to ${m.last} (${m.from === 'drive' ? 'its mark on the backup drive' : 'its mark beside the database'})`)
        const detail = `${shown.join('; ')}${below.length > 3 ? `; and ${below.length - 3} more series` : ''}: the database went back`
        if (await lockLegalSeries(org, 'restored', detail, now)) locked++
        continue
      }
      for (const [key, last] of held) {
        const m = marks[key]
        if (!m || last > m.last) (merged[org] ??= {})[key] = { last, at: now.toISOString(), from: 'local' }
      }
    }

    const text = canonical(node, merged)
    if (!local.ioError && (!local.mark || text !== canonical(node, local.mark.orgs))) {
      await writeAtomic(file, text).then(
        () => condition('local-write', null, () => {}, 'Legal mark: the mark beside the database is written again'),
        (e: any) => condition('local-write', e?.message ?? String(e), err => logger.error({ file, err }, 'Legal mark: the mark beside the database could not be written')),
      )
    }
    const driveFile = drive.file
    const driveText = canonical(node, merged, keptSince(merged, driveMark, local.mark, now))
    if (driveFile && (!driveMark || driveText !== canonical(node, driveMark.orgs, driveMark.kept))) {
      const wrote = await onDrive(config.backup.localPath, there => writeAtomic(driveFile, driveText, there))
      if ('why' in wrote) condition('drive-write', wrote.why, err => logger.warn({ file: driveFile, err }, 'Legal mark: the copy on the backup drive could not be written'))
      else condition('drive-write', null, () => {}, 'Legal mark: the copy on the backup drive is written again')
    }
    if (localAside.made) sweepLater(file, localAside.made, onDisk)
    if (driveAside.made) sweepLater(driveCopy!, driveAside.made, atDrive)
    condition('tick', null, () => {}, 'Legal mark: checked again')
    return locked
  } catch (e: any) {
    condition('tick', e?.message ?? String(e), err => logger.error({ err }, 'Legal mark: the legal counters could not be checked against their mark'))
    return 0
  }
}

let chain: Promise<number> = Promise.resolve(0)
/**
 * One tick at a time (the start's check and the scheduler's first run land together): a later one
 * reads what the earlier one wrote. Returns how many orgs it locked. Never throws.
 */
export function legalMarkTick(now = new Date()): Promise<number> {
  const run = chain.then(() => tick(now))
  chain = run.catch(() => 0)
  return run
}

/** `at`: when `last` was noted. An older copy on the drive that is still above the database shows by it alone (FR-20.155). */
export interface LegalMarkSeries { prefix: string; year: number; last: number; at: string; from: MarkSource }
/**
 * FR-20.154: a backup drive is set and its numbers are not in the mark. `goOn`: a person may go on without them.
 * FR-20.155, `unsure`: they are in it, and may not be the last ones; `kept` says since when they are kept there.
 */
export interface WithoutDrive { lack: DriveLack | 'unsure'; reason?: DriveReason; kept?: Partial<Kept>; goOn: boolean; folder: string; why: string }
export interface LegalMarkFloor { series: LegalMarkSeries[]; unreadable?: string; withoutDrive?: WithoutDrive }

/**
 * This server's mark of what it issued for one org, both copies merged, and `unreadable` when the
 * one beside the database could not be read just now (an I/O error, never damage): the floor the
 * unlock resumes above must not quietly lose it. The drive is bounded (`onDrive`); one that is set and
 * gave no numbers is said (`withoutDrive`, FR-20.154). Empty off a master. Never throws.
 *
 * ⚠ In turn with the ticks (`chain`): a read that landed while a tick was at the drive once found it busy
 * and went without the drive's copy: after a system
 * disk went back, that copy is the only evidence of what was issued, and the unlock resumed above
 * the reverted mark beside the database instead. The tick then locked again a moment later, and a
 * sale in between was given a number already given.
 */
export function legalMarkFloor(orgId: string): Promise<LegalMarkFloor> {
  const run = chain.then(() => readFloor(orgId))
  chain = run.then(() => 0, () => 0)
  return run
}

async function readFloor(orgId: string): Promise<LegalMarkFloor> {
  if (nodeRole() !== 'master') return { series: [] }
  const file = legalMarkFile()
  if (!file) return { series: [] }
  try {
    const local = await readMark(file)
    const drive = await readDrive()
    const merged = merge(local.mark, drive.mark)
    const series = Object.entries(merged[String(orgId)] ?? {})
      .map(([key, m]) => ({ prefix: key.slice(0, key.lastIndexOf('|')), year: Number(key.slice(key.lastIndexOf('|') + 1)), last: m.last, at: m.at, from: m.from }))
      .sort((a, b) => a.prefix.localeCompare(b.prefix) || a.year - b.year)
    if (local.ioError) return { series, unreadable: local.ioError }
    const folder = config.backup.localPath
    if (!drive.lack) {
      if (!drive.mark || await knowsMore(orgId, drive.mark)) return { series }
      if (!drive.mark.orgs[orgId]) return { series, withoutDrive: { lack: 'missing', reason: 'no_org', goOn: true, folder, why: 'the copy on it holds nothing of this organization' } }
      const kept = drive.mark.kept[orgId]
      const { begun, until, again }: Partial<Kept> = kept ? notToCome(kept, new Date()) : {}
      return { series, withoutDrive: { lack: 'unsure', kept: { begun, until, again }, goOn: true, folder, why: `its copy is kept since ${begun ?? 'a time it does not say'}${again ? `, was away after ${until} and was brought up at ${again}` : ''}` } }
    }
    // One that is silent may answer in a minute; one that has been for longer does not keep the shop from its numbers.
    const goOn = drive.lack === 'missing' || (!!silentSince && performance.now() - silentSince.at >= driveLimits.stillMs)
    return { series, withoutDrive: { lack: drive.lack, reason: drive.reason ?? 'no_numbers', goOn, folder, why: drive.why ?? 'there are no numbers of this server on it' } }
  } catch (e: any) {
    logger.warn({ orgId, err: e?.message ?? String(e) }, 'Legal mark: the mark could not be read')
    return { series: [], unreadable: e?.message ?? String(e) }
  }
}

/** The mark for one org, as `legalMarkFloor` reads it: what the person is shown beside the series. */
export async function legalMarkOf(orgId: string): Promise<LegalMarkSeries[]> {
  return (await legalMarkFloor(orgId)).series
}
