import { mongoose } from 'db/connection'
import { withDerivedFields } from 'db/plugins/invoice-number-parts'
import { logger } from '../../logger/logger.js'
import { castForModel } from './restore-cast.js'

/**
 * Writing a bundle's rows, and putting the safety copy's back. #1729: every row given is either written or refused by a
 * unique index, and both are counted; anything else ends the restore, which then goes back. A connection that was lost in
 * the middle of a batch used to count as "nothing refused", so a restore said that it had completed without those rows.
 */

/** Documents per `insertMany`. Large enough to be worth batching, small enough to stay bounded. */
const INSERT_BATCH = 500
/** A unique index refused the row: the one refusal that is an answer, and not a failure. */
const DUPLICATE_KEY = 11000

/** Insert in bounded batches, unordered, counting what the unique indexes refused. Throws unless every row is one or the other. */
export async function insertDocs(modelName: string, docs: any[]): Promise<{ inserted: number; conflicts: number }> {
  const model = mongoose.models[modelName]
  if (!model || !docs.length) return { inserted: 0, conflicts: 0 }
  let inserted = 0
  let conflicts = 0

  for (let i = 0; i < docs.length; i += INSERT_BATCH) {
    // #929: what this server derives (an invoice's running number) from the row, never as the bundle had it.
    const batch = docs.slice(i, i + INSERT_BATCH).map(d => withDerivedFields(model.collection.collectionName, castForModel(modelName, d)))
    let written: number
    let refused = 0
    try {
      // `ordered: false`: one document refused by a unique index must not stop the other 499.
      // Bypassing validation is deliberate: these documents were valid when written, and a schema that has tightened
      // since must not silently drop history on the way back in. The bundle's own checksums are the integrity story.
      written = (await model.collection.insertMany(batch, { ordered: false })).insertedCount
    } catch (e: any) {
      // The driver's error for refused rows says how many landed. ⚠ It wraps a lost connection in the same class, with a
      // `result` and no refusals: what the server then wrote of the batch is not known here.
      const errors: any[] = [e?.writeErrors ?? []].flat()
      if (!errors.length || errors.some(w => w?.code !== DUPLICATE_KEY)) throw e
      written = e?.result?.insertedCount ?? e?.insertedCount ?? 0
      refused = errors.length
    }
    if (written + refused !== batch.length) {
      throw new Error(`${modelName}: of ${batch.length} documents ${written} were written and ${refused} refused, and nothing is known of the rest`)
    }
    inserted += written
    conflicts += refused
  }
  return { inserted, conflicts }
}

/** How long the way back waits for a database that does not answer: an election takes seconds, a restart a minute or two. */
export const DATABASE_BACK_MS = 5 * 60_000
const ANSWER_MS = 10_000
/** How often one collection is begun again. */
const TRIES = 5

/** Waits until the database answers. Throws what it said last once `until` has passed. */
async function databaseAnswers(until: number): Promise<void> {
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const silent = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the database does not answer')), ANSWER_MS) })
      await Promise.race([mongoose.connection.db!.command({ ping: 1 }), silent])
      return
    } catch (e) {
      if (Date.now() >= until) throw e
      await new Promise(resolve => setTimeout(resolve, 1000))
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Puts a collection back to exactly the rows given: this org's rows go, these come. What went wrong is most often the
 * database itself, so it waits for it, and begins the collection again when it is lost once more: the two steps leave the
 * same rows however often they run. Throws when a row could not be put back.
 */
export async function putBack(modelName: string, orgId: string, docs: any[], until = Date.now() + DATABASE_BACK_MS): Promise<number> {
  const model = mongoose.models[modelName]
  if (!model) return 0
  for (let tries = 1; ; tries++) {
    await databaseAnswers(until)
    let done: { inserted: number; conflicts: number }
    try {
      await model.collection.deleteMany({ orgId: new mongoose.Types.ObjectId(String(orgId)) })
      done = await insertDocs(modelName, docs)
    } catch (e: any) {
      if (tries >= TRIES) throw e
      logger.warn({ orgId, model: modelName, err: e?.message }, 'The way back of a restore was interrupted, and begins this collection again')
      continue
    }
    if (done.conflicts) throw new Error(`${modelName}: ${done.conflicts} of ${docs.length} documents of the safety copy were refused by a unique index`)
    return done.inserted
  }
}
