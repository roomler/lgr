import { RestoreRun } from 'db/models'
import { logger } from '../../logger/logger.js'

/**
 * #1729: whether an inspection or a restore still works, where its row says `running`: a server that ends in the middle of one
 * leaves the row so. The run says every few seconds that it is alive, and one that is silent is told as stopped.
 *
 * ⚠ Never "every running row is dead when a server starts": while a new version comes up, the old one still works on its own.
 */

/** How often a run says that it is alive. */
export const ALIVE_EVERY_MS = 5_000
/**
 * How long a run may be silent before it counts as stopped. Far more than its longest stretch without a turn of the event loop
 * ({@link breather} gives one about ten times a second), and than an election of the database takes.
 */
export const STOPPED_AFTER_MS = 90_000
/** A run of a release from before it said so: nothing it does takes this long. */
const OLDER_RELEASE_MS = 60 * 60 * 1000

/** Writes that the run is alive, until `stop`. The clock is the database's, which both servers of a rollout share. */
export function keepAlive(runId: unknown): { stop(): void } {
  const say = () => RestoreRun.updateOne({ _id: runId, status: 'running' }, { $currentDate: { aliveAt: true } }).exec()
    .catch((e: unknown) => logger.warn({ runId: String(runId), err: e instanceof Error ? e.message : String(e) }, 'A restore could not write that it is alive'))
  void say()
  const timer = setInterval(say, ALIVE_EVERY_MS)
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}

/** Gives the event loop a turn when the last one is long enough ago: a loop over a bundle's rows awaits it at each row. */
export function breather(everyMs = 100): () => Promise<void> | undefined {
  let last = performance.now()
  return () => {
    if (performance.now() - last < everyMs) return undefined
    return new Promise<void>(resolve => setImmediate(() => { last = performance.now(); resolve() }))
  }
}

const ago = (ms: number) => ({ $subtract: ['$$NOW', ms] })
/** Runs that say `running` and are silent for too long. */
const SILENT = {
  status: 'running',
  $expr: { $cond: [{ $gt: ['$aliveAt', null] }, { $lt: ['$aliveAt', ago(STOPPED_AFTER_MS)] }, { $lt: ['$startedAt', ago(OLDER_RELEASE_MS)] }] },
}

/**
 * The rows as they are told to a person: one that says `running` and is silent is `stopped`. Only told, never written: a
 * server that was cut off from the database and comes back finishes its run, and the row then says so.
 */
export async function asTold<T extends { _id: unknown; status?: string }>(runs: T[]): Promise<T[]> {
  const running = runs.filter(r => r.status === 'running').map(r => r._id)
  if (!running.length) return runs
  const silent = new Set((await RestoreRun.find({ _id: { $in: running }, ...SILENT }, { _id: 1 }).lean().exec()).map(r => String(r._id)))
  return runs.map(r => (silent.has(String(r._id)) ? { ...r, status: 'stopped' } : r))
}

/** Whether a restore that writes, another than `but`, works on the organisation. */
export async function restoreAtWork(orgId: string, but?: unknown): Promise<boolean> {
  const runs = await RestoreRun.find({ orgId, ...(but ? { _id: { $ne: but } } : {}), mode: { $in: ['merge', 'replace'] }, status: 'running' }).lean().exec()
  return (await asTold(runs)).some(r => r.status === 'running')
}

/**
 * Refuses a writing restore while another one of the organisation is alive: the two would delete each other's rows, and the
 * second's safety copy would hold a half-written organisation. ⚠ Asked after the caller's own row is there, so of two that
 * start in one instant, on two servers too, at least one sees the other.
 */
export async function assertOnlyRestore(orgId: string, runId: unknown): Promise<void> {
  if (!(await restoreAtWork(orgId, runId))) return
  throw Object.assign(new Error('another restore of this organisation is working right now. Nothing was changed. Wait until it has ended, then inspect the bundle again'), { code: 'restore_running' })
}
