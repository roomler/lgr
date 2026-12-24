/**
 * #1617: LGR's own receipt of a sale may have come out after a person settled it as not printed, or as printed by hand
 * (`register.settled.mayHavePrinted`, `record-printed.ts`). Only the device's counter says so, which may be another receipt's, so
 * the sale's page asks a person to look. Here they answer: there is none, or its number, off the slip.
 *
 * It is one more answer at the settle door (`POST /cash-register/documents/:id/settle`, `ownReceipt`), by its right, and it goes on
 * the trail with their name (`own_receipt_checked`). ⚠ No money moves, and nothing prints. Its number:
 *  - **Of a sale settled "not printed", and nothing of it reversed**: that receipt is the sale's. It stands printed, with its number and the
 *    moment on its slip, so its storno prints and cites them. ⚠ Asked for as `by-hand.ts` asks, storno and refund claims included. Typed
 *    wrong, it is corrected like every number a person typed (`settle.service.ts`). What was counted or issued before stays as it was:
 *    the kept report of a closed session counts the sale as not printed, and an invoice made meanwhile carries no number.
 *  - **Beside a receipt by hand, or of a sale reversed meanwhile with nothing printed**: it stands beside what was said
 *    (`alsoPrinted`), for a person to reverse on the device (#1608). Typed wrong, it is corrected here, by naming the one it replaces.
 *    Corrected to the number of the receipt by hand, it is that slip, and there is none of LGR's.
 *
 * And of any document, a receipt that came out beside what it stands with (`register.fiscal.alsoPrinted`, `cameOut`): there is no
 * second one, or it was reversed on the device (`settleCameOut`). That changes nothing of the document but what is said of it.
 */
import type { ClientSession } from 'mongoose'
import { AuditLog, Invoice } from 'db/models'
import { insertAuditEntries } from '../audit-log.service.js'
import { LEASE_MS } from '../hot-path-key.js'
import { inTransaction } from '../transaction.js'
import { failedAndFree, momentOffSlip, whyNotByHand } from './by-hand.js'
import { printedByHand } from './in-doubt.js'
import type { RegisterPrinter } from './printer.js'
import { sameReceipt } from './record-printed.js'
import { RegisterRefusal, finishSale, type RegisterContext } from './register.service.js'
import { RECEIPT_DEVICE_AWAY, SALE_BEING_FINISHED, askDevice, lastForNumber, typedReceiptNumber, type CameOutAnswer, type SettleAnswer } from './settle.service.js'

const ACTION = 'own_receipt_checked'
type DeviceOf = (doc: any) => Promise<RegisterPrinter | null>

/** A person answered it before, for this sale; `number`: and typed this one. */
const saidByPerson = (doc: any, number?: string) => AuditLog.exists({
  orgId: doc.orgId, entityId: doc._id, action: ACTION, ...(number ? { changes: { $elemMatch: { field: 'receiptNumber', newValue: number } } } : {}),
}).exec()

/** Whether the number beside the sale's is a person's to correct: they typed it, or LGR never had one. What the device told LGR stands. */
export async function alsoPrintedCorrectable(doc: any): Promise<boolean> {
  const its = doc.register?.settled?.alsoPrinted
  return !!its && (!its.receiptNumber || !!await saidByPerson(doc, its.receiptNumber))
}

/** LGR's own receipt as a person said it: beside the sale's, or as the sale's own. */
const itsNumber = (settled: any): string | undefined => (settled.alsoPrinted ?? settled).receiptNumber

/** The other answer was given before. */
const answered = (out: boolean, number: string | undefined) => new RegisterRefusal(409, {
  code: 'own_receipt_answered',
  message: out
    ? `It is on record already that LGR's own receipt of this sale came out${number ? `, with number ${number}` : ''}. Nothing was changed.`
    : 'A person who looked said already that LGR\'s own receipt of this sale did not come out. Nothing was changed.',
})

/** The number typed is the one the receipt printed by hand has: that is one slip, and no second receipt. */
const SAME_AS_BY_HAND = {
  code: 'own_receipt_is_by_hand',
  message: 'This is the number of the receipt printed by hand, so it is no second receipt. Nothing was changed. If there is no other receipt of this sale on the device, say that there is none.',
}

/** The number on record beside the sale's, corrected to the one of the receipt by hand: that is one slip, so there is none of LGR's. */
const oneSlip = (doc: any, answer: SettleAnswer): boolean => answer.corrects !== undefined && isByHand(doc, answer)
const isByHand = (doc: any, answer: SettleAnswer) => sameReceipt(doc.register?.settled?.receiptNumber, String(answer.receiptNumber ?? '').trim())

/** What a second press hears: the first answer when it said the same, the refusal when it said the other; null when nobody asked. */
async function saidBefore(doc: any, answer: SettleAnswer): Promise<any | null> {
  const settled = doc?.register?.settled
  if (!settled || (!settled.alsoPrinted && !await saidByPerson(doc))) return null
  const out = !!settled.alsoPrinted || (settled.printed && !printedByHand(doc))
  const same = out ? answer.printed && sameReceipt(itsNumber(settled), String(answer.receiptNumber ?? '').trim()) : !answer.printed
  if (!same) throw answered(out, out ? itsNumber(settled) : undefined)
  return doc
}

/** What is asked of this sale, as it was read: whether it came out at all, or another number for the one that stands beside it. */
async function questionOf(doc: any, answer: SettleAnswer): Promise<{ at: Date; number?: string; where: Record<string, unknown> } | null> {
  const { mayHavePrinted: maybe, alsoPrinted: its } = doc.register?.settled ?? {}
  if (!its) return maybe ? { at: maybe.at, number: maybe.receiptNumber, where: { 'register.settled.mayHavePrinted.at': maybe.at } } : null
  if (!answer.printed || answer.corrects !== (its.receiptNumber ?? '') || !await alsoPrintedCorrectable(doc)) return null
  return { at: its.at, number: its.receiptNumber, where: { 'register.settled.alsoPrinted.at': its.at, 'register.settled.alsoPrinted.receiptNumber': its.receiptNumber ?? null } }
}

/**
 * What a person who looked says of LGR's own receipt. Answers the sale, or null when nothing asks it. ⚠ Of two people one answers:
 * the write names the question as it was read, and its entry on the trail is written with it, or neither is. A sale that changed
 * meanwhile (a storno, one by hand) is read once more, and the same words are taken for what it is now.
 */
export async function settleOwnReceipt(c: RegisterContext, doc: any, answer: SettleAnswer, deviceOf?: DeviceOf, again = true): Promise<any | null> {
  const question = await questionOf(doc, answer)
  const out = answer.printed && !oneSlip(doc, answer)
  if (!question) return saidBefore(doc, { ...answer, printed: out })
  const why = whyNotByHand(doc)
  if (out && (why === 'at_work' || why === 'in_doubt')) throw new RegisterRefusal(409, { ...SALE_BEING_FINISHED })
  const typed = out ? await offTheSlip(doc, answer, why === null, deviceOf) : undefined
  if (!out) await nothingOpen(doc, deviceOf)
  const now = new Date()
  const written = await inTransaction(async (session: ClientSession) => {
    const sale: any = await Invoice.findOneAndUpdate(
      { _id: doc._id, orgId: doc.orgId, ...question.where, ...(typed?.at ? failedAndFree(doc, now) : {}) },
      typed?.at ? itsReceipt(c, doc, typed as OwnSlip, now) : {
        $unset: { 'register.settled.mayHavePrinted': 1, ...(oneSlip(doc, answer) ? { 'register.settled.alsoPrinted': 1 } : {}) },
        ...(typed ? { $set: { 'register.settled.alsoPrinted': { at: question.at, receiptNumber: typed.number } } } : {}),
      },
      { new: true, session },
    ).lean().exec()
    if (!sale) return null
    await insertAuditEntries([{
      orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode,
      action: ACTION, module: c.audit.module, entityType: c.audit.entityType,
      entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register.unp,
      changes: [
        ...(answer.corrects === undefined || !out ? [{ field: 'printed', oldValue: answer.corrects === undefined ? 'unknown' : 'yes', newValue: out ? 'yes' : 'no' }] : []),
        ...(typed?.at && doc.register.receiptError ? [{ field: 'receiptError', oldValue: doc.register.receiptError, newValue: null }] : []),
        ...(typed?.at ? [{ field: 'printedAt', oldValue: null, newValue: typed.at.toISOString() }] : []),
        ...(typed || question.number ? [{ field: 'receiptNumber', oldValue: question.number ?? null, newValue: typed?.number ?? null }] : []),
        ...(typed?.confirmedOver ? [{ field: 'confirmedOver', oldValue: null, newValue: typed.confirmedOver }] : []),
      ],
    }], session)
    return sale
  })
  // One whose settle stopped before the sale was finished: whoever says this finishes it, as one by hand does.
  if (written) return typed?.at && !written.completedAt ? finishSale(c, String(written._id)) : written
  if (!again) throw new RegisterRefusal(409, { ...SALE_BEING_FINISHED })
  return settleOwnReceipt(c, await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec(), answer, deviceOf, false)
}

interface OwnSlip { number: string; at: Date; confirmedOver?: string }

/** The number off its slip, checked as every sale's is, and its date and time where it becomes the sale's own (`itsOwn`). */
async function offTheSlip(doc: any, answer: SettleAnswer, itsOwn: boolean, deviceOf?: DeviceOf): Promise<Omit<OwnSlip, 'at'> & { at?: Date }> {
  if (isByHand(doc, answer)) throw new RegisterRefusal(422, { ...SAME_AS_BY_HAND })
  const typed = await typedReceiptNumber(doc, answer.receiptNumber, await lastForNumber(doc, deviceOf), answer.confirmNumber)
  return itsOwn ? { ...typed, at: momentOffSlip(doc, answer.printedAt) } : typed
}

/** LGR's own receipt is the sale's: printed, under the number and the moment on its slip. */
function itsReceipt(c: RegisterContext, doc: any, slip: OwnSlip, now: Date): Record<string, any> {
  return {
    $set: {
      'register.settled': {
        printed: true, by: new Invoice.base.Types.ObjectId(c.user.id), at: now, receiptNumber: slip.number,
        ...(slip.confirmedOver ? { confirmedOver: slip.confirmedOver } : {}),
      },
      'register.fiscal.state': 'printed', 'register.fiscal.receiptNo': slip.number, 'register.fiscalReceiptNumber': slip.number,
      'register.fiscal.printedAt': slip.at, 'register.printedAt': slip.at,
      ...(doc.completedAt ? {} : { leaseUntil: new Date(now.getTime() + LEASE_MS) }),
    },
    $unset: { 'register.receiptError': 1, 'register.fiscal.error': 1 },
  }
}

/** "There is none" is not taken while the device holds a receipt open. ⚠ One that is not here leaves it to who looked: this moves nothing. */
async function nothingOpen(doc: any, deviceOf?: DeviceOf): Promise<void> {
  try {
    const device = await deviceOf?.(doc)
    if (device) await askDevice(device, false)
  } catch (e: unknown) {
    if (!(e instanceof RegisterRefusal && e.body.code === RECEIPT_DEVICE_AWAY.code)) throw e
  }
}

/** The receipt that came out beside what this document stands with (`record-printed.ts#besideIt`), while it is another slip than the one on record. */
export function cameOutOf(doc: any): { at: Date; receiptNumber?: string; said?: { answer: CameOutAnswer } } | undefined {
  const its = doc.register?.fiscal?.alsoPrinted
  return its && !sameReceipt(its.receiptNumber, doc.register.fiscalReceiptNumber) ? its : undefined
}

/** The other answer was given before, or one more receipt came out since. */
const CAME_OUT_ANSWERED = {
  code: 'came_out_answered',
  message: 'Somebody has already answered this, or it has changed since. Nothing was changed. Load the page again.',
}

/**
 * What a person who looked says of it, for a sale, a storno, a payment and a refund alike: there is no second receipt, or it was
 * reversed on the device. ⚠ It moves no money, changes no number and is not taken back: the page says it, and asks nothing more.
 * Of two people one answers, and the answer names the receipt as it was read: of one that came out since, nobody has said anything.
 */
export async function settleCameOut(c: RegisterContext, doc: any, answer: CameOutAnswer, deviceOf?: DeviceOf): Promise<any | null> {
  const its = cameOutOf(doc)
  if (!its) return null
  const heard = (now: any) => {
    const said = cameOutOf(now)
    if (said?.said?.answer !== answer || +said.at !== +its.at) throw new RegisterRefusal(409, { ...CAME_OUT_ANSWERED })
    return now
  }
  if (its.said) return heard(doc)
  await nothingOpen(doc, deviceOf)
  const written = await inTransaction(async (session: ClientSession) => {
    const said: any = await Invoice.findOneAndUpdate(
      { _id: doc._id, orgId: doc.orgId, 'register.fiscal.alsoPrinted.at': its.at, 'register.fiscal.alsoPrinted.said': { $exists: false } },
      { $set: { 'register.fiscal.alsoPrinted.said': { answer, by: new Invoice.base.Types.ObjectId(c.user.id), at: new Date() } } },
      { new: true, session },
    ).lean().exec()
    if (!said) return null
    await insertAuditEntries([{
      orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode,
      action: 'came_out_checked', module: c.audit.module, entityType: c.audit.entityType,
      entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register.unp,
      changes: [{ field: 'secondReceipt', oldValue: its.receiptNumber ?? null, newValue: answer }],
    }], session)
    return said
  })
  return written ?? heard(await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec())
}
