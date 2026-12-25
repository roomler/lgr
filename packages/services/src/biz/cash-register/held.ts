/**
 * #1617, #1626: what a run that prints holds, asked of the database where its clocks are late (`hot-path-key.ts#leaseClock`), and
 * only there: a database that was away for longer than a lease, or a clock set forward, is no stall that anybody else used.
 *
 * Its document is its own while it stands undecided (one given up is `failed`) on the attempt this run made and on a lease
 * this run wrote. The device is this process's while its presence row is the very claim that stood when the run's turn came
 * (`fiscal-presence.service.ts#watchDevice`).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DeviceHeld, StillOurs } from '../hot-path-key.js'
import { watchDevice } from '../fiscal-presence.service.js'

/** How far the run has come: the attempt its document has by it, and the device as it was held when its turn came. */
interface Run { attempt: Date | null; device: DeviceHeld; watch(): DeviceHeld }
const runs = new AsyncLocalStorage<Run>()

/**
 * Its turn on the device came. ⚠ Only from here on does it matter who had the device: a till that reconnected while this run waited
 * is printed on like the others, and is watched as it is held now.
 */
export function turnBegun(): void {
  const run = runs.getStore()
  if (run) run.device = run.watch()
}

/** What says whether nobody but this process has had the device since this run's turn came. */
export function deviceOfRun(): () => Promise<boolean> {
  const device = runs.getStore()?.device
  return async () => !!device && await device.alone()
}

/** The attempt the document stands on, as this run wrote it. */
export function attemptIs(attempt: Date | null): void {
  const run = runs.getStore()
  if (run) run.attempt = attempt
}

/** Runs `work`, one print on `deviceNumber` of `doc` as it was read, with what is asked of it once it is late. */
export function asOneRun<T>(deviceNumber: string, doc: any, work: (its: StillOurs) => Promise<T>): Promise<T> {
  const watch = () => watchDevice({ orgId: String(doc.orgId), deviceNumber })
  const run: Run = { attempt: doc.register?.fiscal?.attemptedAt ?? null, device: watch(), watch }
  return runs.run(run, () => work({
    stands: () => ({ 'register.fiscal.state': 'pending', 'register.fiscal.attemptedAt': run.attempt }),
    device: { late: () => run.device.late(), lost: () => run.device.lost(), alone: () => run.device.alone() },
  }))
}
