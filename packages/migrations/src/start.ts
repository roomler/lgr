import type { mongo } from 'mongoose'
import { besidePlan, finishMarked, runMigrations, type ContractMode, type RunResult } from './runner.js'
import type { Migration } from './types.js'

type Db = mongo.Db

/**
 * #980 (FR-20.20): the API's own run of the migrations at its start (`MIGRATIONS_AUTO=true`), as a
 * master's supervisor says to run it.
 *
 * A master's update is a start of the new version that its update helper watches: confirmed after five
 * clean minutes, or gone back from, to the version before, which then meets the data as the new one
 * left it. The supervisor reads the helper's state (`install.rs#UpdateState`) and tells the API, in its
 * environment (`config.rs#update_env`, `migration_hold.rs`):
 *   - `LGR_MIGRATIONS_CONTRACT=hold`: this start is the switch being watched, or the state could not be
 *     read. The CONTRACT steps (`registry.ts`) are held and the rest run. Once the update is confirmed,
 *     the supervisor asks for them on the control socket (`POST /migrations/release`, `releaseHeld`),
 *     once for each start of the API: a respawned API is given the same environment, and holds again;
 *   - `LGR_MIGRATIONS_CONTRACT=try`: any other start of an installed master. A contract step that fails
 *     waits for a later start: there is no version to go back to any more, and nobody to start it again;
 *   - `LGR_MIGRATIONS_FAILED_VERSIONS`: the versions that failed their confirmation. What they applied
 *     is applied again, because the version gone back to has written in the old shape since;
 *   - `LGR_SERVER_VERSION`: what every step applied here is recorded under.
 * Anywhere else (lgrai.app, a development server) none is named, and it is the runner as it was.
 *
 * B51: an API started as a standby beside the one that serves (`LGR_API_MODE=standby`, read by the API in
 * `api/src/front/standby.ts`, which passes `StartOptions.standby`) runs only the steps marked as safe beside it
 * (`registry.ts#BESIDE`), holds every contract step, and says what waits for a restart; `runMarkedAgain` is its second
 * run, as it begins to serve.
 *
 * ⚠ The API never reads the helper's state itself. Bun opens every file without FILE_SHARE_DELETE on
 * Windows (`readFileSync`, `Bun.file().text()`, `fs.promises.readFile`, `openSync` alike, measured on
 * Bun 1.3), so a read that overlaps the helper's save fails its rename over the file ("Access is
 * denied"), and the helper could not record a confirmation or a go-back. The supervisor reads it with
 * Rust's std, which shares delete.
 */

/** What the supervisor says of this start. An unknown value holds: a held contract step costs nothing. */
export function startModeFromEnv(env: Record<string, string | undefined>): {
  contract: ContractMode
  failedVersions: string[]
  version?: string
  /** A value of `LGR_MIGRATIONS_CONTRACT` this API does not know. */
  unknown?: string
} {
  const said = env.LGR_MIGRATIONS_CONTRACT?.trim()
  const contract: ContractMode = !said ? 'apply' : said === 'hold' || said === 'try' ? said : 'hold'
  const failedVersions = (env.LGR_MIGRATIONS_FAILED_VERSIONS ?? '').split(',').map(v => v.trim()).filter(Boolean)
  return {
    contract,
    failedVersions,
    version: env.LGR_SERVER_VERSION?.trim() || undefined,
    ...(said && contract === 'hold' && said !== 'hold' ? { unknown: said } : {}),
  }
}

/** What the API's status says of its migrations (`/status`, which the supervisor's status carries). */
export interface StartMigrationsHealth {
  /** What the supervisor said of this start: `apply` when it said nothing. */
  contract: ContractMode
  /** The contract steps not applied. */
  held: string[]
  /** Why: the update is not confirmed yet (the supervisor releases them), or one of them failed. */
  heldBecause: 'confirmation' | 'failed' | null
  /** The contract steps that failed, each with its error. They wait for a later start. */
  deferred: Array<{ id: string; error: string }>
  /** When the steps held for the confirmation ran, once the supervisor released them. */
  releasedAt: string | null
  /** The steps applied again because a version that failed its confirmation had applied them. */
  reapplied: string[]
  /** The versions that failed their confirmation, as the supervisor named them. */
  failedVersions: string[]
  /**
   * B51: set only on an API started as a standby (`StartOptions.standby`). Its run applied only the marked steps
   * (`applied`, `caughtUp`); `waiting` are the steps it did not run that a restart would: not empty, this version is
   * switched to by a restart, never handed over to (the design's row 7).
   */
  standby?: { applied: string[]; caughtUp: string[]; waiting: string[]; ranAt: string; finished?: string[] }
}

let health: StartMigrationsHealth | null = null
/** How the steps held for the confirmation run, while they wait for the supervisor's release. */
let waiting: { run: () => Promise<RunResult>; o: StartOptions } | null = null
let releasing: Promise<void> | null = null
/** B51: a standby's run once more, as it was made at the start (`runMarkedAgain`). */
let besideAgain: (() => Promise<RunResult>) | null = null
/** B51: what follows the release (`StartOptions.afterRelease`), owed once by a start that was told it is not settled. */
let owedAfterRelease: StartOptions | null = null
/** That run, when a release with nothing held started it: what `releaseSettled` awaits too. */
let following: Promise<void> | null = null
/** #1283: when the release under way began, on a clock that never moves back; null when none runs. */
let releaseBegan: number | null = null

/** Runs what follows the release, once: said when it fails, never thrown. */
async function afterReleaseOnce(): Promise<void> {
  const o = owedAfterRelease
  owedAfterRelease = null
  if (!o?.afterRelease) return
  await o.afterRelease().catch((e: any) => o.warn(`Migrations: what follows the release failed: ${e?.message ?? e}`))
}

/** This process's start migrations, or `null` when it ran none (`MIGRATIONS_AUTO` off). */
export function startMigrationsHealth(): StartMigrationsHealth | null {
  return health
}

export interface StartOptions {
  db: Db
  /** The org scope, read at each run: a master's homes (`homeScope`). */
  scope: () => Promise<Record<string, unknown>>
  log: (message: string, extra?: Record<string, unknown>) => void
  /** Where what needs a person's eye is said: a step that failed, a value nobody knows. */
  warn: (message: string, extra?: Record<string, unknown>) => void
  /** The supervisor's word: `process.env` (see the header). */
  env: Record<string, string | undefined>
  migrations?: Migration[]
  /**
   * B51: this API stands by beside the version that serves (`api/src/front/standby.ts`): only the steps marked as safe
   * beside it run (`runner.ts#RunOptions.standby`), and what waits for a restart is said, never run.
   */
  standby?: boolean
  /** B52: told which marked step of a standby's run runs, its run again at the serve included (`runner.ts`). */
  markedStep?: (id: string | null) => void
  /**
   * B51 (left by B46, FR-20.123): what runs once the steps held for the confirmation ran (`releaseHeld`): the API's
   * verification of its indexes, told the version is settled, which builds the unique indexes that waited for it.
   * Its failure is said, and the release stands.
   */
  afterRelease?: () => Promise<unknown>
}

function sayDeferred(o: StartOptions, result: RunResult): void {
  for (const d of result.deferred) {
    o.warn(`Migrations: ${d.id} failed, and waits for a later start with the contract steps after it`, { migration: d.id, error: d.error })
  }
}

/** The run at the start: see the header. Throws what a failing step that is not a contract step throws. */
export async function migrateAtStart(o: StartOptions): Promise<RunResult> {
  waiting = null
  besideAgain = null
  const mode = startModeFromEnv(o.env)
  owedAfterRelease = mode.contract === 'hold' || o.standby ? o : null
  if (mode.unknown) o.warn(`Migrations: the supervisor said ${JSON.stringify(mode.unknown)} of the contract steps, which this version does not know: they are held`)
  const run = async (contract: ContractMode, standby = false) => runMigrations({
    db: o.db,
    migrations: o.migrations,
    appVersion: mode.version,
    orgFilter: await o.scope(),
    log: o.log,
    contract,
    failedVersions: mode.failedVersions,
    ...(standby ? { standby, markedStep: o.markedStep } : {}),
  })
  const result = await run(mode.contract, o.standby)
  sayDeferred(o, result)
  // B51: a standby holds every contract step, whatever the supervisor said: they wait for the release as in a watched start.
  const held = (mode.contract === 'hold' || !!o.standby) && result.held.length > 0
  health = {
    contract: mode.contract,
    held: result.held,
    heldBecause: held ? 'confirmation' : result.held.length ? 'failed' : null,
    deferred: result.deferred,
    releasedAt: null,
    reapplied: result.reapplied,
    failedVersions: mode.failedVersions,
    ...(o.standby ? { standby: { applied: result.applied, caughtUp: result.caughtUp ?? [], waiting: result.waiting ?? [], ranAt: new Date().toISOString() } } : {}),
  }
  // The release runs as at any start (never a standby's run): by then this API serves.
  if (held) waiting = { run: () => run('try'), o }
  if (o.standby) besideAgain = () => run(mode.contract, true)
  if (result.waiting?.length) o.warn(`Migrations: ${result.waiting.length} step(s) wait that are not marked as safe beside the version that serves; this version is switched to by a restart`, { waiting: result.waiting })
  o.log(result.held.length
    ? `Migrations up to date, but for ${result.held.length} contract step(s) that wait (${health.heldBecause})`
    : 'Migrations up to date', { applied: result.applied, alreadyApplied: result.alreadyApplied.length, held: result.held, reapplied: result.reapplied })
  return result
}

/** The answer to the supervisor's release (`POST /migrations/release`). */
export interface ReleaseAnswer {
  /** Nothing waits for the confirmation any more: the supervisor stops asking, for this start. */
  released: boolean
  /** A run of what was held is under way. */
  releasing: boolean
  held: string[]
}

/**
 * The supervisor's release, once it has seen the update confirmed: runs what this start held for the
 * confirmation, in the background, and answers at once. It asks again until the answer says `released`,
 * so a run that fails (the database went away) is tried again, and a run under way is never started
 * twice. A contract step that fails in it waits for a later start, as at any start that is not watched.
 */
export function releaseHeld(): ReleaseAnswer {
  const held = health?.held ?? []
  if (releasing) return { released: false, releasing: true, held }
  if (!waiting) {
    // Nothing was held, but the start was told it is not settled: what follows the release runs all the same, once.
    if (owedAfterRelease) {
      releaseBegan = performance.now()
      following = afterReleaseOnce().finally(() => { releaseBegan = null })
    }
    return { released: true, releasing: false, held }
  }
  const w = waiting
  releaseBegan = performance.now()
  releasing = (async () => {
    try {
      const result = await w.run()
      sayDeferred(w.o, result)
      health = {
        ...health!,
        held: result.held,
        heldBecause: result.held.length ? 'failed' : null,
        deferred: result.deferred,
        releasedAt: new Date().toISOString(),
        reapplied: [...(health?.reapplied ?? []), ...result.reapplied],
      }
      waiting = null
      w.o.log('Migrations: the update is confirmed, and the contract steps held while it was watched ran', { applied: result.applied, held: result.held })
      await afterReleaseOnce()
    } catch (e: any) {
      w.o.warn(`Migrations: the contract steps held while the update was watched could not run yet, and are tried again: ${e?.message ?? e}`)
    } finally {
      releasing = null
      releaseBegan = null
    }
  })()
  return { released: false, releasing: true, held }
}

/**
 * B51: the second run of a standby's marked steps, made as it begins to serve (the design's step 10; its call on the
 * control socket's serve is B51's step 3): each marked step once more, over only what the version before wrote since
 * its run in standby (`MigrationContext.since`). Throws when this process did not start as a standby.
 */
export async function runMarkedAgain(): Promise<RunResult> {
  if (!besideAgain) throw new Error('Migrations: this API did not start as a standby, and has no marked steps to run again')
  const result = await besideAgain()
  if (health?.standby) health = { ...health, standby: { applied: [...health.standby.applied, ...result.applied], caughtUp: result.caughtUp ?? [], waiting: result.waiting ?? [], ranAt: new Date().toISOString() } }
  return result
}

/**
 * B51: the finish of the marked steps (`runner.ts#finishMarked`), made by an API that stood by once it has said that it
 * serves, never before: an API ended before its word leaves them for the next run to take again. Nothing on an API that
 * did not start as a standby: a normal run finished what it ran itself.
 */
export async function finishMarkedSteps(o: { db: Db; migrations?: Migration[] }): Promise<string[]> {
  if (!besideAgain) return []
  const finished = await finishMarked({ db: o.db, migrations: o.migrations })
  if (health?.standby) health = { ...health, standby: { ...health.standby, finished } }
  return finished
}

/**
 * B51: what a standby's run would do now, read only: what its check of itself reads (`api/src/front/standby.ts`). A
 * changed checksum throws, as the run would.
 */
export async function besideNow(o: { db: Db; env: Record<string, string | undefined>; migrations?: Migration[] }): Promise<{ run: string[]; held: string[]; waiting: string[] }> {
  return besidePlan({ db: o.db, migrations: o.migrations, failedVersions: startModeFromEnv(o.env).failedVersions })
}

/** #1283: how long the release under way has run, what follows it included, or null: the API's word on what is at work. */
export function releaseRunningMs(now = performance.now()): number | null {
  return releaseBegan === null ? null : Math.max(0, now - releaseBegan)
}

/** The release under way, if any: what a test awaits. */
export async function releaseSettled(): Promise<void> {
  await (releasing ?? Promise.resolve())
  await (following ?? Promise.resolve())
}

/** Forgets this process's start migrations: for a test that runs more than one start. */
export function forgetStartMigrations(): void {
  health = null
  waiting = null
  besideAgain = null
  owedAfterRelease = null
}
