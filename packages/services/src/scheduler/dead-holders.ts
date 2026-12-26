/**
 * FR-20.127 (B52): the scheduler leases of an API that is gone, taken over at once. An API that is ended hard keeps its
 * leases until they lapse (`registry.ts#leaseMsOf`), 18 hours for the retention: another process cannot tell a dead holder
 * from a slow one. A master's supervisor can. It draws a name for each API it starts, which the leases and the database
 * connections of that API carry, and tells the next one the names of those whose exit it read (`instance.rs`).
 *
 * ⚠ Only those names. Any other holder's lease lapses as ever: one of an API older than the names, one of a supervisor
 * before this one, and every one on global, whose pods know nothing of each other.
 *
 * ⚠ A dead API's write may still be on its way in the database, and land after its process is gone: one that waits for a
 * lock, or that the database has not read from its connection yet. So nothing is taken before the database holds no
 * connection of that name any more, at work or idle, and no transaction. What still runs has {@link LANDS_MS} to end by
 * itself, since it may be a sale's `printed`, and is ended then. When nothing left cannot be shown within
 * {@link WITHIN_MS}, nothing is taken, and the leases lapse.
 */
import { config } from 'config'
import { instanceOfAppName, mongoose } from 'db/connection'
import { logger } from '../logger/logger.js'

/** How long the look and the end of what is left may take. Only the schedulers wait for it, and for {@link LEASES_MS}. */
export const WITHIN_MS = 2_000
/** How long a write of an API that is gone may take to end by itself. */
export const LANDS_MS = 1_000
/** How long the write of the leases may take: a database that takes no write must not hold the schedulers up. */
export const LEASES_MS = 1_000
const EVERY_MS = 50

/** The name a lease's holder carries, after its host and its process number. */
export const instanceOfHolder = (holder: string): string | undefined => holder.split('#')[2] || undefined

/** What `run` answers, or a refusal once `ms` are over, whether or not the database ever answers. */
async function inTime<T>(ms: number, run: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the database did not answer in ${ms} ms`)), ms) })
  try {
    return await Promise.race([run, late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Whether the database holds nothing of `gone` any more. `false` when it cannot be shown: a look that does not show this
 * very process (it would not show another one either), or a connection that stays.
 */
async function nothingLeft(gone: Set<string>, own: string, until: number): Promise<boolean> {
  const admin = mongoose.connection.getClient().db('admin')
  const lands = Date.now() + LANDS_MS
  for (;;) {
    const left = until - Date.now()
    if (left <= 0) return false
    // `allUsers: false`: the operations of this user, which every API of a server is; more needs a right it has not.
    const all = await admin.aggregate([{ $currentOp: { allUsers: false, idleConnections: true } }], { maxTimeMS: left }).toArray()
    const names = all.map(op => ({ op, name: instanceOfAppName(op.appName) }))
    if (!names.some(o => o.name === own)) return false
    const theirs = names.filter(o => o.name && gone.has(o.name)).map(o => o.op)
    if (!theirs.length) return true
    // A transaction left open, which has no operation to end. Nobody can commit it once its connections are gone.
    const open = theirs.filter(op => op.type === 'idleSession')
    if (open.length === theirs.length) await admin.command({ killSessions: open.map(op => ({ id: op.lsid.id })), maxTimeMS: left })
    else if (Date.now() >= lands) for (const op of theirs) if (op.active && op.opid !== undefined) await admin.command({ killOp: 1, op: op.opid })
    await new Promise(done => setTimeout(done, EVERY_MS))
  }
}

/**
 * Lapses the leases that the APIs named in `gone` still hold, so that each job runs here at its first tick. Called before
 * the schedulers start. Answers the jobs; never throws, and never takes longer than {@link WITHIN_MS} and {@link LEASES_MS}.
 */
export async function takeOverFromGone(gone: string[], o: { own?: string; withinMs?: number } = {}): Promise<string[]> {
  const own = o.own ?? config.front.instance
  if (config.node.role !== 'master' || !own) return []
  const names = new Set(gone.filter(n => n !== own))
  if (!names.size) return []
  const within = o.withinMs ?? WITHIN_MS
  let held: Array<{ _id: string; holder: string }> = []
  try {
    const { SchedulerLease } = await import('db/models')
    const shown = await inTime(within, (async () => {
      const until = Date.now() + within
      held = (await SchedulerLease.find({ leaseUntil: { $gt: new Date() } }).maxTimeMS(within).lean().exec()).filter(l => names.has(instanceOfHolder(l.holder) ?? ''))
      return !held.length || nothingLeft(names, own, until)
    })())
    if (!held.length) return []
    if (!shown) throw new Error('its connections could not be shown to be gone')
    // By its holder, whom another process that took one meanwhile has replaced. One that lands late does no harm for that.
    await inTime(LEASES_MS, SchedulerLease.updateMany({ holder: { $in: held.map(l => l.holder) } }, { $set: { leaseUntil: new Date(0) } }, { maxTimeMS: LEASES_MS }).exec())
    logger.info({ jobs: held.map(l => l._id) }, 'The leases of an API that is gone are taken over')
    return held.map(l => l._id)
  } catch (e) {
    logger.warn({ jobs: held.map(l => l._id), error: e instanceof Error ? e.message : String(e) }, 'The leases of an API that is gone are not taken over: they lapse by themselves')
    return []
  }
}
