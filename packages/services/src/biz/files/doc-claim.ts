import { DocFile } from 'db/models'
import type { ClientSession } from 'mongoose'
import { logger } from '../../logger/logger.js'
import { orgTimeZone } from '../org-day.js'
import { shopClock } from '../local-day.js'

/**
 * #1602: one person at a time books, reconciles or removes a document of Files. Two reconciles at once both read what is
 * booked, both booked the difference, and the goods came in twice; two commits and two removals the same way.
 *
 * As a stock movement's claim (`warehouse.service#claimDraftMovement`): taken in one write, let go when the work ends or
 * its server stops (`releaseDocClaims`), and lapsing by itself where the server was gone at once.
 */
export const DOC_CLAIM_MS = 10 * 60_000

export class DocFileBusyError extends Error {
  readonly code = 'document_busy'
  /** `until`: on the shop's clock (`shopClock`). */
  constructor(docNumber: string, until: string) {
    super(`${docNumber} is being booked, reconciled or removed right now — it is free again when that is done, by ${until} at the latest`)
  }
}

/** The work went on past its claim: somebody else may have the document in hand. */
export class DocClaimLostError extends Error {
  readonly code = 'document_claim_lost'
  constructor(docNumber: string) {
    super(`${docNumber}: this took longer than a document is held for one person — nothing was booked`)
  }
}

export interface DocClaim {
  /**
   * ⚠ Throws where the claim has lapsed or is no longer ours: in the transaction that books, or two people book one document.
   * A real write of the document's row, so that a claim taken over at this moment aborts one of the two.
   */
  hold(session?: ClientSession): Promise<void>
}

interface Held { orgId: string; docFileId: string; until: Date; writes: number }
/** The claims this process holds. */
const held = new Set<Held>()
/** Each `hold` moves the time by a millisecond, and an aborted transaction moves it back: anybody else's is minutes away. */
const ours = (c: Held) => ({ orgId: c.orgId, _id: c.docFileId, claimedUntil: { $gte: c.until, $lt: new Date(c.until.getTime() + 1000) } })

const letGo = (c: Held) => DocFile.updateOne(ours(c), { $unset: { claimedUntil: 1 } }, { timestamps: false })
  .catch(err => logger.error({ orgId: c.orgId, docFileId: c.docFileId, err }, 'A document of Files could not be let go'))

/** Runs `work` on the document as it is once it is claimed. ⚠ What was read of it before may be old: read it here. */
export async function withDocClaim<T>(orgId: string, docFileId: string, work: (doc: any, claim: DocClaim) => Promise<T>): Promise<T> {
  const now = new Date(), mine: Held = { orgId, docFileId, until: new Date(now.getTime() + DOC_CLAIM_MS), writes: 0 }
  const take = (): Promise<any> => DocFile.findOneAndUpdate(
    { orgId, _id: docFileId, $or: [{ claimedUntil: null }, { claimedUntil: { $lt: now } }] },
    { $set: { claimedUntil: mine.until } },
    { new: true, timestamps: false },
  ).exec()
  let doc = await take()
  if (!doc) {
    const other = await DocFile.findOne({ orgId, _id: docFileId }).select('docNumber claimedUntil').lean()
    if (!other) throw new Error('DocFile not found')
    // Let go between the two: there is no time to say, and nobody to wait for.
    if (!other.claimedUntil) doc = await take()
    if (!doc) throw new DocFileBusyError(other.docNumber, shopClock(other.claimedUntil ?? mine.until, await orgTimeZone(orgId), now))
  }
  held.add(mine)
  const hold = async (session?: ClientSession) => {
    const { matchedCount } = mine.until.getTime() > Date.now()
      ? await DocFile.updateOne(ours(mine), { $set: { claimedUntil: new Date(mine.until.getTime() + ++mine.writes) } }, { timestamps: false, ...(session ? { session } : {}) })
      : { matchedCount: 0 }
    if (!matchedCount) throw new DocClaimLostError(doc.docNumber)
  }
  try {
    return await work(doc, { hold })
  } finally {
    held.delete(mine)
    // Only its own: one that lapsed and was taken by somebody else stays theirs. A removal leaves no row to let go.
    await letGo(mine)
  }
}

/**
 * The server stops (`api/front/graceful-stop`): what it still has in hand is given back at once, not in ten minutes. Work
 * that is not done by then books nothing (`hold`).
 */
export async function releaseDocClaims(): Promise<void> {
  const all = [...held]
  held.clear()
  await Promise.all(all.map(letGo))
}
