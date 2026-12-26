/**
 * B51 (FR-20.20, `docs/architecture/updates-without-a-gap.md`, "An API that starts beside the one that runs"): an API
 * that STANDS BY. A master's update with no gap starts the new version's API beside the one that serves, on the same
 * database, with a port, a control socket and a front secret of its own (the supervisor's side is B52). It must prove
 * itself there and write nothing the version before cannot live with, until it is told to serve (B51 step 3).
 *
 * **How it is told.** `LGR_API_MODE=standby` in its environment, which the supervisor that starts it as a second child
 * sets, beside `LGR_MIGRATIONS_CONTRACT=hold` and its own `LGR_CONTROL_SOCKET`, `LGR_FRONT_SECRET` and `PORT`. No word,
 * an empty one, or `serve`, is the start as it always was. ⚠ A word this API does not know stands by too, and says so: a
 * standby writes nothing, so a misread word costs a start that serves late, never two APIs that both write.
 *
 * **What a standby does not do** (`unified.ts`): it connects without building an index or a collection
 * (`db/connection.ts#connectDB({ readOnly })`); runs only the migration steps marked as safe beside the version before
 * (`migrations/src/registry.ts#BESIDE`); checks no legal series (each check may lock one, a write); starts no start-up
 * task and no scheduler, so it takes no lease and opens no fiscal device; accepts no fiscal bridge and no other
 * socket; answers on its port only what the supervisor's proof reads ({@link standbyRefusal}); and gives on its
 * control socket only what reads (`status`, `fiscal`, `setup`) and `stop`.
 *
 * **What it says** ({@link standbyStatus}, under `standby` in the control socket's `/status`): that it stands by,
 * since when, the version it is, and its check of itself ({@link checkSelf}), which the supervisor reads before it
 * tells it to serve: the database answers, every model reads, and no migration step waits that is not marked.
 */
import { mongoose } from 'db/connection'
import type { ControlHandlers } from './control-socket.js'
import { normalizedPath } from './front-guard.js'

/** The supervisor's word to a second API child (B52), read once at the start. */
export const API_MODE_ENV = 'LGR_API_MODE'

export type ApiMode = 'serve' | 'standby'

/** What the supervisor said of this start. `unknown`: a word this API does not know, read as a standby. */
export function apiModeFromEnv(env: Record<string, string | undefined>): { mode: ApiMode; unknown?: string } {
  const said = env[API_MODE_ENV]?.trim()
  if (!said || said === 'serve') return { mode: 'serve' }
  if (said === 'standby') return { mode: 'standby' }
  return { mode: 'standby', unknown: said }
}

/**
 * B52: where a standby's start is. `starting`: it connects, reads which migrations ran, waits for their lock, or reads
 * its app. `steps`: a marked migration step runs, at its start or once more at its serve ({@link markedStep}), which no three minutes bound (the design's "its marked steps aside"): the supervisor counts their time apart, and
 * stops the standby when the update window ends. `ready`: its check of itself says the rest.
 */
export type StandbyPhase = 'starting' | 'steps' | 'ready'
let phase: StandbyPhase = 'ready'
let stepRuns = false
const phaseNow = (): StandbyPhase => (stepRuns ? 'steps' : phase)

/** `unified.ts` says where the standby's start is. */
export function standbyPhase(now: Exclude<StandbyPhase, 'steps'>): void {
  phase = now
}

/** The runner says which marked step it runs, and null when none does (`migrations/runner.ts#RunOptions.markedStep`). */
export function markedStep(id: string | null): void {
  stepRuns = id !== null
}

/**
 * B52: what a standby's control socket answers from before it connects to the database until it is ready: where its
 * start is, from memory only, and a stop, which ends the process (it serves nobody and holds nothing). The marked steps
 * run before the rest of the control socket can answer, so without this the supervisor could not tell them from a start
 * that hangs. `unified.ts` puts the full handlers over these, in the same object.
 */
export function startingHandlers(exit: () => void): ControlHandlers {
  return {
    status: () => ({ ok: false, pid: process.pid, standby: { mode: 'standby', since: state.since.toISOString(), version: state.version, phase: phaseNow(), check: null } }),
    stop: exit,
    // Asked before it is ready, it does not serve: nothing was read, taken or opened, and it goes on starting.
    serve: () => Promise.resolve({ serving: false, code: 'standby_starting', phase: phaseNow(), version: state.version, error: 'This API still starts beside the one that serves: it cannot serve yet.' }),
  }
}

let state: { mode: ApiMode; since: Date; version: string | null } = { mode: 'serve', since: new Date(), version: null }
/** The last check of itself, shared by the asks made while it runs. */
let check: { at: number; result: Promise<StandbyCheck> } | null = null

/** Reads the supervisor's word, once, at the start (`unified.ts`), and answers it. */
export function startAs(env: Record<string, string | undefined> = process.env): { mode: ApiMode; unknown?: string } {
  const said = apiModeFromEnv(env)
  state = { mode: said.mode, since: new Date(), version: env.LGR_SERVER_VERSION?.trim() || null }
  check = null
  servesFrom = 0
  phase = said.mode === 'standby' ? 'starting' : 'ready'
  stepRuns = false
  return said
}

/** On the process's own clock, in seconds: when it was told to serve; 0, its start, when it was never a standby. */
let servesFrom = 0

/** How long this API has served, in ms, on a clock that never moves back: since its start, or since the word to serve. */
export function servedForMs(): number {
  return (process.uptime() - servesFrom) * 1000
}

/** Whether this API stands by: it writes nothing and serves nothing but its proof. */
export function isStandby(): boolean {
  return state.mode === 'standby'
}

/**
 * What a standby answers on its port: the supervisor's proof, which asks the health page and the web app's first page
 * on loopback (the design's step 5), and its files. GET and HEAD only, and never a socket's upgrade.
 */
const PROOF_PATHS = new Set(['/', '/index.html', '/api/health', '/api/ready'])

/**
 * A standby refuses every other request with 503, before routing: a write, any other read (a GET may write, FR-20.6),
 * and every WebSocket, a fiscal bridge's included. `undefined`: not a standby, or a request of the proof.
 */
export function standbyRefusal(request: Request): Response | undefined {
  if (!isStandby()) return undefined
  let path = '/'
  try {
    path = normalizedPath(new URL(request.url).pathname)
  } catch {
    path = '\0'
  }
  const reads = (request.method === 'GET' || request.method === 'HEAD') && !request.headers.get('upgrade')
  if (reads && (PROOF_PATHS.has(path) || path.startsWith('/ui/'))) return undefined
  return new Response(JSON.stringify({ code: 'standby', message: 'This server is starting beside the one that serves, and answers nothing yet.' }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'retry-after': '5' },
  })
}

/** What the migrations' check reads: `migrations/start.ts#besideNow`. */
export type MigrationsNow = () => Promise<{ run: string[]; held: string[]; waiting: string[] }>

/** A standby's check of itself. `ok` only when every part passed; `problems` says each that did not, in words. */
export interface StandbyCheck {
  ok: boolean
  at: string
  problems: string[]
  /** The database answers this API's connection. */
  database: boolean
  /** What a standby's run would do now: `waiting` must be empty (the design's row 7). Null when it could not be read. */
  migrations: { run: string[]; held: string[]; waiting: string[] } | null
  /** Every model of this version read through its schema: how many, how many found a document, which failed. */
  models: { read: number; found: number; failed: Array<{ model: string; error: string }> }
  /**
   * B51 mend 1: each declared index the serve would have to BUILD (`db/indexes/verify.ts#missingDeclaredIndexes`): not in
   * a collection that holds documents, and built by no marked step. `missing` must be empty: a build there has no bound
   * inside the serve's 30 s. Null when not asked, or when it could not be read (a problem then).
   */
  indexes: { missing: Array<{ model: string; index: string }> } | null
}

/** What the index check reads: `db/indexes/verify.ts#missingDeclaredIndexes`. */
export type IndexesMissing = () => Promise<Array<{ model: string; index: string }>>

/** How long a read of the check may take. A slow database is a failed check, never a hung status. */
const READ_MS = 5_000

/**
 * The check of itself, read only: the database answers; each model of this version reads a document through its schema
 * (the design's row 6: a collection it cannot read); no migration step waits that is not marked (row 7); and no declared
 * index is missing that its serve would build (B51 mend 1: unbounded, so a restart too, row 7).
 */
export async function checkSelf(o: { migrations: MigrationsNow; indexes?: IndexesMissing; models?: string[] }): Promise<StandbyCheck> {
  const problems: string[] = []
  const database = mongoose.connection.readyState === 1
  if (!database) problems.push('The database does not answer this API.')
  let migrations: StandbyCheck['migrations'] = null
  try {
    migrations = await o.migrations()
    if (migrations.waiting.length) {
      problems.push(`${migrations.waiting.length} migration step(s) wait that are not marked as safe beside the version that serves (${migrations.waiting.join(', ')}): this version is switched to by a restart.`)
    }
  } catch (e) {
    problems.push(`The migrations could not be read: ${e instanceof Error ? e.message : String(e)}`)
  }
  const names = o.models ?? mongoose.modelNames()
  const failed: StandbyCheck['models']['failed'] = []
  let found = 0
  await Promise.all(names.map(async name => {
    try {
      if (await mongoose.model(name).findOne().maxTimeMS(READ_MS).exec()) found++
    } catch (e) {
      failed.push({ model: name, error: e instanceof Error ? e.message : String(e) })
    }
  }))
  failed.sort((a, b) => a.model.localeCompare(b.model))
  if (failed.length) problems.push(`${failed.length} model(s) could not be read: ${failed.map(f => f.model).join(', ')}.`)
  let indexes: StandbyCheck['indexes'] = null
  if (o.indexes) {
    try {
      indexes = { missing: await o.indexes() }
      if (indexes.missing.length) {
        problems.push(`${indexes.missing.length} declared index(es) are not in the database and no marked step built them (${indexes.missing.map(m => `${m.model} ${m.index}`).join(', ')}): the serve would build them with no bound on how long, so this version is switched to by a restart.`)
      }
    } catch (e) {
      problems.push(`The indexes could not be read: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { ok: problems.length === 0, at: new Date().toISOString(), problems, database, migrations, models: { read: names.length, found, failed }, indexes }
}

/** How old a check the status may answer with before it checks again. */
const CHECK_FRESH_MS = 10_000

/**
 * What the status says of a standby (`/status`'s `standby`): null when this API serves. Its check is made again when
 * the last is older than ten seconds; asks meanwhile share one.
 */
export async function standbyStatus(o: { migrations: MigrationsNow; indexes?: IndexesMissing; now?: number }): Promise<null | { mode: 'standby'; since: string; version: string | null; phase: StandbyPhase; check: StandbyCheck }> {
  if (!isStandby()) return null
  const now = o.now ?? Date.now()
  if (!check || now - check.at > CHECK_FRESH_MS) check = { at: now, result: checkSelf({ migrations: o.migrations, indexes: o.indexes }) }
  return { mode: 'standby', since: state.since.toISOString(), version: state.version, phase: phaseNow(), check: await check.result }
}

/**
 * B52: throws unless the database answers now, within {@link READ_MS}. A proven standby is not looked at again before
 * its serve, and a database that went away since holds each read for the driver's 30 s, all the serve has.
 */
export async function databaseAnswers(): Promise<void> {
  const db = mongoose.connection.readyState === 1 ? mongoose.connection.db : undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), READ_MS) })
  try {
    const ping = db ? db.command({ ping: 1 }).then(() => true, () => false) : Promise.resolve(false)
    if (!(await Promise.race([ping, late]))) throw new Error('The database does not answer this API: it cannot serve.')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * B51 step 3 (the design's step 10): what the serve does, each part named by `unified.ts`, which has them in scope. The
 * order is {@link serve}'s, and its test's (`integration/standby-start.flow.test.ts`).
 */
export interface ServeSteps {
  /** Throws unless the database answers ({@link databaseAnswers}): asked first, and once more right before the word. */
  database: () => Promise<void>
  /** The marked steps once more, over what the version before wrote since (`migrations/start.ts#runMarkedAgain`). */
  migrate: () => Promise<{ applied: string[]; caughtUp?: string[]; waiting?: string[] } | null>
  /**
   * #1448: each declared index the serve would have to build (`db/indexes/verify.ts#missingDeclaredIndexes`), read again
   * by the serve itself: the supervisor's status may be 10 s old. Any refuses the serve, before anything is written.
   */
  indexCheck: () => Promise<Array<{ model: string; index: string }>>
  /**
   * Once no step waits: each device the server held over TCP is marked as lost, so a sale waits for it (row 94). Never
   * before that check: a serve refused for a step that waits writes nothing (B51 mend 1).
   */
  markLost: () => Promise<unknown>
  /** What a normal start does before it serves: the legal series' checks, each of which may lock one. */
  checks: () => Promise<unknown>
  /** The indexes its standby built none of (`db/indexes/verify.ts#buildDeclaredIndexes`). */
  indexes: () => Promise<unknown>
  /** The control socket's handlers that write, given at the word (`Object.assign(handlers, serving)`). */
  handlers: () => void
  /** What this process has started of its schedulers and opened of its devices, read at the word: none. */
  atWord: () => Promise<{ schedulers: number; devicesOpen: number }>
  /** After the word: the finish of the marked steps, the start-up tasks and schedulers, the devices held over TCP. */
  afterWord: () => Promise<unknown>
}

/** The answer to the supervisor's serve: `serving` is the word. */
export interface ServeAnswer {
  serving: boolean
  since?: string
  version: string | null
  /** What the word found started and opened: nothing, so an API ended before it holds no device and runs no job. */
  atWord?: { schedulers: number; devicesOpen: number }
  migrations?: { applied: string[]; caughtUp: string[] } | null
  /** Why it does not serve: it stays a standby, and the supervisor ends it (row 10). */
  error?: string
  /** How long each part before the word took, in ms: the 30 s of row 10 are theirs. */
  took?: Record<string, number>
}

let serving: Promise<ServeAnswer> | null = null

/**
 * B51 step 3: the supervisor's word to a standby to serve (`POST /serve` on its control socket), made in the handover's
 * hold. In order: the database answers (B52); the marked steps once more (one that still waits and is not marked refuses the serve, which then wrote
 * nothing: the version is switched to by a restart, row 7), the indexes it would build read again (any refuses it the
 * same way, #1448), the devices the server held marked as lost, the legal
 * series' checks, the indexes, the database asked again,
 * the control socket's writers, and THE WORD: it serves, its port answers everything and accepts the bridges. Only
 * after the word, on the next turn of the loop, its finish of the marked steps, its schedulers (their leases with them)
 * and the devices it opens: an API ended at the serve's 30 seconds started none and holds none (step 10, row 10).
 *
 * Asked again while it runs, the same answer; asked of an API that serves, that it does. A part that fails leaves it a
 * standby, said in `error`, never half serving.
 */
export function serve(steps: ServeSteps, log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void }): Promise<ServeAnswer> {
  if (!isStandby()) return Promise.resolve({ serving: true, since: state.since.toISOString(), version: state.version })
  if (serving) return serving
  serving = (async (): Promise<ServeAnswer> => {
    const took: Record<string, number> = {}
    const timed = async <T>(part: string, run: () => Promise<T>): Promise<T> => {
      const t = Date.now()
      try {
        return await run()
      } finally {
        took[part] = Date.now() - t
      }
    }
    try {
      await timed('database', steps.database)
      const run = await timed('migrate', steps.migrate)
      if (run?.waiting?.length) {
        throw new Error(`${run.waiting.length} migration step(s) wait that are not marked as safe beside the version before (${run.waiting.join(', ')}): this version is switched to by a restart.`)
      }
      // #1448: an index its serve would build has no bound inside the 30 s (row 10): a restart, as for a step that waits.
      const missing = await timed('indexCheck', steps.indexCheck)
      if (missing.length) {
        throw new Error(`${missing.length} declared index(es) are not in the database and no marked step built them (${missing.map(m => `${m.model} ${m.index}`).join(', ')}): the serve would build them with no bound on how long, so this version is switched to by a restart.`)
      }
      // B51 mend 1: after the checks that refuse, never before them: a refused serve leaves no device marked lost.
      await timed('markLost', steps.markLost)
      await timed('checks', steps.checks)
      await timed('indexes', steps.indexes)
      // The checks go on past a database that went away under them, and the word is never said over one.
      await timed('databaseStill', steps.database)
      const atWord = await steps.atWord()
      // The word, with nothing awaited between it and the writers it gives.
      steps.handlers()
      state = { ...state, mode: 'serve', since: new Date() }
      servesFrom = process.uptime()
      check = null
      setTimeout(() => {
        steps.afterWord().catch(e => log.error({ err: e instanceof Error ? e.message : String(e) }, 'What follows the word that it serves failed'))
      }, 0)
      const migrations = run ? { applied: run.applied, caughtUp: run.caughtUp ?? [] } : null
      log.info({ atWord, migrations, took }, 'Told to serve: it serves')
      return { serving: true, since: state.since.toISOString(), version: state.version, atWord, migrations, took }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      log.error({ err: error, took }, 'Told to serve, it could not: it stands by')
      return { serving: false, version: state.version, error, took }
    } finally {
      serving = null
    }
  })()
  return serving
}
