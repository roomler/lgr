/**
 * #1617: LGR's own receipt of a sale may have come out after a person settled it as not printed, or as printed by hand
 * (`register.settled.mayHavePrinted`, `record-printed.ts`). Only the device's counter says so, which may be another receipt's, so
 * the sale's page asks a person to look. Here they answer: there is none, or its number, off the slip.
 *
 * It is one more answer at the settle door (`POST /cash-register/documents/:id/settle`, `ownReceipt`), by its right, and it goes on
 * the trail with their name (`own_receipt_checked`). ⚠ LGR settles nothing by it (#1608): no money moves, what they said of the sale
 * before stands, and a receipt that did come out stands beside it (`alsoPrinted`), for a person to reverse on the device.
 */
import type { ClientSession } from 'mongoose'
import { AuditLog, Invoice } from 'db/models'
import { insertAuditEntries } from '../audit-log.service.js'
import { inTransaction } from '../transaction.js'
import type { RegisterPrinter } from './printer.js'
import { sameReceipt } from './record-printed.js'
import { RegisterRefusal, type RegisterContext } from './register.service.js'
import { RECEIPT_DEVICE_AWAY, askDevice, lastForNumber, typedReceiptNumber, type SettleAnswer } from './settle.service.js'

const ACTION = 'own_receipt_checked'

/** The other answer was given before. */
const answered = (doc: any) => {
  const number: string | undefined = doc.register.settled.alsoPrinted?.receiptNumber
  return new RegisterRefusal(409, {
    code: 'own_receipt_answered',
    message: doc.register.settled.alsoPrinted
      ? `It is on record already that LGR's own receipt of this sale came out${number ? `, with number ${number}` : ''}. Nothing was changed.`
      : 'A person who looked said already that LGR\'s own receipt of this sale did not come out. Nothing was changed.',
  })
}

/** The number typed is the one the receipt printed by hand has: that is one slip, and no second receipt. */
const SAME_AS_BY_HAND = {
  code: 'own_receipt_is_by_hand',
  message: 'This is the number of the receipt printed by hand, so it is no second receipt. Nothing was changed. If there is no other receipt of this sale on the device, say that there is none.',
}

/** What a second press hears: the first answer when it said the same, the refusal when it said the other; null when nobody asked. */
async function saidBefore(c: RegisterContext, doc: any, answer: SettleAnswer): Promise<any | null> {
  const its = doc?.register?.settled?.alsoPrinted
  if (its) {
    if (answer.printed && sameReceipt(its.receiptNumber, String(answer.receiptNumber ?? '').trim())) return doc
    throw answered(doc)
  }
  if (!doc?.register?.settled || !await AuditLog.exists({ orgId: doc.orgId, entityId: doc._id, action: ACTION }).exec()) return null
  if (answer.printed) throw answered(doc)
  return doc
}

/**
 * What a person who looked says of LGR's own receipt. Answers the sale, or null when nothing asks it. ⚠ Of two people one answers:
 * the write names the question as it was read, and its entry on the trail is written with it, or neither is.
 */
export async function settleOwnReceipt(c: RegisterContext, doc: any, answer: SettleAnswer, deviceOf?: (doc: any) => Promise<RegisterPrinter | null>): Promise<any | null> {
  const settled = doc.register?.settled
  const maybe = settled?.mayHavePrinted
  if (doc.type !== 'cash_sale' || !maybe || settled.alsoPrinted) return saidBefore(c, doc, answer)
  let typed: { number: string; confirmedOver?: string } | undefined
  if (answer.printed) {
    if (sameReceipt(settled.receiptNumber, String(answer.receiptNumber ?? '').trim())) throw new RegisterRefusal(422, { ...SAME_AS_BY_HAND })
    typed = await typedReceiptNumber(doc, answer.receiptNumber, await lastForNumber(doc, deviceOf), answer.confirmNumber)
  } else {
    await nothingOpen(doc, deviceOf)
  }
  const written = await inTransaction(async (session: ClientSession) => {
    const sale: any = await Invoice.findOneAndUpdate(
      { _id: doc._id, orgId: doc.orgId, 'register.settled.at': settled.at, 'register.settled.mayHavePrinted.at': maybe.at, 'register.settled.alsoPrinted': null },
      {
        $unset: { 'register.settled.mayHavePrinted': 1 },
        ...(typed ? { $set: { 'register.settled.alsoPrinted': { at: maybe.at, receiptNumber: typed.number } } } : {}),
      },
      { new: true, session },
    ).lean().exec()
    if (!sale) return null
    await insertAuditEntries([{
      orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode,
      action: ACTION, module: c.audit.module, entityType: c.audit.entityType,
      entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register.unp,
      changes: [
        { field: 'printed', oldValue: 'unknown', newValue: typed ? 'yes' : 'no' },
        ...(typed || maybe.receiptNumber ? [{ field: 'receiptNumber', oldValue: maybe.receiptNumber ?? null, newValue: typed?.number ?? null }] : []),
        ...(typed?.confirmedOver ? [{ field: 'confirmedOver', oldValue: null, newValue: typed.confirmedOver }] : []),
      ],
    }], session)
    return sale
  })
  return written ?? saidBefore(c, await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec(), answer)
}

/** "There is none" is not taken while the device holds a receipt open. ⚠ One that is not here leaves it to who looked: this moves nothing. */
async function nothingOpen(doc: any, deviceOf?: (doc: any) => Promise<RegisterPrinter | null>): Promise<void> {
  try {
    const device = await deviceOf?.(doc)
    if (device) await askDevice(device, false)
  } catch (e: unknown) {
    if (!(e instanceof RegisterRefusal && e.body.code === RECEIPT_DEVICE_AWAY.code)) throw e
  }
}
