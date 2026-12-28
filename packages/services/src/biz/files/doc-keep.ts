import { DocFile, File as FileModel, StockMovement } from 'db/models'
import { createAuditEntry } from '../audit-log.service.js'
import { enteredByHand, sameBooking } from '../doc-import/hand-delivery.js'
import { withArticles } from '../doc-import/dedupe.js'
import { ImportBusyError, importKey, withImportClaim } from '../doc-import/import-claim.js'
import { linkFile } from '../doc-import/persist.js'
import { inTransaction } from '../transaction.js'
import { reconcileMovementsOf } from './doc-booked.js'
import type { DocClaim } from './doc-claim.js'

/**
 * #1763: a paper of Files that is kept with the delivery somebody entered by hand. Nothing is booked. The movement takes the
 * mark an import would have left in its note, so every check that knows a delivery by it knows this one; the row names it in
 * `committedIds`, and in `handIds`, which says that the row did not make it.
 *
 * What the paper says otherwise is no longer lost and not booked in silence: the row then reads as booked from other bytes
 * (`isStaleBooking`), and the plan of a changed delivery compares the two (`doc-reconcile`).
 *
 * ⚠ The goods are the person's: neither `letGo` nor a removal of the file takes them out of stock.
 */
const REFUSED = {
  hand_gone: 'the delivery entered by hand was changed or taken back since, or another file is kept with it: read this document again',
  hand_draft: 'the delivery entered by hand is not confirmed, so its goods are not in stock: confirm it or delete it, then read this document again',
  hand_booked: 'this document has booked something already',
  hand_reconciled: 'a difference was booked for this document since: remove the document instead, which takes that back and leaves the delivery entered by hand',
  hand_none: 'this document is not kept with a delivery entered by hand',
} as const
type Refused = keyof typeof REFUSED
export const KEEP_REFUSED = REFUSED
const refused = (doc: any, code: Refused) => ({ fileId: String(doc.fileId), ok: false as const, code, error: REFUSED[code] })
const marked = (notes: unknown, marker: string): string => [String(notes ?? '').trim(), `(${marker})`].filter(Boolean).join(' ')
const unmarked = (notes: unknown, marker: string): string => String(notes ?? '').replace(`(${marker})`, '').trim()

/** The person said that `movementId` is this paper's delivery. `doc` is claimed. */
export async function keepWithMovement(orgId: string, userId: string, doc: any, movementId: string, claim: DocClaim) {
  const a: any = doc.analysis
  if (a.target !== 'movement' || !a.mapped?.marker || doc.committedIds?.length) return refused(doc, 'hand_booked')
  const movements = [a.mapped, ...(a.extraMovements ?? [])], marker = String(a.mapped.marker)
  return withImportClaim(orgId, importKey('movement', a.mapped)!, async (hold) => {
    // Asked again: an id that the question does not name is nothing.
    const m = (await enteredByHand(orgId, movements)).rows.find(r => String(r._id) === movementId)
    if (!m) return refused(doc, 'hand_gone')
    if (m.status !== 'completed') return refused(doc, 'hand_draft')
    const same = sameBooking(await withArticles(orgId, movements), m), notes = marked(m.notes, marker)
    const kept = await inTransaction(async (session) => {
      await hold(session)
      await claim.hold(session)
      // Its revision is the lock of an edit and of a revert, and of another file at this moment.
      const { matchedCount } = await StockMovement.updateOne({ orgId, _id: m._id, status: 'completed', reversedBy: null, revision: m.revision ?? null }, { $set: { notes }, $inc: { revision: 1 } }, { session })
      if (!matchedCount) return false
      await linkFile(orgId, String(doc.fileId ?? ''), 'stock_movement', String(m._id), session)
      await DocFile.updateOne({ orgId, _id: doc._id }, {
        $set: {
          status: 'committed', committedTarget: 'movement', committedIds: [m._id], handIds: [m._id], markers: [...new Set([...(doc.markers ?? []), marker])],
          committedChecksum: same ? doc.currentChecksum : `entered by hand: ${m.movementNumber}`, committedVersion: same ? doc.version : 0,
          ...(m.contactId ? { committedContactId: m.contactId } : {}),
        },
        $unset: { supersededBy: 1, ...(m.contactId ? {} : { committedContactId: 1 }) },
      }, { session })
      return true
    })
    if (!kept) return refused(doc, 'hand_gone')
    createAuditEntry({ orgId, userId, action: 'keep', module: 'files', entityType: 'DocFile', entityId: String(doc._id), entityName: doc.originalName, changes: [{ field: 'number', oldValue: null, newValue: m.movementNumber }] })
    createAuditEntry({ orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement', entityId: String(m._id), entityName: m.movementNumber, changes: [{ field: 'notes', oldValue: m.notes ?? null, newValue: notes }] })
    return { fileId: String(doc.fileId), ok: true, id: String(m._id), ids: [String(m._id)], number: m.movementNumber, kept: true, differs: !same }
  }).catch((e) => {
    // Another file of the number is in hand: said as an answer, as an import says it.
    if (e instanceof ImportBusyError) return { fileId: String(doc.fileId), ok: false, code: e.code, error: e.message }
    throw e
  })
}

/** The movements of a row that a person entered: their mark goes with the row's word that they are its own. Answers their numbers. */
export async function unmarkByHand(orgId: string, userId: string, doc: any): Promise<string[]> {
  if (!doc.handIds?.length) return []
  const numbers: string[] = []
  for (const m of await StockMovement.find({ orgId, _id: { $in: doc.handIds } }).select('notes movementNumber').lean()) {
    numbers.push(m.movementNumber)
    const notes = (doc.markers ?? []).reduce(unmarked, String(m.notes ?? ''))
    if (notes === String(m.notes ?? '')) continue
    await StockMovement.updateOne({ orgId, _id: m._id }, { $set: { notes }, $inc: { revision: 1 } })
    createAuditEntry({ orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement', entityId: String(m._id), entityName: m.movementNumber, changes: [{ field: 'notes', oldValue: m.notes ?? null, newValue: notes }] })
  }
  return numbers
}

/** Taken back: the paper is a document that is not booked again, and the delivery is as it was entered. `doc` is claimed. */
export async function letGo(orgId: string, userId: string, doc: any, claim: DocClaim) {
  const own = (doc.handIds ?? []).map(String)
  if (!own.length) return refused(doc, 'hand_none')
  if (doc.committedIds.some((id: unknown) => !own.includes(String(id))) || (await reconcileMovementsOf(orgId, doc)).length) return refused(doc, 'hand_reconciled')
  await claim.hold()
  const numbers = await unmarkByHand(orgId, userId, doc)
  await FileModel.updateOne({ orgId, _id: doc.fileId, entityId: { $in: own } }, { $unset: { entityType: 1, entityId: 1 } })
  await DocFile.updateOne({ orgId, _id: doc._id }, {
    $set: { status: doc.extractedText ? 'extracted' : 'uploaded', committedIds: [], markers: [], analysis: null },
    $unset: { handIds: 1, committedTarget: 1, committedChecksum: 1, committedVersion: 1, committedContactId: 1 },
  })
  createAuditEntry({ orgId, userId, action: 'let_go', module: 'files', entityType: 'DocFile', entityId: String(doc._id), entityName: doc.originalName, changes: [{ field: 'number', oldValue: numbers.join(', '), newValue: null }] })
  return { fileId: String(doc.fileId), ok: true as const }
}
