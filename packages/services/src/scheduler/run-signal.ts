/**
 * #1283 (FR-20 B52): the word that ends the network calls of a scheduled run, and nothing else of it.
 *
 * A handover waits until no scheduled run is at work (`scheduler/registry.ts#pauseSchedulers`). A run that only waits for
 * another server, an upload over a slow line or an address that never answers, would hold it for minutes. So each run
 * carries a signal, which the pause aborts: its outbound calls (`biz/outbound-fetch.ts`, the clock's sources) end on it,
 * and one it would begin after it is not begun. Its writes to the database, its files and its fiscal devices never see
 * it. The registry makes a run with a call cut again after the pause.
 *
 * It travels with the run (`AsyncLocalStorage`), so no job hands it on. What is not a scheduled run, a request or a task
 * a person started, has none, and is never cut.
 *
 * ⚠ A job that writes down for good that a call failed (a refusal, a failed state, an attempt counted) asks
 * {@link callCut} first, or runs that part with {@link neverCut}: a call cut here says nothing of the other server.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface ScheduledRun {
  readonly signal: AbortSignal
  /** A call of this run was ended or not begun because of the signal, or the run left its rest: it comes again. */
  cut: boolean
}

/** Why a call of a scheduled run ended: this server pauses its scheduled work. */
export class RunPausedError extends Error {
  constructor() {
    super('The call was ended here: this server pauses its scheduled work, and makes the run again after the pause')
    this.name = 'RunPausedError'
  }
}

const runs = new AsyncLocalStorage<ScheduledRun | undefined>()

/** `work`, as the scheduled run `run`. */
export function asRun<T>(run: ScheduledRun, work: () => T): T {
  return runs.run(run, work)
}

/** `work` of a scheduled run whose calls must go to their end: one cut there would be written down as a failure for good. */
export function neverCut<T>(work: () => T): T {
  return runs.run(undefined, work)
}

/** Whether a call of the scheduled run this is part of has been cut. Never outside one. */
export function callCut(): boolean {
  return runs.getStore()?.cut === true
}

/**
 * Asked between two items of a scheduled run (an organisation's backup, a session's close, a mail): true once the
 * schedulers are paused, and the run then ends there. What it leaves is made after the pause, by the same run again.
 */
export function leaveTheRest(): boolean {
  const run = runs.getStore()
  if (!run?.signal.aborted) return false
  run.cut = true
  return true
}

/**
 * One outbound call, given the signal it runs under: `own` (its deadline), and the scheduled run's when it is part of
 * one. Outside a run it is `call(own)`, nothing else.
 */
export async function cuttableCall<T>(own: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const run = runs.getStore()
  if (!run) return call(own)
  if (run.signal.aborted) {
    run.cut = true
    throw new RunPausedError()
  }
  try {
    return await call(AbortSignal.any([own, run.signal]))
  } catch (e) {
    throw cutOr(own, e)
  }
}

/** What a call under `own` failed with, `e`, or that the pause cut it. Its own deadline passed first: that is what it was. */
export function cutOr(own: AbortSignal, e: unknown): unknown {
  const run = runs.getStore()
  if (!run?.signal.aborted || own.aborted) return e
  run.cut = true
  return new RunPausedError()
}
