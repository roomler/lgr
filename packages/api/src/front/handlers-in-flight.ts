/**
 * #1283 (FR-20 B52): how many request handlers run in this process, counted by the API itself.
 *
 * Bun's `pendingRequests` is not that count: it falls as the client's connection closes, while the handler runs on and
 * writes (measured, Bun 1.4.4 and 1.4.5). A page that is closed, a till's network that drops, or Bun's own idle limit
 * (30 s with no answer, `lib/long-request.ts`) does that to a sale in the middle of its writes. The stop that waited
 * for `pendingRequests` alone then ended the process there: the invoice booked, its stock never taken.
 *
 * {@link countHandlers} goes around the whole of the framework's work on a request, by Elysia's `wrap`: its hooks, the
 * route, its error handler. So a hook that refuses, a 404, a derive or a handler that throws and a WebSocket's upgrade
 * are up at the entry and down at the end like any other. A pair of hooks would not do: `onAfterResponse` does not run
 * for a request that an `onRequest` hook answered.
 *
 * What it does not hold, on purpose: an answer that is a stream still being read, and an open WebSocket. Their handler
 * has settled. A stream whose client is there is in `pendingRequests`, which the stop waits for as well
 * (`graceful-stop.ts#waitForWork`), and one whose client went is cancelled.
 */
import { FISCAL_OPERATION_MAX_MS } from 'fiscal/in-flight'
import { logger } from 'services/logger'

/**
 * How long a handler is counted at most: the longest work any request is given (the close of a till, `pos.controller.ts
 * #CLOSE_LEASE_MS`). One that never settles is given up here, so it does not hold every later stop to its whole wait.
 */
export const HANDLER_MAX_MS = FISCAL_OPERATION_MAX_MS

/** The handlers that run, by when each began, on a clock that never moves back. */
const running = new Map<number, number>()
let nextId = 0

/** How many handlers run now, whether their clients are still there or not. */
export function handlersInFlight(now = performance.now()): number {
  let n = 0
  for (const [id, began] of running) {
    if (now - began < HANDLER_MAX_MS) {
      n++
    } else {
      running.delete(id)
      logger.warn({ runningMs: Math.round(now - began) }, 'A request handler has run past the longest one can take: no longer counted in flight')
    }
  }
  return n
}

/**
 * `handle`, counted from its call until it settles. What it returns is handed on as it is, the same promise: a request
 * waits for nothing and fails by nothing because it is counted.
 */
export function countHandlers<A extends unknown[], R>(handle: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    const id = ++nextId
    running.set(id, performance.now())
    const settled = () => { running.delete(id) }
    let answer: R
    try {
      answer = handle(...args)
    } catch (e) {
      settled()
      throw e
    }
    if (answer instanceof Promise) void answer.then(settled, settled)
    else settled()
    return answer
  }
}
