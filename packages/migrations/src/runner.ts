import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { mongo } from 'mongoose'
import { mongoose } from 'db/connection'
import type { Migration, MigrationContext, MigrationRecord } from './types.js'
import { MIGRATIONS } from './registry.js'

/**
 * The driver's database, as mongoose re-exports it (the repo's way, e.g. `services/biz/replication`):
 * this package does not depend on `mongodb` itself, so `from 'mongodb'` resolved to nothing.
 * ⚠ Only the runner's own code. What a migration sees, `MigrationContext.db` (`types.ts`), stays as it
 * was: released migrations are never edited, and typing it raises errors inside them.
 */
type Db = mongo.Db

/**
 * The versioned migrations runner (FR-20.19, plan step P0b-7).
 *
 * Runs every registered migration that `_migrations` does not record, in registry order, one node
 * at a time, and records each one when it finishes. Called by `unified.ts` before `listen` when
 * `MIGRATIONS_AUTO=true` (through `start.ts`, which on a master holds the contract steps while an
 * update is watched, #980), and by `bun run migrate` (the plan's `lgr-api migrate`).
 *
 * ⚠ What it does NOT do: take the backup FR-20.19 asks for first. That belongs to whoever starts
 * it — the master's supervisor runs one before `migrate` (plan A.3, start order step 5), and on
 * global the nightly backup and `deploy-prod` cover it. A backup of every org on every boot of
 * every pod would be the wrong place for it.
 */

export const COLLECTION = '_migrations'
const LOCK_ID = '__lock__'
/**
 * B51: the lock of a run of the steps marked as safe beside the version before (`RunOptions.standby`), a lock of their
 * OWN. ⚠ Never the migrations' lock: the version that serves takes that one at every start of its API (a respawn
 * included, `runMigrations`), and would wait behind a standby's run, not serving, for up to its 15 minutes. A normal run
 * of this version that runs a marked step takes this one too, after its own, so no two runs of one marked step meet.
 * A version that does not know it reads it as a record of a step it does not know (`migrationStatus`, `--status`),
 * only while a run holds it: nothing of it reads a record by anything but its own steps' ids.
 */
const BESIDE_LOCK_ID = '__beside_lock__'
/** The records of the steps: every document of `_migrations` but its locks. */
const STEPS_ONLY = { _id: { $nin: [LOCK_ID, BESIDE_LOCK_ID] } }

export class MigrationChecksumError extends Error {
  constructor(public migrationId: string) {
    super(
      `Migration ${migrationId} was applied, but its code has changed since. A released migration is never ` +
      'edited: put the change in a new migration. If the change is known to be harmless (a comment, a rename), ' +
      `accept it with \`bun run migrate --accept-changed ${migrationId}\`.`,
    )
    this.name = 'MigrationChecksumError'
  }
}

export class MigrationLockError extends Error {
  constructor(owner: string) {
    super(`Another node (${owner}) is running migrations and has not finished. Retry once it has.`)
    this.name = 'MigrationLockError'
  }
}

const digest = (id: string, text: string) => createHash('sha256').update(id).update('\n').update(text).digest('hex')

/**
 * What identifies a migration's code: its id and its file's fingerprint (`fingerprint.ts`).
 *
 * ⚠ Never `up.toString()`, which this used to be. That is the function as the RUNTIME prints it,
 * and a bundle prints it differently: the bundler renames identifiers across modules. A bundled
 * runner read five of the six released migrations as changed, and a changed one stops the run, so
 * a server package could not have started against a database migrated from source (FR-20 plan step
 * P0b-9). The file's fingerprint is the same from source and from a bundle.
 */
export function checksumOf(m: Migration): string {
  return m.fingerprint ? digest(m.id, `file:${m.fingerprint}`) : legacyChecksumOf(m)
}

/**
 * The checksum runners recorded before the fingerprint: `up`'s source, whitespace collapsed. Still
 * how a migration without a fingerprint (a test's) is identified.
 */
export function legacyChecksumOf(m: Migration): string {
  return digest(m.id, m.up.toString().replace(/\s+/g, ' ').trim())
}

/**
 * The record names this code. A record a runner made before the fingerprint matches on the legacy
 * checksum. ⚠ Only a runner run from SOURCE can recompute that one (a bundle prints `up`
 * differently, the bug above), so a database must meet a source runner of this version, which
 * re-records it, before a bundled one: the cloud's `bun run migrate` does that.
 */
function recordMatches(rec: MigrationRecord, m: Migration): 'current' | 'legacy' | false {
  if (rec.checksum === checksumOf(m)) return 'current'
  if (m.fingerprint && rec.checksum === legacyChecksumOf(m)) return 'legacy'
  return false
}

/** Ids are unique and the registry is in id order — so "run in order" means one thing. */
export function assertRegistryOrder(migrations: Migration[]): void {
  const ids = migrations.map(m => m.id)
  for (const id of ids) {
    if (!/^\d{4}-[a-z0-9-]+$/.test(id)) throw new Error(`Migration id "${id}" is not NNNN-kebab-name`)
  }
  if (new Set(ids).size !== ids.length) throw new Error('Two migrations share an id')
  const sorted = [...ids].sort()
  if (sorted.join() !== ids.join()) throw new Error(`Migrations are registered out of order: ${ids.join(', ')}`)
}

/** #980: what a run does with the CONTRACT steps (`registry.ts`): see `RunOptions.contract`. */
export type ContractMode = 'apply' | 'hold' | 'try'

export interface RunOptions {
  db: Db
  migrations?: Migration[]
  appVersion?: string
  orgFilter?: Record<string, unknown>
  /** Re-record these applied migrations' changed checksums instead of refusing to start. */
  acceptChanged?: string[]
  log?: (message: string, extra?: Record<string, unknown>) => void
  /** How long the lock lasts without being renewed; a crashed holder's lock lapses after it. */
  lockTtlMs?: number
  /** How long to wait for another node's run before giving up. */
  lockWaitMs?: number
  /**
   * #980: what this run does with the CONTRACT steps (`registry.ts`).
   * - `apply`, the default (`bun run migrate`, lgrai.app): like any other step, and a failure stops the run.
   * - `hold`: left pending (`held`). A master's start while its update is watched: if the update fails,
   *   the version it goes back to still finds what it reads.
   * - `try`: applied; one that fails is left pending (`held`, `deferred`) with every contract step after
   *   it, and the other steps go on, since none depends on one. A master's start that is not watched,
   *   and the run that applies the held steps once the update is confirmed. A contract step removes
   *   only what nothing running reads, so one that cannot run yet never stops a master from serving:
   *   after a confirmation there is no version to go back to, and no operator to start it again.
   */
  contract?: ContractMode
  /**
   * #980: versions that failed their confirmation, which the update helper went back from (the
   * master's update state). A step one of them applied is applied again: the version gone back to has
   * written data in the shape the step changes since, and every step is convergent (`types.ts`).
   * Matched on the record's `appVersion`, which a master's API writes from 0.1.14 on. Before that every
   * record says `dev` and names no version, so it is never applied again.
   */
  failedVersions?: string[]
  /**
   * B51: the run of an API that stands by beside the version that serves (`start.ts`, the design's step 4), and the
   * same run once more as it begins to serve (its step 10). Only the steps marked `beside` (`registry.ts#BESIDE`) run,
   * under a lock of their own (`BESIDE_LOCK_ID`): one not applied, over the whole collection; one its last run left
   * unfinished ({@link unfinished}), again, over only what was written since that run began (`MigrationContext.since`).
   * A contract step is held, whatever `contract` says. ⚠ Any other step that is pending means a restart (row 7): it is
   * said (`waiting`), and NOTHING runs, not the marked steps before it either: the restart's run applies them with the
   * rest. With nothing marked to run, it writes nothing at all, not even its lock. A checksum is never re-recorded or
   * accepted here: the version that serves reads those records too.
   */
  standby?: boolean
  /**
   * B52: told the marked step a `standby` run begins, and null when it ended or failed. The supervisor sets the time of
   * these apart, so it is said of the step alone: not of the records read, nor of the wait for the lock.
   */
  markedStep?: (id: string | null) => void
}

/**
 * B51: how far before its last run's beginning a marked step's run again reaches back. A document is stamped
 * (`updatedAt`) when the version before builds it, before its write and its transaction commit, so one stamped just
 * before a run began can land after that run read: the transaction's lifetime covers it (60 s, as `TRANSACTION_LIMIT_MS`
 * in `services/biz/backup/restore-newer.ts`). Both versions run on one machine, under one clock.
 *
 * ⚠ It holds only for a step whose every write path of the version before stamps the field the step reads by, and for
 * a write that takes no longer than this from its stamp to its commit. A write outside a transaction that outlasts it
 * (a long `bulkWrite` whose documents were stamped at its start), or a path that writes without stamping (a raw driver
 * update), is missed by the run again, and so is a write that carries an older stamp (a document replayed or replicated
 * with the `updatedAt` or `_id` of where it was first written). What the step's author checks:
 * `.claude/rules/nodes/standby.md`, "An API that stands by". An insert that stamped no time field is caught when the
 * step reads by `MigrationContext.sinceFilter` only if its `_id` is an `ObjectId`, which the version before stamps as it
 * builds the document: a string `_id` carries no time, and is never `$gte` an `ObjectId`.
 */
export const WRITE_LAG_MS = 60_000

export interface RunResult {
  applied: string[]
  alreadyApplied: string[]
  /** #980: the contract steps this run left pending: held while an update is watched, or deferred after a failure. */
  held: string[]
  /** #980: of `applied`, the steps applied again because a version that failed its confirmation had applied them. */
  reapplied: string[]
  /** #980: the contract steps that failed under `try`, each with its error. */
  deferred: Array<{ id: string; error: string }>
  /**
   * B51, a standby's run only: the steps it did not run that a restart would: the first one not marked, every step
   * after it, and every marked step it would otherwise have run. Not empty: this version is switched to by a restart at
   * the quiet gate, never handed over to, and the run ran nothing.
   */
  waiting?: string[]
  /**
   * B51: of `alreadyApplied`, the marked steps a run before left unfinished ({@link unfinished}), run again over what
   * was written since it began. Any run's: a standby's, and a normal run's, which finishes each (`finishedAt`). Set on
   * a normal run's result only when there is one.
   */
  caughtUp?: string[]
}

/**
 * B51: whether a marked step's record was left UNFINISHED: a run beside the version before applied it (`ranFrom`), and
 * no API carrying it has begun to serve since (`finishedAt`, `finishMarked`). The version before may have written in
 * the old shape since, so any later run takes it again from `ranFrom`, a standby's and a normal run's alike: a version
 * switched to by a restart, after its handover was called off, fills what the version before wrote meanwhile. A record
 * with neither field was made by a normal run, whose API served: finished. One with `finishedAt` is never run again,
 * but by #980's `failedVersions`, which apply a step again whole.
 */
export function unfinished(rec: Pick<MigrationRecord, 'ranFrom' | 'finishedAt'> | undefined): boolean {
  return !!rec?.ranFrom && !rec.finishedAt
}

/** B51: the context of a marked step's run again, from its record's `ranFrom`. */
function sinceContext(ctx: MigrationContext, rec: MigrationRecord): MigrationContext {
  const since = new Date(new Date(rec.ranFrom!).getTime() - WRITE_LAG_MS)
  // The ObjectId of the first second of `since`: a document built at it or after has an `_id` at least this.
  const fromId = mongoose.mongo.ObjectId.createFromTime(Math.floor(since.getTime() / 1000))
  return { ...ctx, since, sinceFilter: (field = 'updatedAt') => ({ $or: [{ [field]: { $gte: since } }, { _id: { $gte: fromId } }] }) }
}

/** This run, as its lock names it: the machine, the process and the run (`host:pid:uuid`). */
function lockOwner(): string {
  return `${hostname()}:${process.pid}:${randomUUID()}`
}

/** Whether `pid` is a process on this machine. EPERM is one this process may not signal: it exists. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}

/**
 * Whether a lock's holder is a process that no longer exists ON THIS MACHINE, so its lock can be
 * taken over now rather than when it lapses (10 minutes).
 *
 * ⚠ Why: a master's API runs the migrations at every start, and a start stopped in that second (the
 * update helper's rollback stops the version systemd had just started again, a power cut, a crash)
 * left the lock held. The next start then waited for it to lapse, alive and not serving: the first
 * rollback lane's shop would have had no server for ten minutes.
 *
 * Only a holder on this host can be judged. Global's pods are separate machines, so one pod cannot
 * see another's processes, and a lock there still lapses on its own. A pid that exists, this
 * process's own included, is waited for: a reused pid, or two containers given one hostname whose
 * pid numbering both start at 1, then cost the lapse, never a second run alongside a live one.
 */
export function holderIsGone(owner: string, here = hostname(), exists: (pid: number) => boolean = processExists): boolean {
  const m = /^(.+):(\d+):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(owner)
  if (!m || m[1] !== here) return false
  return !exists(Number(m[2]))
}

async function acquireLock(db: Db, owner: string, ttlMs: number, waitMs: number, log: RunOptions['log'], lockId = LOCK_ID): Promise<void> {
  const coll = db.collection<any>(COLLECTION)
  const deadline = Date.now() + waitMs
  for (;;) {
    const now = new Date()
    try {
      // Matches a free or lapsed lock; when the lock is held, the upsert's insert collides on _id.
      await coll.updateOne(
        { _id: lockId, $or: [{ expiresAt: { $lt: now } }, { expiresAt: { $exists: false } }] },
        { $set: { owner, expiresAt: new Date(now.getTime() + ttlMs) } },
        { upsert: true },
      )
      return
    } catch (e: any) {
      if (e?.code !== 11000) throw e
    }
    // Held. By a process on this machine that is gone: taken over from that exact holder, so two
    // starts racing for a dead holder's lock cannot both win it.
    const held = await coll.findOne({ _id: lockId })
    if (held && holderIsGone(String(held.owner ?? ''))) {
      const taken = await coll.updateOne(
        { _id: lockId, owner: held.owner },
        { $set: { owner, expiresAt: new Date(now.getTime() + ttlMs) } },
      )
      if (taken.modifiedCount === 1) {
        log?.('Migrations: took over the lock of a run on this machine that ended without releasing it', { previousOwner: held.owner })
        return
      }
    }
    if (Date.now() >= deadline) {
      const held = await coll.findOne({ _id: lockId })
      throw new MigrationLockError(String(held?.owner ?? 'unknown'))
    }
    await new Promise(r => setTimeout(r, 250))
  }
}

async function renewLock(db: Db, owner: string, ttlMs: number, lockId = LOCK_ID): Promise<void> {
  await db.collection<any>(COLLECTION).updateOne(
    { _id: lockId, owner },
    { $set: { expiresAt: new Date(Date.now() + ttlMs) } },
  )
}

async function releaseLock(db: Db, owner: string, lockId = LOCK_ID): Promise<void> {
  await db.collection<any>(COLLECTION).deleteOne({ _id: lockId, owner })
}

export interface MigrationPreview {
  id: string
  description: string
  /** What it would do; null when it cannot say. */
  lines: string[] | null
}

/**
 * What the pending migrations would do, as far as each can say. Writes nothing and takes no lock, so
 * it records nothing either: a run after it still applies them.
 */
export async function previewMigrations(opts: Pick<RunOptions, 'db' | 'migrations' | 'orgFilter' | 'log'>): Promise<MigrationPreview[]> {
  const { db, migrations = MIGRATIONS, orgFilter = {}, log = () => {} } = opts
  const applied = new Set((await db.collection<MigrationRecord>(COLLECTION).find({}, { projection: { _id: 1 } }).toArray()).map(r => r._id))
  const out: MigrationPreview[] = []
  for (const m of migrations) {
    if (applied.has(m.id)) continue
    out.push({ id: m.id, description: m.description, lines: m.preview ? await m.preview({ db, log, orgFilter }) : null })
  }
  return out
}

export async function runMigrations(opts: RunOptions): Promise<RunResult> {
  if (opts.standby) return runBeside(opts)
  const {
    db,
    migrations = MIGRATIONS,
    appVersion = process.env.APP_VERSION || 'dev',
    orgFilter = {},
    acceptChanged = [],
    log = () => {},
    lockTtlMs = 10 * 60_000,
    lockWaitMs = 15 * 60_000,
    contract = 'apply',
    failedVersions = [],
  } = opts
  assertRegistryOrder(migrations)

  const owner = lockOwner()
  await acquireLock(db, owner, lockTtlMs, lockWaitMs, log)
  const result: RunResult = { applied: [], alreadyApplied: [], held: [], reapplied: [], deferred: [] }
  const failed = new Set(failedVersions.filter(v => v && v !== 'dev'))
  /** B51: whether this run holds the marked steps' lock too, which it takes only when it runs one of them. */
  let beside = false
  try {
    const coll = db.collection<MigrationRecord>(COLLECTION)
    let records = new Map((await coll.find(STEPS_ONLY).toArray()).map(r => [r._id, r]))
    const ctx: MigrationContext = { db, log, orgFilter }

    // Every checksum is checked before ANY migration runs: a changed one stops the run whole.
    for (const m of migrations) {
      const rec = records.get(m.id)
      if (!rec) continue
      const sum = checksumOf(m)
      const match = recordMatches(rec, m)
      if (match === 'current') continue
      if (match === 'legacy') {
        // The same code, recorded under the old checksum: re-recorded under the file's.
        await coll.updateOne({ _id: m.id }, { $set: { checksum: sum } })
        log(`Re-recorded ${m.id} under its file fingerprint`)
        continue
      }
      if (!acceptChanged.includes(m.id)) throw new MigrationChecksumError(m.id)
      await coll.updateOne({ _id: m.id }, { $set: { checksum: sum } })
      log(`Accepted the changed checksum of ${m.id}`)
    }

    // B51: a marked step to run, pending or left unfinished by a standby: under the marked steps' lock as well, so a
    // standby's run of it never meets this one. Then the records again: that run may have written them meanwhile.
    if (migrations.some(m => m.beside && (!records.has(m.id) || unfinished(records.get(m.id)) || failed.has(records.get(m.id)!.appVersion)))) {
      await acquireLock(db, owner, lockTtlMs, lockWaitMs, log, BESIDE_LOCK_ID)
      beside = true
      records = new Map((await coll.find(STEPS_ONLY).toArray()).map(r => [r._id, r]))
    }

    // The first contract step that failed under `try`: every contract step after it waits with it.
    let blockedBy: string | null = null
    for (const m of migrations) {
      const rec = records.get(m.id)
      // #980: applied by a version that failed its confirmation, and run as pending.
      const again = rec !== undefined && failed.has(rec.appVersion)
      if (rec && !again && m.beside && unfinished(rec)) {
        // B51: a marked step a standby ran, whose API never began to serve: what the version before wrote since its run
        // began, which this version's API, serving after this run, never sees in the old shape again. Then finished.
        const startedAt = new Date()
        const c = sinceContext(ctx, rec)
        log(`Applying ${m.id} again, to what was written since ${c.since!.toISOString()}: a run beside the version before left it unfinished`)
        await m.up(c)
        await coll.updateOne({ _id: m.id }, { $set: { ranFrom: startedAt, finishedAt: new Date() } })
        result.alreadyApplied.push(m.id)
        ;(result.caughtUp ??= []).push(m.id)
        await renewLock(db, owner, lockTtlMs)
        if (beside) await renewLock(db, owner, lockTtlMs, BESIDE_LOCK_ID)
        continue
      }
      if (rec && !again) {
        result.alreadyApplied.push(m.id)
        continue
      }
      if (m.contract && (contract === 'hold' || blockedBy)) {
        // Held keeps the record it has, so a step a failed version applied is still applied again later.
        result.held.push(m.id)
        continue
      }
      const started = Date.now()
      log(again
        ? `Applying ${m.id} again: ${rec!.appVersion} applied it, failed its confirmation, and the version before it has run since`
        : `Applying ${m.id}: ${m.description}`)
      try {
        await m.up(ctx)
      } catch (e: any) {
        if (!m.contract || contract !== 'try') throw e
        const error = String(e?.message ?? e)
        log(`${m.id} failed and waits for a later start, with the contract steps after it: ${error}`, { migration: m.id, error })
        result.held.push(m.id)
        result.deferred.push({ id: m.id, error })
        blockedBy = m.id
        continue
      }
      const durationMs = Date.now() - started
      // B51: a marked step applied by a normal run is finished at once: its API serves after this run, with no version
      // before beside it (or, by hand, `bun run migrate`, with none at all).
      const finished = m.beside ? { finishedAt: new Date() } : {}
      if (again) {
        await coll.updateOne({ _id: m.id }, {
          $set: { appliedAt: new Date(), durationMs, appVersion, checksum: checksumOf(m), ...finished },
          $push: { earlier: { appVersion: rec!.appVersion, appliedAt: rec!.appliedAt } },
        })
        result.reapplied.push(m.id)
      } else {
        await coll.insertOne({
          _id: m.id,
          description: m.description,
          appliedAt: new Date(),
          durationMs,
          appVersion,
          checksum: checksumOf(m),
          ...finished,
        })
      }
      log(`Applied ${m.id} in ${durationMs} ms`)
      result.applied.push(m.id)
      await renewLock(db, owner, lockTtlMs)
      if (beside) await renewLock(db, owner, lockTtlMs, BESIDE_LOCK_ID)
    }
  } finally {
    if (beside) await releaseLock(db, owner, BESIDE_LOCK_ID)
    await releaseLock(db, owner)
  }
  return result
}

/** What a standby's run does with each step: see `RunOptions.standby`. */
type BesidePlan = Array<{ m: Migration; rec?: MigrationRecord; again: boolean; does: 'run' | 'again' | 'held' | 'waits' | 'applied' }>

/**
 * B51: a standby's plan, from the records it read. ⚠ One step that waits and is not marked, and nothing runs: not the
 * steps after it (they may rely on what it would have done, the registry's order), nor the marked steps before it. The
 * update is a restart then (row 7), whose run applies them all with the version before stopped; a marked step run here
 * would only be run again by it.
 *
 * ⚠ A marked step left unfinished is taken from its last run, of a failed version too (FR-20.140): `LGR_MIGRATIONS_FAILED_VERSIONS`
 * may name the version that runs, and its second run, in the hold with every till waiting, would else be whole again.
 */
function planBeside(migrations: Migration[], records: Map<string, MigrationRecord>, failed: Set<string>): BesidePlan {
  let blocked = false
  const plan = migrations.map(m => {
    const rec = records.get(m.id)
    const again = rec !== undefined && failed.has(rec.appVersion) && !(m.beside && unfinished(rec))
    const pending = !rec || again
    if (!pending) return { m, rec, again, does: m.beside && unfinished(rec) ? 'again' as const : 'applied' as const }
    if (m.beside) return { m, rec, again, does: 'run' as const }
    if (m.contract && !blocked) return { m, rec, again, does: 'held' as const }
    blocked = true
    return { m, rec, again, does: 'waits' as const }
  })
  return blocked ? plan.map(p => (p.does === 'run' || p.does === 'again' ? { ...p, does: 'waits' as const } : p)) : plan
}

/** B51: every record's checksum against this build, read only: never re-recorded, never accepted (`RunOptions.standby`). */
function checkSums(migrations: Migration[], records: Map<string, MigrationRecord>): void {
  for (const m of migrations) {
    const rec = records.get(m.id)
    if (rec && !recordMatches(rec, m)) throw new MigrationChecksumError(m.id)
  }
}

/**
 * B51: what a standby's run would do now, read only (a standby's check of itself, `start.ts#besideNow`): the marked
 * steps it would run, the contract steps it holds, and the steps that wait for a restart. Throws a changed checksum.
 */
export async function besidePlan(opts: Pick<RunOptions, 'db' | 'migrations' | 'failedVersions'>): Promise<{ run: string[]; held: string[]; waiting: string[] }> {
  const { db, migrations = MIGRATIONS, failedVersions = [] } = opts
  const records = new Map((await db.collection<MigrationRecord>(COLLECTION).find(STEPS_ONLY).toArray()).map(r => [r._id, r]))
  checkSums(migrations, records)
  const plan = planBeside(migrations, records, new Set(failedVersions.filter(v => v && v !== 'dev')))
  const ids = (does: BesidePlan[number]['does'][]) => plan.filter(p => does.includes(p.does)).map(p => p.m.id)
  return { run: ids(['run', 'again']), held: ids(['held']), waiting: ids(['waits']) }
}

/** B51: the run of `RunOptions.standby`. */
async function runBeside(opts: RunOptions): Promise<RunResult> {
  const {
    db,
    migrations = MIGRATIONS,
    appVersion = process.env.APP_VERSION || 'dev',
    orgFilter = {},
    log = () => {},
    lockTtlMs = 10 * 60_000,
    lockWaitMs = 15 * 60_000,
    failedVersions = [],
  } = opts
  assertRegistryOrder(migrations)
  const failed = new Set(failedVersions.filter(v => v && v !== 'dev'))
  const coll = db.collection<MigrationRecord>(COLLECTION)
  const read = async () => new Map((await coll.find(STEPS_ONLY).toArray()).map(r => [r._id, r]))
  const result: RunResult = { applied: [], alreadyApplied: [], held: [], reapplied: [], deferred: [], waiting: [], caughtUp: [] }
  const said = (plan: BesidePlan) => {
    for (const p of plan) {
      if (p.does === 'applied' || p.does === 'again') result.alreadyApplied.push(p.m.id)
      else if (p.does === 'held') result.held.push(p.m.id)
      else if (p.does === 'waits') result.waiting!.push(p.m.id)
    }
    return result
  }

  let records = await read()
  checkSums(migrations, records)
  // Nothing marked to run: no lock, no record, nothing written.
  if (!planBeside(migrations, records, failed).some(p => p.does === 'run' || p.does === 'again')) return said(planBeside(migrations, records, failed))

  // Its own lock, never the migrations' (`BESIDE_LOCK_ID`): the version that serves takes that one at every start.
  const owner = lockOwner()
  await acquireLock(db, owner, lockTtlMs, lockWaitMs, log, BESIDE_LOCK_ID)
  try {
    // Read again under the lock: another run may have applied a step meanwhile.
    records = await read()
    checkSums(migrations, records)
    const plan = planBeside(migrations, records, failed)
    const ctx: MigrationContext = { db, log, orgFilter }
    for (const p of plan) {
      if (p.does !== 'run' && p.does !== 'again') continue
      const { m, rec } = p
      const startedAt = new Date()
      // An unfinished record always keeps `ranFrom` (`unfinished`): a record with none is finished, and never here.
      const c = p.does === 'again' ? sinceContext(ctx, rec!) : ctx
      log(c.since
        ? `Applying ${m.id} again beside the version that serves, to what was written since ${c.since.toISOString()}`
        : `Applying ${m.id} beside the version that serves: ${m.description}`)
      opts.markedStep?.(m.id)
      try {
        await m.up(c)
      } finally {
        opts.markedStep?.(null)
      }
      const durationMs = Date.now() - startedAt.getTime()
      if (p.does === 'again') {
        // One a failed version left is this version's from here on: once finished it would else be run whole at its next start.
        await coll.updateOne({ _id: m.id }, { $set: { ranFrom: startedAt, ...(failed.has(rec!.appVersion) ? { appVersion } : {}) } })
        result.caughtUp!.push(m.id)
      } else if (p.again) {
        await coll.updateOne({ _id: m.id }, {
          // Unfinished again: the version before may write in the old shape until this one serves.
          $set: { appliedAt: new Date(), durationMs, appVersion, checksum: checksumOf(m), ranFrom: startedAt },
          $unset: { finishedAt: '' },
          $push: { earlier: { appVersion: rec!.appVersion, appliedAt: rec!.appliedAt } },
        })
        result.applied.push(m.id)
        result.reapplied.push(m.id)
      } else {
        await coll.insertOne({
          _id: m.id, description: m.description, appliedAt: new Date(), durationMs, appVersion, checksum: checksumOf(m), ranFrom: startedAt,
        })
        result.applied.push(m.id)
      }
      log(`Applied ${m.id} in ${durationMs} ms`)
      await renewLock(db, owner, lockTtlMs, BESIDE_LOCK_ID)
    }
    return said(plan)
  } finally {
    await releaseLock(db, owner, BESIDE_LOCK_ID)
  }
}

/**
 * B51: the FINISH of the marked steps, as an API that stood by begins to serve (`start.ts#finishMarkedSteps`, after its
 * word that it serves): each record of a marked step of this build that a run beside the version before left unfinished
 * is marked `finishedAt`, and no run takes it again. Only after the word: an API ended before it leaves them unfinished,
 * so the version switched to later by a restart, or the next standby, takes what the version before wrote meanwhile.
 * Takes no lock: no run of these steps is under way while that API begins to serve. Returns the steps it finished.
 */
export async function finishMarked(opts: Pick<RunOptions, 'db' | 'migrations'>): Promise<string[]> {
  const { db, migrations = MIGRATIONS } = opts
  const coll = db.collection<MigrationRecord>(COLLECTION)
  const marked = migrations.filter(m => m.beside).map(m => m.id)
  if (!marked.length) return []
  const open = await coll.find({ _id: { $in: marked }, ranFrom: { $exists: true }, finishedAt: { $exists: false } }, { projection: { _id: 1 } }).toArray()
  if (!open.length) return []
  const ids = open.map(r => r._id)
  await coll.updateMany({ _id: { $in: ids }, finishedAt: { $exists: false } }, { $set: { finishedAt: new Date() } })
  return ids
}

export interface MigrationState {
  id: string
  description: string
  /** `changed`: applied, but its code differs from what ran. `unknown`: recorded, not in this build. */
  state: 'applied' | 'pending' | 'changed' | 'unknown'
  appliedAt?: Date
  appVersion?: string
}

/** What `--status` prints: every migration this build knows, plus any it does not. */
export async function migrationStatus(db: Db, migrations: Migration[] = MIGRATIONS): Promise<MigrationState[]> {
  const records = await db.collection<MigrationRecord>(COLLECTION).find(STEPS_ONLY).toArray()
  const byId = new Map(records.map(r => [r._id, r]))
  const known = migrations.map((m): MigrationState => {
    const rec = byId.get(m.id)
    if (!rec) return { id: m.id, description: m.description, state: 'pending' }
    return {
      id: m.id, description: m.description, appliedAt: rec.appliedAt, appVersion: rec.appVersion,
      state: recordMatches(rec, m) ? 'applied' : 'changed',
    }
  })
  // Recorded by a newer build, e.g. after a binary rollback. Expand-then-contract keeps that safe.
  const ids = new Set(migrations.map(m => m.id))
  const unknown = records
    .filter(r => !ids.has(r._id))
    .map((r): MigrationState => ({ id: r._id, description: r.description, state: 'unknown', appliedAt: r.appliedAt, appVersion: r.appVersion }))
  return [...known, ...unknown]
}
