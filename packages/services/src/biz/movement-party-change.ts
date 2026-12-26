import { mongoose } from 'db/connection'
import { Contact, StockMovement } from 'db/models'
import type { IStockMovement } from 'dal/entities'
import { getRepos } from '../context.js'
import { createAuditEntry } from './audit-log.service.js'
import { inactiveContactRefusal } from './inactive-contact.js'
import { finishReleaseOf, movementHolder } from './movement-holder.service.js'

/**
 * #1391 (owner, 2026-12-19): a hand-made movement's contact changes when it is booked too. A party is no booking: no
 * stock, cost, price, journal entry or count moves, so none of a booked edit's refusals stand in its way
 * (`movement-edit.service`: an import's marker, a posted entry, a reversal), nor its capability (`movements.edit-booked`).
 *
 * - A movement a document holds follows that document (`movementHolder`: an invoice, a bill, a till sale, a Files
 *   import, a production order): refused, naming it, `movement_party_follows_document`. Its party is the document's
 *   (`document/movement-party.ts`), and changed there. A Files import and a production order have no contact to
 *   change: the refusal says their movement's partner is fixed by them (`holder: 'file' | 'production_order'`).
 * - Its reversal follows it, if it named the same party: what it made. A reversal changed alone leaves its original.
 * - Each write is a compare-and-set on the party and the `revision` it read, raises `revision` as an edit does (a page
 *   open on the old one is told), and has its own audit entry; the reversal's is correlated by the movement.
 */

export type MovementPartyRefusalCode = 'movement_party_follows_document' | 'contact_not_found' | 'contact_inactive' | 'movement_changed'

/** Why a booked movement's party was not changed, as the API answers it. */
export class MovementPartyError extends Error {
  constructor(readonly status: 404 | 409 | 422, readonly code: MovementPartyRefusalCode, message: string, readonly params: Record<string, unknown> = {}) {
    super(message)
  }

  get body(): Record<string, unknown> {
    return { ...this.params, code: this.code, message: this.message }
  }
}

const idText = (v: unknown) => (v == null || v === '' ? '' : String((v as { _id?: unknown })._id ?? v))

/**
 * Move booked movement `movementId` to contact `contactId` (`null`: to nobody). Null when the org has no such movement; a
 * `MovementPartyError` when it may not move. `revision`: the one the page loaded, as a booked edit sends it.
 */
export async function changeMovementParty(
  orgId: string, movementId: string, contactId: string | null, userId: string, opts: { revision?: number } = {},
): Promise<IStockMovement | null> {
  const r = getRepos()
  if (!mongoose.isValidObjectId(movementId)) return null
  await finishReleaseOf(orgId, movementId, userId)
  const m: any = await StockMovement.findOne({ _id: movementId, orgId }).lean().exec()
  if (!m) return null
  const movementNumber = String(m.movementNumber ?? '')
  const holder = await movementHolder(orgId, { ...m, id: String(m._id) })
  if (holder) {
    // A Files import and a production order have no contact to change: what they booked fixes the partner.
    const message = holder.kind === 'file'
      ? `${movementNumber}'s partner is fixed by its import from Files (${holder.name}): it does not change`
      : holder.kind === 'production_order'
        ? `${movementNumber}'s partner is fixed by its production order: it does not change`
        : holder.ended === 'void_unfinished'
          ? `${holder.name} is voided, but its deliveries are not reversed yet: reverse them, and then ${movementNumber} takes another contact`
          : `${movementNumber} follows ${holder.name}: change the contact there, on its document`
    throw new MovementPartyError(409, 'movement_party_follows_document', message, { movementNumber, document: holder.name, holder: holder.kind })
  }
  // `null` clears the partner, as a booked edit's does: a hand-made movement may name nobody.
  const contact = contactId === null ? null : mongoose.isValidObjectId(contactId) ? await Contact.findOne({ _id: contactId, orgId }, { _id: 1 }).lean().exec() : null
  if (contactId !== null && !contact) throw new MovementPartyError(404, 'contact_not_found', 'Contact not found')
  const inactive = contactId === null ? null : await inactiveContactRefusal(orgId, [contactId], [m.contactId])
  if (inactive) {
    const { code: _code, message, ...rest } = inactive
    throw new MovementPartyError(422, 'contact_inactive', message, rest)
  }
  if (opts.revision !== undefined && (m.revision ?? 0) !== Number(opts.revision)) {
    throw new MovementPartyError(409, 'movement_changed', `${movementNumber} was changed since it was opened: open it again`, { movementNumber })
  }
  const party = contact ? String(contact._id) : ''
  const before = idText(m.contactId)
  // The party written, or taken off (never written as null).
  const partyWrite = contact ? { $set: { contactId: contact._id } } : { $unset: { contactId: 1 } }
  if (before !== party) {
    const res = await StockMovement.updateOne(
      { _id: m._id, orgId, status: m.status, contactId: m.contactId ?? null, revision: m.revision ?? { $exists: false } },
      contact
        ? { $set: { contactId: contact._id, revision: (m.revision ?? 0) + 1, editedAt: new Date(), editedBy: userId } }
        : { $set: { revision: (m.revision ?? 0) + 1, editedAt: new Date(), editedBy: userId }, $unset: { contactId: 1 } },
    ).exec()
    if (res.modifiedCount !== 1) {
      throw new MovementPartyError(409, 'movement_changed', `${movementNumber} was changed a moment ago: open it again`, { movementNumber })
    }
    createAuditEntry({
      orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement', entityId: String(m._id),
      entityName: movementNumber, changes: [{ field: 'contactId', oldValue: before || null, newValue: party || null }],
    })
    // Its reversal named what it named: it follows, unless something else moved it meanwhile.
    if (m.reversedBy) {
      const reversal: any = await StockMovement.findOne({ _id: m.reversedBy, orgId, reversalOf: m._id }, { movementNumber: 1, contactId: 1 }).lean().exec()
      if (reversal && idText(reversal.contactId) === before) {
        const moved = await StockMovement.updateOne(
          { _id: reversal._id, orgId, contactId: reversal.contactId ?? null },
          partyWrite,
        ).exec()
        if (moved.modifiedCount === 1) {
          createAuditEntry({
            orgId, userId, action: 'update', module: 'warehouse', entityType: 'stock_movement', entityId: String(reversal._id),
            entityName: reversal.movementNumber, correlationId: String(m._id),
            changes: [{ field: 'contactId', oldValue: before || null, newValue: party || null }],
          })
        }
      }
    }
  }
  return r.stockMovements.findOne({ id: movementId, orgId })
}
