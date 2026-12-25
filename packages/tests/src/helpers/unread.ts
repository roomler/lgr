import { mongoose } from 'db/connection'

/**
 * #1628: reads of one collection that fail, as when the database does not answer: every read made straight through the
 * driver (`access/live.ts`) and through the models. Everything else goes on. `after`: the first so many are answered, and
 * `times`: only so many fail. Returns the way back.
 */
export function failReadsOf(collection: string, { after = 0, times = Infinity } = {}): () => void {
  let read = 0
  let nested = false // the driver's `findOne` calls its `find`: one read
  const proto = mongoose.mongo.Collection.prototype as any
  const real = { findOne: proto.findOne, find: proto.find }
  for (const name of ['findOne', 'find'] as const) {
    proto[name] = function (this: { collectionName: string }, ...args: unknown[]) {
      if (this.collectionName === collection && !nested && ++read > after && read <= after + times) {
        throw new mongoose.mongo.MongoNetworkError('connection 7 to 127.0.0.1:27017 closed')
      }
      nested = true
      try {
        return real[name].apply(this, args)
      } finally {
        nested = false
      }
    }
  }
  return () => { Object.assign(proto, real) }
}

const RealDate = Date
const realNow = Date.now

/**
 * The process's wall clock, `by` ms ahead of the machine's (0: the machine's again). It goes on running, and the steady
 * clock does not move with it. Both ways, or a jump proves nothing: Mongoose's `readyState` goes by a patched
 * `Date.now` and not by a replaced `Date`, and Bun's `new Date()` the other way round.
 */
export function moveClock(by: number): void {
  RealDate.now = by ? () => realNow() + by : realNow
  globalThis.Date = by
    ? class extends RealDate {
      constructor(...a: unknown[]) { if (a.length) super(...(a as [any])); else super(realNow() + by) }
    } as DateConstructor
    : RealDate
}
