import { Invoice } from 'db/models'
import { gracefulStop, resetGracefulStopForTests } from '../../../api/src/front/graceful-stop'

/**
 * #1756: the graceful stop, begun while the import has the sale `id` in hand: right after its insert, inside its transaction,
 * which then takes `ms` more. `ended` settles once the stop closes the database, with what `look` read just before: what an exit
 * there would have found. `forget` makes this process the next one.
 */
export function stopInTheHandOf<T>(id: unknown, look: () => Promise<T>, ms = 700): { ended: Promise<T>; forget: () => void } {
  const coll: any = Invoice.collection
  const insertOne = coll.insertOne
  const restore = () => { coll.insertOne = insertOne }
  let seen: (r: T) => void
  let fail: (e: unknown) => void
  const ended = new Promise<T>((resolve, reject) => { seen = resolve; fail = reject })
  coll.insertOne = async function (this: unknown, doc: any, ...rest: any[]) {
    const done = await insertOne.call(this, doc, ...rest)
    if (String(doc?._id) !== String(id)) return done
    restore()
    void gracefulStop('test', {
      waitMs: 20_000,
      stopCapture: async () => {},
      disconnectDevices: async () => {},
      disconnect: () => look().then(seen, fail),
      exit: () => {},
    })
    await Bun.sleep(ms)
    return done
  }
  return { ended, forget: () => { restore(); resetGracefulStopForTests() } }
}
