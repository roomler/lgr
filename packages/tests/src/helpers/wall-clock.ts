import { mongoose } from 'db/connection'

const RealDate = Date
/**
 * The whole wall clock of this process, `by` ms from the real one: `new Date()` does not go by a patched `Date.now`. ⚠ Mongoose
 * reads its connection as gone, until its next heartbeat, when that clock goes past the last one by 20 s: not what is tested here.
 * ⚠ The class is named `Date`: Mongoose's `clone` knows a date by its constructor's name, and stored one of a nameless class as a
 * number, so a row claimed under this clock was never found again by its moment (#1630). Put it back with `setClock(0)`.
 */
export function setClock(by: number) {
  Object.defineProperty(mongoose.connection, '_lastHeartbeatAt', { get: () => null, set() {}, configurable: true })
  globalThis.Date = !by ? RealDate : class Date extends RealDate {
    constructor(...a: any[]) { if (a.length) super(...(a as [any])); else super(RealDate.now() + by) }
    static now() { return RealDate.now() + by }
    static [Symbol.hasInstance](d: unknown) { return Object.prototype.toString.call(d) === '[object Date]' }
  } as any
}
