/**
 * #1729: an inspection or a restore whose answer never came. The connection ends at the first proxy that waited long
 * enough (255 s at lgrai.app, less through an organisation's address) and the server works on, so the screen asks for the
 * row it writes (`RestoreRun`) until that says how it ended, or the server says that it has stopped (`restore-alive.ts`).
 */
export interface RestoreAsk {
  mode: 'inspect' | 'merge' | 'replace'
  source: { type: string; runId?: string; path?: string }
  inspectionId?: string
}

export type Followed = { ended: 'finished'; run: any } | { ended: 'not_begun' } | { ended: 'unknown' }

/** Whether `run` is what `ask` began: none of those there before it was sent, and of the same thing. No clock is compared. */
export function isRunOf(ask: RestoreAsk, before: ReadonlySet<string>, run: any): boolean {
  if (before.has(String(run?._id)) || run?.mode !== ask.mode) return false
  if (ask.inspectionId) return String(run.inspectionId ?? '') === ask.inspectionId
  if (ask.source.runId) return run.source?.runId === ask.source.runId
  return !!ask.source.path && run.source?.filename === ask.source.path.split(/[\\/]/).pop()
}

/** What the screen says of a restore that left the organisation half written, or that ended before it changed anything: a code of `backup.errors`. */
export function adviceFor(run: any): string | null {
  if (run?.mode === 'inspect') return null
  if (run?.status === 'stopped') return run.safetyFilename ? 'restore_stopped' : 'restore_stopped_before'
  // #1812: the rows came, and not all of the files.
  if (run?.status === 'incomplete') return 'restore_incomplete'
  // It failed, and so did its way back: only that leaves a detail on a run that failed.
  return run?.status === 'failed' && run.rollbackDetail ? 'restore_way_back_failed' : null
}

/** The same for a run in the history: once a restore after it has completed the organisation is whole again, and the advice is old. */
export function adviceInHistory(run: any, all: any[]): string | null {
  return all.some(r => r.mode !== 'inspect' && r.status === 'completed' && r.startedAt > run.startedAt) ? null : adviceFor(run)
}

/** Between two looks, how many of them may find no run before it counts as never begun, and how long one is waited for. */
const EVERY_MS = 3000
const NOT_BEGUN_LOOKS = 10
const LONGEST_MS = 60 * 60 * 1000

/**
 * Asks until the run has ended. A look that fails (the server restarts, the network is gone) says nothing and is
 * repeated. `going` hears of the run while it works; null from `runs` ends it (the reader went to another organisation).
 */
export async function followRestore(
  ask: RestoreAsk,
  before: ReadonlySet<string>,
  runs: () => Promise<any[] | null>,
  going: (run: any) => void,
  wait: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
): Promise<Followed> {
  let without = 0
  for (let waited = 0; waited < LONGEST_MS; waited += EVERY_MS) {
    const list = await runs().catch(() => /* no answer: it says nothing of the run, and is asked again */ undefined)
    if (list === null) return { ended: 'unknown' }
    const run = list?.find(r => isRunOf(ask, before, r))
    if (run && run.status !== 'running') return { ended: 'finished', run }
    if (run) going(run)
    else if (list && ++without >= NOT_BEGUN_LOOKS) return { ended: 'not_begun' }
    await wait(EVERY_MS)
  }
  return { ended: 'unknown' }
}
