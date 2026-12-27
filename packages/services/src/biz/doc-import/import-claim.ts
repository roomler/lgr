import { randomUUID } from 'node:crypto'
import type { ClientSession } from 'mongoose'
import { SchedulerLease } from 'db/models'
import { logger } from '../../logger/logger.js'
import { SCHEDULER_HOLDER, takeSchedulerLease } from '../../scheduler/registry.js'
import { shopClock } from '../local-day.js'
import { orgTimeZone } from '../org-day.js'
import { clean } from './detect.js'
import { bareNumber, isDelivery } from './dedupe.js'
import type { ImportTarget } from './types.js'

/**
 * #1563: one import at a time makes a document. Two of them at once both found nothing of it in the system, and both
 * booked it. The claim is a lease under the document's own key, among those of the jobs that run in one place at a time
 * (`SchedulerLease`): its holder renews it while it works and lets it go when it is done.
 *
 * That is how a half that is still being made is told from one whose import is gone: whoever holds the claim is the only
 * import of the document there is, so what it finds half made nobody makes any more. An import that was cut leaves a
 * claim that lapses after {@link IMPORT_CLAIM_MS}; on a master the next API lapses it at its start (`dead-holders.ts`
 * reads the holder's name, the third part).
 */
export const IMPORT_CLAIM_MS = 120_000

export class ImportBusyError extends Error {
  readonly code = 'import_busy'
  constructor(reference: string, until: string) {
    super(`${reference} is being imported right now, or its import was cut a moment ago — import it again from ${until} on`)
  }
}

/** The work went on past its claim: another import may have the document in hand. */
export class ImportClaimLostError extends Error {
  readonly code = 'import_claim_lost'
  constructor(reference: string) {
    super(`${reference}: its import took longer than a document is held for one — nothing was booked, import it again`)
  }
}

/** ⚠ Called in the transaction that books: a write of the claim, so that one taken over at this moment aborts one of the two. */
export type Hold = (session: ClientSession) => Promise<void>

/** What `dedupe.ts` finds a document by, or null for one without a number, of which nobody can say that it is here. */
export function importKey(target: ImportTarget, mapped: any): string | null {
  const reference = clean(target === 'movement' ? mapped?.marker : mapped?.reference)
  if (!reference) return null
  // One number of a sender's, with the zeros before it or without (#1700).
  if (target === 'movement') return `movement:${isDelivery(reference) ? reference.replace(/(?<=:).+/, bareNumber) : reference}`
  if (mapped.type === 'cash_sale') return `cash_sale:${reference}`
  return `${mapped.type || 'invoice'}:${mapped.direction || 'outgoing'}:${mapped.direction === 'incoming' ? bareNumber(reference) : reference}`
}

/** The time a person is told to come back at, on the shop's clock, which shows whole minutes: the next one. */
export const comeBackAt = async (orgId: string, until: Date): Promise<string> => shopClock(new Date(Math.ceil(until.getTime() / 60_000) * 60_000), await orgTimeZone(orgId))

export async function withImportClaim<T>(orgId: string, key: string, work: (hold: Hold) => Promise<T>): Promise<T> {
  const _id = `doc-import:${orgId}:${key}`, reference = key.slice(key.lastIndexOf(':') + 1)
  // The process's name in its first three parts, and this import's own after it: two of one process are two.
  const holder = [...SCHEDULER_HOLDER.split('#'), '', ''].slice(0, 3).concat(randomUUID()).join('#')
  if (!await takeSchedulerLease(_id, holder, IMPORT_CLAIM_MS)) {
    const other = await SchedulerLease.findById(_id).lean()
    throw new ImportBusyError(reference, await comeBackAt(orgId, other?.leaseUntil ?? new Date()))
  }
  const until = () => new Date(Date.now() + IMPORT_CLAIM_MS)
  const renew = setInterval(() => {
    void SchedulerLease.updateOne({ _id, holder }, { $set: { leaseUntil: until() } }).exec()
      .catch(err => logger.warn({ orgId, key, err }, 'The claim of an import could not be renewed'))
  }, IMPORT_CLAIM_MS / 4)
  try {
    return await work(async (session) => {
      const { matchedCount } = await SchedulerLease.updateOne({ _id, holder, leaseUntil: { $gt: new Date() } }, { $set: { leaseUntil: until() } }, { session }).exec()
      if (!matchedCount) throw new ImportClaimLostError(reference)
    })
  } finally {
    clearInterval(renew)
    // Only its own. One that cannot be let go lapses.
    await SchedulerLease.deleteOne({ _id, holder }).exec().catch(err => logger.warn({ orgId, key, err }, 'The claim of an import could not be let go'))
  }
}
