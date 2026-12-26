/**
 * #1283 (FR-20 B52): work this process goes on with that no other count holds, by name and since when: a journal entry
 * booked after its request answered (`events/event-bus.ts`), an audit entry nobody waits for (`biz/audit-log.service.ts`),
 * a task's last write, what a timer of the API began (`scheduler/registry.ts#beginByItself`), what the control socket was
 * asked to do. The API's word on what is still at work reads it (`api/src/front/at-work.ts`), before a handover stops the API.
 */

/** One piece of work that runs: what a person can be told of it, and for how long it has run. */
export interface WorkItem {
  name: string
  ms: number
}

const running = new Map<number, { kind: string; name: string; began: number }>()
let nextId = 0

/** `run`, counted from its call until it settles, either way. What it returns or throws is handed on as it is. */
export async function countWork<T>(kind: string, name: string, run: () => Promise<T> | T): Promise<T> {
  const id = ++nextId
  running.set(id, { kind, name, began: performance.now() })
  try {
    return await run()
  } finally {
    running.delete(id)
  }
}

/** What runs now, on a clock that never moves back. */
export function workInFlight(now = performance.now()): Array<WorkItem & { kind: string }> {
  return [...running.values()].map(w => ({ kind: w.kind, name: w.name, ms: Math.max(0, now - w.began) }))
}
