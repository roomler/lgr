/**
 * #1617, #1626: what a run that prints holds, asked of the database where its clocks are late (`hot-path-key.ts#leaseClock`), and
 * only there: a database that was away for longer than a lease, or a clock set forward, is no stall that anybody else used.
 *
 * Its document is its own while it stands undecided (one given up is `failed`) on the attempt this run made and on a lease
 * this run wrote. The device is this process's while its presence row is no younger than what this run sent it
 * (`fiscal-presence.service.ts#heldAllAlong`).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DeviceHeld, StillOurs } from '../hot-path-key.js'
import { watchDevice } from '../fiscal-presence.service.js'

/** How far the run has come: the attempt its document has by it, since when nobody else may have had the device, and the device. */
interface Run { attempt: Date | null; since: Date; device: DeviceHeld; watch(): DeviceHeld }
const runs = new AsyncLocalStorage<Run>()

/**
 * Its turn on the device came, on the document as it was read again. ⚠ Only from here on does it matter who had the device: a till
 * that reconnected while this run waited is printed on like the others.
 */
export function turnBegun(attempt: Date | null | undefined): void {
  const run = runs.getStore()
  if (!run) return
  run.attempt = attempt ?? null
  run.since = new Date()
  run.device = run.watch()
}

/** The attempt the document stands on, as this run wrote it. */
export function attemptIs(attempt: Date | null): void {
  const run = runs.getStore()
  if (run) run.attempt = attempt
}

/** Runs `work`, one print on `deviceNumber` of `doc` as it was read, with what is asked of it once it is late. */
export function asOneRun<T>(deviceNumber: string, doc: any, work: (its: StillOurs) => Promise<T>): Promise<T> {
  const run = { since: new Date(), watch: () => watchDevice({ orgId: String(doc.orgId), deviceNumber }, () => run.since) } as Run
  return runs.run(run, () => {
    turnBegun(doc.register?.fiscal?.attemptedAt)
    return work({
      stands: () => ({ 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': run.attempt }),
      device: { late: () => run.device.late(), alone: () => run.device.alone() },
    })
  })
}
