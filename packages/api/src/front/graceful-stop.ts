/**
 * FR-20.23 (plan step P1-3) — one graceful stop, whatever asked for it: SIGTERM or SIGINT
 * (Kubernetes, a console), or the supervisor over the control socket. A Windows service delivers
 * no signal to its child, and CTRL_BREAK ends a Bun process at once without running any handler
 * (measured: exit 0xC000013A), so on a master the socket is the only way this runs.
 *
 * 1. No new connections. Requests already being served go on, and so do the open WebSockets: a
 *    receipt printing through a fiscal bridge needs its socket to finish.
 * 2. The schedulers stop ticking, and give back the leases of their `one` jobs that are not mid-tick (FR-29.27): the
 *    next process takes each at its first tick.
 * 3. Wait until no fiscal operation and no request is in flight: a request whose client has gone while its handler
 *    runs included (#1283, `handlers-in-flight.ts`), an audit entry still being written after its answer (#1584) and
 *    what a timer began by itself (`registry.ts#beginByItself`) counted as one. A request that is not fiscal is waited for up to
 *    `LGR_STOP_WAIT_MS` (25 s); a fiscal operation until it ends, up to {@link FISCAL_STOP_WAIT_MS} (B44, a cap) on a
 *    master whose supervisor gives it (under systemd or the SCM), and `LGR_STOP_WAIT_MS` elsewhere
 *    ({@link fiscalStopWaitMs}: a pod's or a container's grace is shorter), and the requests then keep their
 *    `LGR_STOP_WAIT_MS` after the last one ended, within that cap. Both counted from the
 *    stop's start, step 1, as the supervisor counts its grace from the stop it asked. Then a master's capture stops and
 *    gives its lease back (FR-20.61), and so does a tick that was still running at step 2.
 * 4. Close the fiscal bridges with 1012, releasing their presence rows (FR-24.44): the tills
 *    reconnect at once, to a pod that takes connections. Then disconnect the fiscal devices, close the
 *    control socket and the database.
 *
 * B44: the supervisor's grace is the wait of step 3 and 15 s (`packages/server/src/config.rs#api_grace`), counted from
 * the stop it asked, which is this stop's start or a moment before. So what comes after the wait is bounded inside the
 * 15 s, {@link STEP_MS} each: the capture, the leases again, the bridges, the devices and the database, 5 x 2 s = 10 s
 * at most, 5 s to spare. The leases at step 2 are inside the wait, which is counted from the stop's start. After a
 * fiscal operation the supervisor counts its 40 s from the last answer that said one was in flight, which it asks
 * each second and which can be up to 3 s older than the last this wait saw: 2 s to spare there.
 * 5. Exit 0.
 *
 * ⚠ A second call while stopping returns the first one's promise: SIGTERM arriving during a
 * socket-requested stop must not start the sequence again.
 */
import { disconnectAll } from 'fiscal/fiscal-device.service'
import { FISCAL_OPERATION_MAX_MS, fiscalInFlight } from 'fiscal/in-flight'
import { config, nodeRole, type NodeRole } from 'config'
import { workInFlight } from 'services/background/work-in-flight'
import { releaseDocClaims } from 'services/biz/files/doc-claim'
import { forgetHalt, haltSchedulers, releaseSchedulerLeases } from 'services/scheduler/registry'
import { logger } from 'services/logger'
import { handlersInFlight } from './handlers-in-flight.js'

/**
 * B44: the longest the stop waits for a fiscal operation in flight, counted from the stop's start: a CAP, 1710 s, the
 * close's own lease (`pos.controller.ts#CLOSE_LEASE_MS`, past which a close is judged dead) and the longest an operation
 * is counted in flight (`fiscal/in-flight.ts#FISCAL_OPERATION_MAX_MS`), all three held equal by
 * `unit/graceful-stop.test.ts`. Not the longest a turn can hold. What fits under it: a close's Z on an Eltrade on USB or
 * the LAN with the float it still owes looked at twice (`cash-register-till.ts#zReportOwingFloat`): the device's turn
 * (`device-turn.ts#TURN_WAIT_MS`, 330 s), 2 x 195 s and 990 s, each with its retransmits. What can go past it, and is cut
 * at it: the same over a fiscal bridge, whose margin of 15 s per attempt (`fiscal-bridge.ts#COMMAND_TIMEOUT_MARGIN_MS`)
 * makes it 1980 s; a report's priming read (up to 90 s) and the void of a receipt left open (`eltrade.ts
 * #clearOpenReceipt`, up to 540 s); a long sale, each line a command of up to 3 x 60 s; Datecs and Tremol over a bridge,
 * 60 s a command (`fiscal-bridge.ts#COMMAND_TIMEOUT_MS`). ⚠ The supervisor's long grace for the API is this and 15 s
 * (`packages/server/src/config.rs#API_FISCAL_WAIT`, held equal to it by the same test), and the limits outside it are
 * set above that.
 */
export const FISCAL_STOP_WAIT_MS = FISCAL_OPERATION_MAX_MS

/**
 * B44 W6, W6m: the fiscal wait of a node of `role` whose requests wait `waitMs`, given `givenMs` by its supervisor
 * (`LGR_FISCAL_STOP_WAIT_MS`, `config.stop.fiscalWaitMs`). The long wait, `givenMs` capped at
 * {@link FISCAL_STOP_WAIT_MS}, only on a master whose supervisor gives it: it gives it only when systemd or the
 * Windows SCM runs it (`packages/server/src/config.rs#service_manager_runs_this`), whose limits clear the long stop,
 * and keeps the API the long grace for it there (`config.rs#api_fiscal_grace`). Everywhere else it is `waitMs`, as
 * before B44:
 * - global's pods (no supervisor, `nodeRole()` global): the pod's grace (`terminationGracePeriodSeconds` 200,
 *   `LGR_STOP_WAIT_MS` 180 s, a 5 s preStop) would SIGKILL a 1710 s wait before the bridges close with 1012;
 * - the server image (a master, its supervisor not run by systemd: nothing given): the runtime SIGKILLs the container
 *   at its 30 s (`packaging/docker/compose.yaml` `stop_grace_period`, `k8s.yaml` `terminationGracePeriodSeconds`).
 * Both are needed: a role alone, or a variable alone, is not the long wait.
 */
export function fiscalStopWaitMs(role: NodeRole, waitMs: number, givenMs: number | undefined): number {
  if (role !== 'master' || !(givenMs !== undefined && givenMs > 0)) return waitMs
  return Math.max(waitMs, Math.min(givenMs, FISCAL_STOP_WAIT_MS))
}

/** B44: each step of the stop after its wait for work, at most (the head of this file: 10 s of the supervisor's 15). */
export const STEP_MS = 2000

export interface StopDeps {
  /** The HTTP server, so it stops listening and its requests in flight can be counted. */
  server?: { stop: (closeActiveConnections?: boolean) => unknown; pendingRequests?: number } | null
  /** How long a request that is not fiscal is waited for (`LGR_STOP_WAIT_MS`, 25 s). */
  waitMs: number
  /**
   * The long wait for a fiscal operation the supervisor gave (`LGR_FISCAL_STOP_WAIT_MS`): `config.stop.fiscalWaitMs`
   * unless a test says otherwise. Taken on a master only ({@link fiscalStopWaitMs}). ⚠ A test's only: `unified.ts`
   * sets neither this nor `role` (`unit/graceful-stop.test.ts` holds it).
   */
  fiscalWaitMs?: number
  /** The node's role: `nodeRole()` unless a test says otherwise. */
  role?: NodeRole
  /** How many fiscal operations are in flight: `fiscalInFlight` unless a test says otherwise. */
  fiscal?: () => number
  /** How many request handlers run: `handlersInFlight` unless a test says otherwise. */
  handlers?: () => number
  /** The clock the wait runs on: the real one unless a test says otherwise. */
  clock?: { now: () => number; sleep: (ms: number) => Promise<unknown> }
  closeControl?: () => void
  /** Disconnects the fiscal devices: `disconnectAll` unless a test says otherwise. */
  disconnectDevices?: () => Promise<unknown>
  /** FR-24.44: closes the fiscal bridges with 1012 once nothing fiscal is in flight. */
  closeBridges?: () => Promise<unknown>
  /** Closes the database. */
  disconnect?: () => Promise<unknown>
  /** `process.exit` unless a test says otherwise. */
  exit?: (code: number) => void
  /** Stops a master's replication capture and gives its lease back (FR-20.61). The engine's on a master by default. */
  stopCapture?: () => Promise<unknown>
}

let stopping: Promise<void> | undefined

export function isStopping(): boolean {
  return stopping !== undefined
}

export function gracefulStop(reason: string, deps: StopDeps): Promise<void> {
  stopping ??= run(reason, deps)
  return stopping
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Waits for `p`, at most `ms`: a step that must not hold the stop up. `p` must not reject. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([p, new Promise(r => { timer = setTimeout(r, ms) })])
  clearTimeout(timer)
}

/** A master's capture: its tailer stopped and its lease given back. Nothing off a master. */
async function stopMasterCapture(): Promise<void> {
  if (nodeRole() !== 'master') return
  await (await import('services/biz/replication/engine')).stopCapture()
}

/**
 * FR-29.27: the leases this process holds go back, never throwing. A lease names its holder's pid and ends by its
 * holder's clock: one a stop kept held the next process off until it lapsed, a minute for most jobs, and as long as
 * the clock had been wrong when a clock put back was followed by a restart (the outbox, the identity feed, the move
 * worker that unfreezes a moved org, all waiting).
 */
const giveLeasesBack = () => within(releaseSchedulerLeases(), STEP_MS)

async function run(reason: string, deps: StopDeps): Promise<void> {
  // B44 W6: on the wait's own clock, so the start it is counted from is this one (a test's clock too).
  const clock = deps.clock ?? { now: Date.now, sleep }
  const started = clock.now()
  logger.info({ reason }, 'Stopping gracefully')
  try {
    void deps.server?.stop(false)
  } catch (e: any) {
    logger.warn({ error: e?.message }, 'Stopping the HTTP listener failed')
  }
  haltSchedulers()
  // FR-20.127: a turn of the loop, for the answer to the control socket's ask that began this stop in its own turn
  // (`control-socket.ts`, `onlyIfIdle`): a stop with nothing to wait for closes that socket before the answer is out.
  await sleep(0)
  await giveLeasesBack()

  // B44 (the fresh review of #1370, F7): counted from the stop's start, the leases' 2 s inside it.
  const left = await waitForWork(deps, started)
  if (left.fiscal > 0 || left.requests > 0) {
    logger.warn({ ...left, waitedMs: clock.now() - started }, 'Stopping with work still in flight: the wait ran out')
  }
  // Writes made while it stops are not lost: the next process tails from the point the capture saved.
  await within(Promise.resolve().then(deps.stopCapture ?? stopMasterCapture).catch((e: any) => {
    logger.warn({ error: e?.message }, 'Stopping the replication capture failed: its lease lapses by itself')
  }), STEP_MS)
  // #1602: with them the documents of Files a job still has in hand, in the same step: the B44 budget has no room for another.
  await Promise.all([giveLeasesBack(), within(releaseDocClaims(), STEP_MS)])

  // B44: each within its STEP_MS, so the stop ends inside the supervisor's grace.
  await within(Promise.resolve().then(() => deps.closeBridges?.()).catch((e: any) => {
    logger.warn({ error: e?.message }, 'Closing the fiscal bridges failed')
  }), STEP_MS)
  await within(Promise.resolve().then(deps.disconnectDevices ?? disconnectAll).catch((e: any) => {
    logger.warn({ error: e?.message }, 'Disconnecting the fiscal devices failed')
  }), STEP_MS)
  try {
    deps.closeControl?.()
  } catch { /* the process is going anyway */ }
  try {
    if (deps.disconnect) await Promise.race([deps.disconnect(), sleep(STEP_MS)])
  } catch { /* the process is going anyway */ }
  logger.info({ reason, ms: clock.now() - started }, 'Stopped')
  ;(deps.exit ?? (code => process.exit(code)))(0)
}

/**
 * B44: step 3's wait, on `deps.clock`. It ends when nothing is in flight, or at its deadline: while a fiscal operation
 * is in flight, the stop's start (`started`, on the same clock) and `fiscalWaitMs`; with none, the stop's start and
 * `waitMs`, or the end of the last fiscal operation it saw and `waitMs` when that is later (the request that carried it
 * still writes its result), never past the fiscal bound. What is left in flight when it ends.
 */
export async function waitForWork(deps: StopDeps, started?: number): Promise<{ fiscal: number; requests: number }> {
  const clock = deps.clock ?? { now: Date.now, sleep }
  const fiscal = deps.fiscal ?? fiscalInFlight
  const handlers = deps.handlers ?? handlersInFlight
  started ??= clock.now()
  const fiscalLimit = started + fiscalStopWaitMs(deps.role ?? nodeRole(), deps.waitMs, deps.fiscalWaitMs ?? config.stop.fiscalWaitMs)
  let lastFiscal: number | undefined
  for (;;) {
    const now = clock.now()
    // #1283: both. Bun's count holds an answer still being sent, whose handler has settled; ours a handler that still
    // runs, whose client has gone.
    const left = { fiscal: fiscal(), requests: Math.max(handlers(), deps.server?.pendingRequests ?? 0) + afterAnswers() }
    if (left.fiscal > 0) lastFiscal = now
    if (left.fiscal === 0 && left.requests === 0) return left
    const deadline = left.fiscal > 0
      ? fiscalLimit
      : Math.min(fiscalLimit, Math.max(started, lastFiscal ?? started) + deps.waitMs)
    if (now >= deadline) return left
    await clock.sleep(100)
  }
}

/**
 * #1584: what goes on with no request in flight and is waited for as one: audit entries, what a timer began, and the document an
 * import has in hand (#1756, `scheduler/registry.ts#pieceOfRun`), which begins no other once the schedulers are halted.
 */
function afterAnswers(): number {
  return workInFlight().filter(w => w.kind === 'audit' || w.kind === 'timer' || w.kind === 'import').length
}

/**
 * B44: the control socket's `GET /fiscal`, the supervisor's ask each second while the API stops (`unified.ts`): the
 * count of fiscal operations in flight in this process, read from memory only, never the database.
 */
export function fiscalAnswer(): { fiscalInFlight: number } {
  return { fiscalInFlight: fiscalInFlight() }
}

/** Tests only: forget a stop that has run. */
export function resetGracefulStopForTests(): void {
  stopping = undefined
  forgetHalt()
}
