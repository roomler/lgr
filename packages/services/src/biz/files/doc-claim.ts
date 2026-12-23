import { DocFile } from 'db/models'
import { logger } from '../../logger/logger.js'

/**
 * #1602: one person at a time books, reconciles or removes a document of Files. Two reconciles at once both read what is
 * booked, both booked the difference, and the goods came in twice; two commits and two removals the same way.
 *
 * As a stock movement's claim (`warehouse.service#claimDraftMovement`): taken in one write, let go when the work ends, and
 * lapsing by itself where the server stopped in between.
 */
export const DOC_CLAIM_MS = 10 * 60_000

export class DocFileBusyError extends Error {
  readonly code = 'document_busy'
  constructor(docNumber: string) {
    super(`${docNumber} is being booked, reconciled or removed right now — try again in a moment`)
  }
}

/** Runs `work` on the document as it is once it is claimed. ⚠ What was read of it before may be old: read it here. */
export async function withDocClaim<T>(orgId: string, docFileId: string, work: (doc: any) => Promise<T>): Promise<T> {
  const now = new Date(), claimedUntil = new Date(now.getTime() + DOC_CLAIM_MS)
  const doc: any = await DocFile.findOneAndUpdate(
    { orgId, _id: docFileId, $or: [{ claimedUntil: null }, { claimedUntil: { $lt: now } }] },
    { $set: { claimedUntil } },
    { new: true, timestamps: false },
  )
  if (!doc) {
    const held = await DocFile.findOne({ orgId, _id: docFileId }).select('docNumber').lean()
    if (!held) throw new Error('DocFile not found')
    throw new DocFileBusyError(held.docNumber)
  }
  try {
    return await work(doc)
  } finally {
    // Only its own: one that lapsed and was taken by somebody else stays theirs. A removal leaves no row to let go.
    await DocFile.updateOne({ orgId, _id: docFileId, claimedUntil }, { $unset: { claimedUntil: 1 } }, { timestamps: false })
      .catch(err => logger.error({ orgId, docFileId, err }, 'A document of Files could not be let go'))
  }
}
