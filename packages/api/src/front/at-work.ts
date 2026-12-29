/**
 * #1283 (FR-20 B52): whether anything is still at work in this API, and what: the control socket's `GET /work`, which
 * the supervisor's drain asks every 100 ms before it stops this API for the next version's (the design's step 8,
 * `docs/architecture/updates-without-a-gap.md`). The supervisor's handover asks it
 * (`packages/server/src/handover.rs`), which nothing asks for yet.
 *
 * From memory only, in one go: no database, no await. So it answers in time on a loaded shop PC, and work that passes
 * from one count to the next (a request that starts a task, a task that posts to the books) is always in one of them.
 *
 * | `what` | what it is | counted by |
 * |---|---|---|
 * | `request` | a handler that runs, its client there or gone | `handlers-in-flight.ts` |
 * | `answer` | an answer still being sent, a file or a stream: its handler has settled | Bun's `pendingRequests` |
 * | `fiscal` | a receipt, a report, a command of a fiscal device | `fiscal/in-flight.ts` |
 * | `task` | a background task, its last write included | `background/task.store.ts` |
 * | `run` | a scheduled job in mid-run | `scheduler/registry.ts` |
 * | `audit` | an audit entry nobody waits for, written after its answer | `biz/audit-log.service.ts` |
 * | `timer` | what a timer of the API began by itself: an owed Z, the ask of a till's printer | `scheduler/registry.ts#beginByItself` |
 * | `import` | the documents an import has in hand, beside its `run` (#1756) | `scheduler/registry.ts#pieceOfRun` |
 * | `event` | what follows a booking after its answer: its journal entry | `events/event-bus.ts` |
 * | `control` | what this socket was asked to do: a backup, a resend, the serve | `control-socket.ts` |
 * | `migrations` | the held contract steps, which go on after `/migrations/release` answered | `migrations/start.ts` |
 *
 * What is not in it, on purpose: an open WebSocket and the replication capture, which never end by themselves; the
 * pages of the mirror, read again from the next API; the tasks of the database's rows, which a process that died leaves
 * as `processing`; the start-up tasks, which each start makes again; and what
 * a socket's message or close sets going (`fiscal-bridge.ts#setupFiscalBridgeWS`, `desktop.ts#desktopSocketHandlers`), but
 * for the status an Eltrade is asked after its bridge registered (FR-20.128): a `timer` above, and a `fiscal` command.
 *
 * ⚠ One answer that nothing is at work is not enough: a request whose client has gone may wait in this API's socket,
 * unread. The drain asks until two answers in a row, 100 ms apart, say so, with the ingress's own count at zero for both.
 * ⚠ Each ask on a connection of its own: over one kept for both, 16 of 150 requests began after the second empty answer,
 * with one opened for each, none of 150.
 */
import { fiscalRunningMs } from 'fiscal/in-flight'
import { releaseRunningMs } from 'migrations/start'
import { taskStore } from 'services/background/task.store'
import { workInFlight } from 'services/background/work-in-flight'
import { runningTicks, schedulersPaused } from 'services/scheduler/registry'
import { handlersRunning } from './handlers-in-flight.js'

export interface AtWork {
  /** Nothing is at work. Never true while {@link work} names something. */
  idle: boolean
  /** `POST /drain`'s pause holds: no scheduled run can begin before the next ask. An `idle` without it promises nothing. */
  paused: boolean
  /** How many things are at work, those past {@link NAMED_MAX} included. */
  count: number
  /** Each by name, the one that has run longest first; `ms` is null where how long is not known. */
  work: Array<{ what: string; name: string; ms: number | null }>
}

/** How many are named, the longest running of them: an answer of some KB on the busiest server. */
export const NAMED_MAX = 50

export function atWork(server: { pendingRequests?: number } | null | undefined): AtWork {
  // First: a pause whose lease is over ends here, and what it put off is then in the counts below.
  const paused = schedulersPaused()
  const now = performance.now()
  const handlers = handlersRunning(now)
  const timed = [
    ...handlers.map(h => ({ what: 'request', ...h })),
    ...fiscalRunningMs(now).map(ms => ({ what: 'fiscal', name: 'fiscal', ms })),
    ...taskStore.running(now).map(t => ({ what: 'task', ...t })),
    ...runningTicks(now).map(t => ({ what: 'run', ...t })),
    ...workInFlight(now).map(({ kind, name, ms }) => ({ what: kind, name, ms })),
  ]
  const release = releaseRunningMs(now)
  if (release !== null) timed.push({ what: 'migrations', name: 'release', ms: release })
  // Bun's count has no names and no times. It holds the requests above whose clients are there too: what is over them
  // is answers being sent. A handler whose client has gone can hide one, and then that handler is named.
  const sending = Math.max(0, (server?.pendingRequests ?? 0) - handlers.length)
  const named = timed.sort((a, b) => b.ms - a.ms).slice(0, NAMED_MAX)
    .map(w => ({ what: w.what, name: w.name, ms: Math.round(w.ms) as number | null }))
  if (sending) named.push({ what: 'answer', name: sending === 1 ? '1 answer' : `${sending} answers`, ms: null })
  const count = timed.length + sending
  return { idle: count === 0, paused, count, work: named }
}
