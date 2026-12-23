/**
 * What the fiscal devices are doing right now (FR-20.23, plan step P1-3).
 *
 * A stop must not land in the middle of a receipt. The device would be left with a receipt open,
 * and refuse everything after it until someone voids it by hand. So the API's graceful stop
 * waits until nothing is in flight here, and the master's status reports the count (the updater
 * defers on it, FR-20.20).
 *
 * Two levels, because one would not do:
 * - **Every printer command**: `getPrinter()` hands out a `tracked()` printer, so a Z-report, a
 *   clock sync or any report counts while it runs, whoever called it.
 * - **A whole receipt**: a sale or a storno is many commands (open, lines, payments, close). Between
 *   two of them nothing is running, and a stop that waited only for commands would slip in there.
 *   `fiscalOperation()` around the whole receipt keeps the count up from the first command to the
 *   last, the error path's void included.
 */

import { TURN_WAIT_MS } from './device-turn.js'
import { REPORT_MAX_MS, SERVICE_CASH_MAX_MS } from './eltrade.js'
import { logger } from 'services/logger'

/**
 * B44: how long an operation or a command is counted at most, from its start: the longest a stop waits for one
 * (`graceful-stop.ts#FISCAL_STOP_WAIT_MS`) and the close's lease (`pos.controller.ts#CLOSE_LEASE_MS`), 1710 s, which
 * `unit/graceful-stop.test.ts` holds equal. Its wait for the device's turn, then a close's Z with the float it owes
 * looked at twice. ⚠ Not every step inside is bounded: a database read or write inside a turn (the bridge's presence
 * read in `printerForOperation`, a device's or a session's row written around a receipt) has no deadline of its own,
 * and a promise that never settles would otherwise be counted for ever, holding every stop to its cap and every update
 * and move off. Past this it is no longer counted, and says so once.
 */
export const FISCAL_OPERATION_MAX_MS = TURN_WAIT_MS + 2 * SERVICE_CASH_MAX_MS + REPORT_MAX_MS

/** What is in flight, by when it began on a clock that never moves back. */
const running = new Map<number, number>()
let nextId = 0
const clockMs = () => performance.now()

function begin(): number {
  const id = ++nextId
  running.set(id, clockMs())
  return id
}

/** How many fiscal operations and commands are running now, each for {@link FISCAL_OPERATION_MAX_MS} from its start at most. */
export function fiscalInFlight(): number {
  return fiscalInFlightAt(clockMs())
}

/** {@link fiscalInFlight} at `now` (`performance.now()`'s clock): the tests' clock. */
export function fiscalInFlightAt(now: number): number {
  return fiscalRunningMs(now).length
}

/** How long each of them has run (#1283: the API's word on what is still at work). */
export function fiscalRunningMs(now = clockMs()): number[] {
  const ms: number[] = []
  for (const [id, started] of running) {
    if (now - started < FISCAL_OPERATION_MAX_MS) {
      ms.push(Math.max(0, now - started))
    } else {
      running.delete(id)
      logger.warn({ runningMs: Math.round(now - started) }, 'A fiscal operation has run past the longest one can take: no longer counted in flight')
    }
  }
  return ms
}

/** Run `run` as one fiscal operation: counted from its start until it settles, either way. */
export async function fiscalOperation<T>(run: () => Promise<T>): Promise<T> {
  const id = begin()
  try {
    return await run()
  } finally {
    running.delete(id)
  }
}

/**
 * `printer`, with each of its methods counted while the promise it returns is pending. Everything
 * else passes through: a missing optional method is still `undefined` (callers test for them), and
 * `instanceof` still holds.
 *
 * `onAnswered`, when given, hears of every command that FULFILLED, with its name and its result:
 * the device answered it. A rejection is the device not answering, and says nothing (FR-20.49).
 *
 * `around`, when given, runs each command: how a command that prints takes the device's turn.
 */
export function tracked<P extends object>(
  printer: P,
  onAnswered?: (method: string, result: unknown) => void,
  around?: (method: string, run: () => unknown) => unknown,
): P {
  const wrapped = new Map<PropertyKey, unknown>()
  return new Proxy(printer, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      let w = wrapped.get(prop)
      if (!w || (w as any).__of !== value) {
        const fn = function (this: unknown, ...args: unknown[]) {
          const run = () => value.apply(target, args)
          const result = around ? around(String(prop), run) : run()
          if (!result || typeof (result as any).then !== 'function') return result
          const id = begin()
          const settled = Promise.resolve(result).finally(() => { running.delete(id) })
          if (!onAnswered) return settled
          return settled.then(answer => {
            // ⚠ Never allowed to turn a printed receipt into an error.
            try {
              onAnswered(String(prop), answer)
            } catch {
              /* recording that the device answered is best effort */
            }
            return answer
          })
        }
        ;(fn as any).__of = value
        wrapped.set(prop, fn)
        w = fn
      }
      return w
    },
  })
}

/**
 * Resolve once nothing is in flight, or once `timeoutMs` has passed. `true` when it went idle.
 * Polled: an operation's end is rare and cheap to notice, and a poll cannot miss one.
 */
export async function whenFiscalIdle(timeoutMs: number, pollMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (fiscalInFlight() > 0) {
    if (Date.now() >= deadline) return false
    await new Promise(r => setTimeout(r, pollMs))
  }
  return true
}
