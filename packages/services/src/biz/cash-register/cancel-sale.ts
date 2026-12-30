/**
 * FR-20.135 (#1281): "The customer left: cancel this sale", for a till sale whose answer never came. The till asks by the
 * sale's key, and is told one of two things: the sale was made, and here it is; or it was not, and then its key is refused
 * for good, so that a request still on its way cannot make it later.
 *
 * ⚠ The race is the point, and it is decided as the one between a sale and its session's close is (`runSaleSteps`): each side
 * writes first and looks after. The cancel writes the key on the session, then looks for the sale. A sale is inserted, then
 * looks for its key on the session, before it has a number or anything else (`unsent-sale.ts#giveWayToACancel`). So one of the two sees the
 * other. And a cancel that finds a sale not finished yet says nothing until that sale is finished or gone.
 */
import { Invoice, POSSession } from 'db/models'
import { recordAuditEntry } from '../audit-log.service.js'
import { WAIT_MS, clientKeyIs, takeLease, waitForCompletion } from '../hot-path-key.js'
import { notStarted } from './owed-z-sale.js'
import { RegisterRefusal, type RegisterUser } from './register.service.js'
import { SALE_CANCELLED, STILL_AT_WORK, giveWayToACancel } from './unsent-sale.js'

/** Whether this session refuses the key: `session` as it was read. */
export const keyIsRefused = (session: any, key: string): boolean => (session?.refusedSales ?? []).some((r: any) => r.key === key)

/**
 * The till's half. `made`: the sale, which stands as it is: finished, held for a person, or left by a request that died, whose
 * receipt is printed later or which is settled from the journal. `null`: there is none, and there never will be.
 * Neither can be said while its request is at work: 409, as its own retry would hear, and the till drops nothing.
 */
export async function cancelSale(orgId: string, session: { id: string; sessionNumber?: string }, key: string, user: RegisterUser, waitMs = WAIT_MS): Promise<{ made: any | null }> {
  const its = { _id: session.id, orgId }
  const find = (): Promise<any> => Invoice.findOne({ orgId, clientKey: clientKeyIs(key) }).lean().exec()
  for (let round = 0; round < 3; round++) {
    let doc = await find()
    if (!doc) {
      await POSSession.updateOne({ ...its, 'refusedSales.key': { $ne: key } }, { $push: { refusedSales: { key, at: new Date(), by: user.id } } }).exec()
      doc = await find()
    }
    if (!doc) {
      // Said once, however often the till asks: an answer to it can be lost too.
      const first = await POSSession.updateOne({ ...its, refusedSales: { $elemMatch: { key, done: { $exists: false } } } }, { $set: { 'refusedSales.$.done': new Date() } }).exec()
      if (first.modifiedCount) {
        await recordAuditEntry({
          orgId, userId: user.id, operatorCode: user.operatorCode, action: 'cancel', module: 'pos', entityType: 'pos_session',
          entityId: session.id, entityName: session.sessionNumber, changes: [{ field: 'refusedSales', oldValue: null, newValue: key }],
        })
      }
      return { made: null }
    }
    if (doc.type !== 'cash_sale' || String(doc.register?.sessionId ?? '') !== String(session.id)) {
      throw new RegisterRefusal(422, { code: 'idempotency_key_reused', message: 'This Idempotency-Key was already used for a different request' })
    }
    if (doc.completedAt || doc.register?.fiscal?.inDoubt) return { made: doc }
    const { doc: now, leaseLapsed } = await waitForCompletion(Invoice, orgId, doc._id, { waitMs })
    if (now?.completedAt) return { made: now }
    if (leaseLapsed) {
      // Its request died. Taken and given back, so that one that only stood still finds it is no longer its own.
      const leased = await takeLease(Invoice, orgId, doc._id)
      if (!leased) continue
      // #1721: written after its till was told that there is no such sale, by a request that died before it looked. It goes, as it was told.
      if (notStarted(leased)) {
        const gone = await giveWayToACancel(leased, true).then(() => false, (e: unknown) => {
          if (e instanceof RegisterRefusal && e.body.code === SALE_CANCELLED.code) return true
          throw e
        })
        if (gone) return { made: null }
      }
      await Invoice.updateOne({ _id: leased._id, orgId, leaseUntil: leased.leaseUntil }, { $set: { leaseUntil: new Date(Date.now() - 1) } }).exec()
      return { made: leased }
    }
    if (await Invoice.exists({ _id: doc._id, orgId }).exec()) break
  }
  throw new RegisterRefusal(409, { ...STILL_AT_WORK })
}
