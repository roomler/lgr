import { FiscalPresence } from 'db/models'

const RealDate = Date
/**
 * The whole wall clock of this process, `by` ms from the real one: `new Date()` does not go by a patched `Date.now`. The connection
 * stays up through it: its silence is counted on the steady clock (#1628).
 * ⚠ The class is named `Date`: Mongoose's `clone` knows a date by its constructor's name, and stored one of a nameless class as a
 * number, so a row claimed under this clock was never found again by its moment (#1630). Put it back with `setClock(0)`.
 */
export function setClock(by: number) {
  globalThis.Date = !by ? RealDate : class Date extends RealDate {
    constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(RealDate.now() + by) }
    static now() { return RealDate.now() + by }
    static [Symbol.hasInstance](d: unknown) { return Object.prototype.toString.call(d) === '[object Date]' }
  } as any
}

/** The presence rows of `filter` last heartbeated `ms` ago, by the DATABASE's clock, as everything that reads them asks (#1630). */
export async function beatenAgo(filter: Record<string, unknown>, ms: number): Promise<void> {
  const { matchedCount } = await FiscalPresence.updateMany(filter, [{ $set: { heartbeatAt: { $subtract: ['$$NOW', ms] } } }] as any).exec()
  if (!matchedCount) throw new Error('no presence row to make older')
}
