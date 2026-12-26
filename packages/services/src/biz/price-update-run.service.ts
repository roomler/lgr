import { randomUUID } from 'node:crypto'
import type { ClientSession } from 'mongoose'
import { mongoose } from 'db/connection'
import { PriceUpdateRun, type IPriceUpdateRun } from 'db/models'
import type { AccessCaller } from './access/evaluate.js'
import { auditEntriesNotWritten, generateCorrelationId, insertAuditEntries, type AuditEntry } from './audit-log.service.js'
import {
  PRICE_UPDATE_BATCH, checkedPercents, emptyPriceUpdateResult, priceArticleEntry, priceRunEntry, priceUpdateScope, updateBatch,
  type PriceUpdateRequest, type PriceUpdateResult,
} from './bulk-pricing.service.js'
import { IdempotencyError, LEASE_MS, assertSameRequest, clientKeyIs, isDuplicateKey, requestHash } from './hot-path-key.js'

/**
 * #1231 — Update Prices under its `Idempotency-Key`: a run is applied once, and a run whose request died part way is
 * finished, never started over. The contract is the hot path's (`hot-path-key.ts`, #155), and the key lives on the run
 * (`db/models/price-update-run.model.ts`).
 *
 * - Same key, same body: the run's outcome once it is done; 409 `idempotency_in_progress` while a request holds it (a
 *   lease, renewed as it works); and once its request died (the lease lapsed), this request goes on with it.
 * - Same key, another body: 422 `idempotency_key_reused`. No key: `updateProductPrices`, as before.
 *
 * Why it is applied once: the articles are taken in id order, and each batch commits in ONE transaction with its
 * prices, their audit entries, the run's `cursor` (the batch's last id) and its counts. A batch is in the database whole
 * or not at all, so the cursor never says less than the prices did, nor more. Whoever goes on reads the scope again and
 * takes only the ids after the cursor: no article is priced twice, and one that joined or left the scope meanwhile (a
 * filter over the prices included) is judged as it stands when its turn comes. Each commit names the request holding
 * the run (`holder`) and the cursor it left, so a request whose lease lapsed under it, and whose run another took over,
 * commits nothing more.
 */

/** What a keyed run answers: the whole run's counts, the same to every request under its key. */
export type PriceRunOutcome = Omit<PriceUpdateResult, 'productChanges'>

type Counts = Pick<IPriceUpdateRun, 'matched' | 'productsUpdated' | 'pricesAdjusted' | 'skipped'>
type Run = Pick<IPriceUpdateRun, '_id' | 'requestHash' | 'userId' | 'correlationId' | 'cursor' | 'processed' | 'completedAt'> & Counts

const inProgress = () => new IdempotencyError(409, 'idempotency_in_progress', 'This price update is still running: ask again with the same Idempotency-Key.')

/** A commit found the run held by another request, or done: this request stops and writes nothing more. */
class RunTakenOver extends Error {}

/** A batch's audit entries failed on their own inside its transaction: the batch commits again without them (D-6). */
class EntriesNotWritten extends Error {
  constructor(public entries: readonly AuditEntry[], public reason: unknown) {
    super('Audit entries not written')
  }
}

export async function updateProductPricesOnce(
  orgId: string,
  user: AccessCaller & { id: string },
  req: PriceUpdateRequest,
  key: string,
): Promise<PriceRunOutcome> {
  const percents = checkedPercents(user, req)
  // Every percentage 0: nothing changes, so there is no run to keep.
  if (!Object.keys(percents).length) return outcomeOf({ matched: (await priceUpdateScope(orgId, user, req)).length })

  const hash = priceRunHash(req)
  for (let attempt = 0; ; attempt++) {
    const found = await PriceUpdateRun.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec()
    if (found) return goOn(orgId, user, req, percents, found, hash)

    const ids = await priceUpdateScope(orgId, user, req)
    const holder = randomUUID()
    let run: Run
    try {
      run = (await PriceUpdateRun.create({
        orgId, clientKey: key, requestHash: hash, userId: user.id, prices: req.prices, correlationId: generateCorrelationId(),
        matched: ids.length, holder, leaseUntil: new Date(Date.now() + LEASE_MS),
      })).toObject()
    } catch (e) {
      // Another request under this key made the run first, a moment ago: this one is a retry of it.
      if (attempt === 0 && isDuplicateKey(e)) continue
      throw e
    }
    return work(orgId, req, percents, run, holder, ids)
  }
}

/** What a retry under the key must repeat: the articles and the prices as asked (a keyed run is never a dry run). */
export function priceRunHash(req: Pick<PriceUpdateRequest, 'productIds' | 'filter' | 'prices'>): string {
  return requestHash('warehouse.bulk-pricing.update', { productIds: req.productIds, filter: req.filter, prices: req.prices })
}

/** The key's run again: its outcome, or 409 while a request holds it, or this request goes on where a dead one stopped. */
async function goOn(
  orgId: string,
  user: AccessCaller,
  req: PriceUpdateRequest,
  percents: Record<string, number>,
  found: Run,
  hash: string,
): Promise<PriceRunOutcome> {
  assertSameRequest(found.requestHash, hash)
  if (found.completedAt) return outcomeOf(found)
  const ids = await priceUpdateScope(orgId, user, req)
  const holder = randomUUID()
  const now = new Date()
  const taken = await PriceUpdateRun.findOneAndUpdate(
    { _id: found._id, orgId, completedAt: { $exists: false }, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lt: now } }] },
    { $set: { holder, leaseUntil: new Date(now.getTime() + LEASE_MS) } },
    { new: true },
  ).lean().exec()
  if (!taken) return doneOrRunning(orgId, found._id)
  return work(orgId, req, percents, taken, holder, ids)
}

/** The run's articles after its cursor, a batch at a time, then the run done: under its lease, kept while it works. */
async function work(
  orgId: string,
  req: PriceUpdateRequest,
  percents: Record<string, number>,
  run: Run,
  holder: string,
  ids: string[],
): Promise<PriceRunOutcome> {
  const stop = keepHolding(orgId, run, holder)
  try {
    const resumedAfter = run.cursor ? String(run.cursor) : null
    const todo = resumedAfter ? ids.filter((id) => id > resumedAfter) : ids
    // A run gone on with names the articles it covered and those still ahead of it, as the scope reads now.
    if (resumedAfter) await PriceUpdateRun.updateOne({ _id: run._id, orgId, holder }, { $set: { matched: run.processed + todo.length } }).exec()
    let cursor = resumedAfter
    for (let i = 0; i < todo.length; i += PRICE_UPDATE_BATCH) {
      const batch = todo.slice(i, i + PRICE_UPDATE_BATCH)
      await commitBatch(orgId, run, holder, cursor, batch, percents)
      cursor = batch[batch.length - 1]!
    }
    return outcomeOf(await complete(orgId, req, run, holder))
  } catch (e) {
    if (e instanceof RunTakenOver) return doneOrRunning(orgId, run._id)
    // Let go at once: the same key goes on after the last batch committed, without waiting out the lease.
    await PriceUpdateRun.updateOne({ _id: run._id, orgId, holder, completedAt: { $exists: false } }, { $unset: { holder: 1, leaseUntil: 1 } })
      .exec().catch(() => { /* the lease lapses instead */ })
    throw e
  } finally {
    stop()
  }
}

/** One batch, committed with its entries and the run's progress, or not at all. */
async function commitBatch(
  orgId: string,
  run: Run,
  holder: string,
  after: string | null,
  batch: string[],
  percents: Record<string, number>,
): Promise<void> {
  await committed(async (session, withEntries) => {
    // First the fence, which also holds the run until the commit: still this request's, and where it left it.
    const fenced = await PriceUpdateRun.updateOne(
      { _id: run._id, orgId, holder, completedAt: { $exists: false }, cursor: after },
      { $set: { cursor: batch[batch.length - 1] } },
      { session },
    ).exec()
    if (fenced.matchedCount !== 1) throw new RunTakenOver()
    // Fresh on every attempt: the transaction may run this again after a write conflict.
    const part = emptyPriceUpdateResult(false, batch.length)
    await updateBatch(orgId, batch, percents, part, session)
    if (withEntries) {
      await entriesIn(session, part.productChanges.map((pc) => priceArticleEntry(orgId, String(run.userId), run.correlationId, pc)))
    }
    await PriceUpdateRun.updateOne(
      { _id: run._id, orgId },
      { $inc: { processed: batch.length, productsUpdated: part.productsUpdated, pricesAdjusted: part.pricesAdjusted, skipped: part.skipped } },
      { session },
    ).exec()
  })
}

/** The run done, with its own entry when it changed something: once, by whichever request finishes it. */
async function complete(orgId: string, req: PriceUpdateRequest, run: Run, holder: string): Promise<Counts> {
  return committed(async (session, withEntries) => {
    const done = await PriceUpdateRun.findOneAndUpdate(
      { _id: run._id, orgId, holder, completedAt: { $exists: false } },
      { $set: { completedAt: new Date() }, $unset: { holder: 1, leaseUntil: 1 } },
      { new: true, session },
    ).lean().exec()
    if (!done) throw new RunTakenOver()
    if (withEntries && done.productsUpdated) await entriesIn(session, [priceRunEntry(orgId, String(run.userId), run.correlationId, req, done)])
    return done
  })
}

/** The run another request finished, or 409 while one holds it. */
async function doneOrRunning(orgId: string, id: Run['_id']): Promise<PriceRunOutcome> {
  const now = await PriceUpdateRun.findOne({ _id: id, orgId }).lean().exec()
  if (now?.completedAt) return outcomeOf(now)
  throw inProgress()
}

/**
 * Keep the lease while this request works, as `hot-path-key#keepLease` keeps a till's: a request that dies stops
 * renewing it, and the run is then free for the same key to go on with.
 */
function keepHolding(orgId: string, run: Run, holder: string): () => void {
  const timer = setInterval(() => {
    PriceUpdateRun.updateOne({ _id: run._id, orgId, holder, completedAt: { $exists: false } }, { $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } })
      .exec().catch(() => { /* the next one, or the lease lapses, which is the safe way round */ })
  }, LEASE_MS / 3)
  timer.unref?.()
  return () => clearInterval(timer)
}

/**
 * One step of a run in one transaction, its audit entries in it. When the entries alone cannot be written, the step
 * commits again without them, and the failure is logged and counted: an entry never fails what it describes (D-6).
 */
async function committed<T>(step: (session: ClientSession, withEntries: boolean) => Promise<T>): Promise<T> {
  try {
    return await inTransaction((session) => step(session, true))
  } catch (e) {
    if (!(e instanceof EntriesNotWritten)) throw e
    auditEntriesNotWritten(e.entries, e.reason)
    return inTransaction((session) => step(session, false))
  }
}

async function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession()
  const out: { value?: T } = {}
  try {
    await session.withTransaction(async () => { out.value = await work(session) })
  } finally {
    await session.endSession()
  }
  return out.value as T
}

/** The entries into the transaction. Their own failure is told apart, unless it is one the transaction retries. */
async function entriesIn(session: ClientSession, entries: readonly AuditEntry[]): Promise<void> {
  try {
    await insertAuditEntries(entries, session)
  } catch (e) {
    if ((e as { hasErrorLabel?: (label: string) => boolean })?.hasErrorLabel?.('TransientTransactionError')) throw e
    throw new EntriesNotWritten(entries, e)
  }
}

function outcomeOf(r: Partial<Counts> & Pick<Counts, 'matched'>): PriceRunOutcome {
  return { dryRun: false, matched: r.matched, productsUpdated: r.productsUpdated ?? 0, pricesAdjusted: r.pricesAdjusted ?? 0, skipped: r.skipped ?? 0 }
}
