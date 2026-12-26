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
 *    The number of the receipt by hand, typed first or as the correction, means one slip: there is none of LGR's.
 *
 * What became of a receipt that stands beside (`settleCameOut`): there is none, or it was reversed on the device. Of LGR's own here
 * (`ownReceipt` with `cameOut`), and of any document's that came out beside what it stands with (`register.fiscal.alsoPrinted`,
 * `cameOut` alone). That changes nothing of the document but what is said of it, and nothing of it is corrected after. ⚠ "Reversed"
 * says it of the one beside: where the one by hand was, its number is corrected to LGR's first. A receipt reversed on the device is never the document's own (`said-reversed.ts`).
 *
 * A number typed wrong for LGR's own, and said to be reversed, is refused for its sale from then on, and it may be the one on the sale's
 * own slip: it is taken back (`takeBackNumber`, #1632).
 */
import type { ClientSession } from 'mongoose'
import { AuditLog, Invoice } from 'db/models'
import { insertAuditEntries } from '../audit-log.service.js'
import { LEASE_MS, takeLease } from '../hot-path-key.js'
import { inTransaction } from '../transaction.js'
import { failedAndFree, momentOffSlip, whyNotByHand } from './by-hand.js'
import { printedByHand } from './in-doubt.js'
import type { RegisterPrinter } from './printer.js'
import { sameReceipt } from './record-printed.js'
import { RegisterRefusal, finishSale, type RegisterContext } from './register.service.js'
import { asNumber, isProved, isReversed, movesReversed, notProved, notReversed } from './said-reversed.js'
import { RECEIPT_DEVICE_AWAY, RECEIPT_NUMBER_CITED, SALE_BEING_FINISHED, askDevice, lastForNumber, receiptNumberCited, typedReceiptNumber, type CameOutAnswer, type SettleAnswer } from './settle.service.js'

const ACTION = 'own_receipt_checked'
type DeviceOf = (doc: any) => Promise<RegisterPrinter | null>

/** A person answered it before, for this sale; `number`: and typed this one. */
const saidByPerson = (doc: any, number?: string) => AuditLog.exists({
  orgId: doc.orgId, entityId: doc._id, action: ACTION, ...(number ? { changes: { $elemMatch: { field: 'receiptNumber', newValue: number } } } : {}),
}).exec()

/** Whether the number beside the sale's is a person's to correct: they typed it, or LGR never had one. What the device told LGR stands, and what somebody answered for. */
export async function alsoPrintedCorrectable(doc: any): Promise<boolean> {
  const its = doc.register?.settled?.alsoPrinted
  return !!its && !its.said && (!its.receiptNumber || (!isProved(doc, its.receiptNumber) && !!await saidByPerson(doc, its.receiptNumber)))
}

/** That it may have come out, while that is a question: not once one stands beside, until a person answered for that one and one more may have. */
export function mayHaveOf(doc: any): { at: Date; receiptNumber?: string } | undefined {
  const { mayHavePrinted: maybe, alsoPrinted: its } = doc?.register?.settled ?? {}
  return maybe && (!its || (its.said && +new Date(maybe.at) > +new Date(its.at))) ? maybe : undefined
}

/** The other answer was given before. */
const answered = (out: boolean, number: string | undefined) => new RegisterRefusal(409, {
  code: 'own_receipt_answered',
  message: out
    ? `It is on record already that LGR's own receipt of this sale came out${number ? `, with number ${number}` : ''}. Nothing was changed.`
    : 'A person who looked said already that LGR\'s own receipt of this sale did not come out. Nothing was changed.',
})

const typedOf = (answer: SettleAnswer) => String(answer.receiptNumber ?? '').trim()
/** The number typed is the one the receipt printed by hand has: that is one slip, so there is none of LGR's. */
const oneSlip = (doc: any, answer: SettleAnswer): boolean => answer.printed && printedByHand(doc) && sameReceipt(doc.register.settled.receiptNumber, typedOf(answer))

/**
 * What a second press hears: the first answer when it said the same, the refusal when it said the other; null when nobody asked.
 * One whose first press stopped before the sale was finished finishes it, once nobody is at it.
 */
async function saidBefore(c: RegisterContext, doc: any, answer: SettleAnswer): Promise<any | null> {
  const settled = doc?.register?.settled
  if (!settled || (!settled.alsoPrinted && !await saidByPerson(doc))) return null
  const { alsoPrinted: its } = settled
  const isTheSales = settled.printed && !printedByHand(doc)
  const out = isTheSales || (!!its && its.said?.answer !== 'none')
  const number: string | undefined = isTheSales ? settled.receiptNumber : its?.receiptNumber
  if (!(out ? answer.printed && sameReceipt(number, typedOf(answer)) : !answer.printed)) throw answered(out, out ? number : undefined)
  return isTheSales && !doc.completedAt && await takeLease(Invoice, c.orgId, doc._id) ? finishSale(c, String(doc._id)) : doc
}

/**
 * What is asked of this sale, as it was read: whether it came out at all, or another number for the one that stands beside it.
 * ⚠ Either names what stands beside, and what was said of it: neither a number the device gave LGR meanwhile nor an answer is written over.
 */
async function questionOf(doc: any, answer: SettleAnswer): Promise<{ at: Date; number?: string; where: Record<string, unknown> } | null> {
  const its = doc?.register?.settled?.alsoPrinted
  const maybe = answer.corrects === undefined ? mayHaveOf(doc) : undefined
  if (maybe) return { at: maybe.at, number: maybe.receiptNumber, where: { 'register.settled.mayHavePrinted.at': maybe.at, 'register.settled.alsoPrinted.at': its?.at ?? null, 'register.settled.alsoPrinted.said.at': its?.said?.at ?? null } }
  if (!its || !answer.printed || answer.corrects !== (its.receiptNumber ?? '') || !await alsoPrintedCorrectable(doc)) return null
  return { at: its.at, number: its.receiptNumber, where: { 'register.settled.alsoPrinted.at': its.at, 'register.settled.alsoPrinted.receiptNumber': its.receiptNumber ?? null, 'register.settled.alsoPrinted.said.at': null } }
}

/**
 * What a person who looked says of LGR's own receipt. Answers the sale, or null when nothing asks it. ⚠ Of two people one answers:
 * the write names the question as it was read, and its entry on the trail is written with it, or neither is. A sale that changed
 * meanwhile (a storno, one by hand) is read once more, and the same words are taken for what it is now.
 */
export async function settleOwnReceipt(c: RegisterContext, doc: any, answer: SettleAnswer, deviceOf?: DeviceOf, again = true): Promise<any | null> {
  const question = await questionOf(doc, answer)
  const slip = oneSlip(doc, answer)
  const out = answer.printed && !slip
  if (!question) return saidBefore(c, doc, { ...answer, printed: out })
  const why = whyNotByHand(doc)
  if (out && (why === 'at_work' || why === 'in_doubt')) throw new RegisterRefusal(409, { ...SALE_BEING_FINISHED })
  const typed = out ? await offTheSlip(doc, answer, why === null, deviceOf) : undefined
  if (!out) await nothingOpen(doc, deviceOf)
  const now = new Date()
  const written = await inTransaction(async (session: ClientSession) => {
    const sale: any = await Invoice.findOneAndUpdate(
      { _id: doc._id, orgId: doc.orgId, ...question.where, ...(typed?.at ? failedAndFree(doc, now) : {}), ...(typed ? notReversed(typed.number) : {}) },
      typed?.at ? itsReceipt(c, doc, typed as OwnSlip, now) : {
        $unset: { 'register.settled.mayHavePrinted': 1, ...(slip && answer.corrects !== undefined ? { 'register.settled.alsoPrinted': 1 } : {}) },
        ...(typed ? { $set: { 'register.settled.alsoPrinted': { at: question.at, receiptNumber: typed.number } }, ...movesReversed(doc.register.settled.alsoPrinted) } : {}),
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
        ...(slip ? [{ field: 'sameAsByHand', oldValue: null, newValue: typedOf(answer) }] : []),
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
        // One a person answered for stays said, and its number is never this sale's.
        ...(doc.register.settled?.alsoPrinted?.said ? { alsoPrinted: doc.register.settled.alsoPrinted } : {}),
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

/**
 * The receipt that came out beside what this document stands with (`record-printed.ts#besideIt`), while it is another slip than the
 * one on record. `own`: LGR's own beside what a person said of a sale (`printedTwice`, or as they answered above).
 */
export function cameOutOf(doc: any, own = false): { at: Date; receiptNumber?: string; said?: { answer: CameOutAnswer } } | undefined {
  const its = doc?.register?.[own ? 'settled' : 'fiscal']?.alsoPrinted
  return its && !sameReceipt(its.receiptNumber, doc.register.fiscalReceiptNumber) ? its : undefined
}

/** The other answer was given before, or one more receipt came out since. */
const CAME_OUT_ANSWERED = {
  code: 'came_out_answered',
  message: 'Somebody has already answered this, or it has changed since. Nothing was changed. Load the page again.',
}

/**
 * What a person who looked says of it, for a sale, a storno, a payment and a refund alike: there is no second receipt, or it was
 * reversed on the device. ⚠ It moves no money and changes no number: the page says it, and asks nothing more. It is not taken back, but
 * for "reversed" of a number a person typed (`takeBackNumber`), which the page says before they confirm (`mayTakeBack`).
 * Of two people one answers, and the answer names the receipt as it was read, and the number on record: of one that came out since,
 * or of one that is the document's own since, nobody has said anything.
 */
export async function settleCameOut(c: RegisterContext, doc: any, answer: CameOutAnswer, deviceOf?: DeviceOf, own = false): Promise<any | null> {
  const its = cameOutOf(doc, own)
  if (!its) return null
  const at = `register.${own ? 'settled' : 'fiscal'}.alsoPrinted`
  const heard = (now: any) => {
    if (cameOutOf(now, own)?.said?.answer !== answer) throw new RegisterRefusal(409, { ...CAME_OUT_ANSWERED })
    return now
  }
  if (its.said) return heard(doc)
  await nothingOpen(doc, deviceOf)
  const written = await inTransaction(async (session: ClientSession) => {
    const said: any = await Invoice.findOneAndUpdate(
      { _id: doc._id, orgId: doc.orgId, [`${at}.at`]: its.at, [`${at}.said`]: { $exists: false }, 'register.fiscalReceiptNumber': doc.register.fiscalReceiptNumber ?? null },
      { $set: { [`${at}.said`]: { answer, by: new Invoice.base.Types.ObjectId(c.user.id), at: new Date() } } },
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

const TAKEN_BACK = 'own_number_taken_back'
/** What the device said of a number of this document's, whatever was on record: a run that printed it had its word. By the trail for one from before #1632. */
const saidByDevice = async (doc: any, number: string) => isProved(doc, number) || !!await AuditLog.exists({
  orgId: doc.orgId, entityId: doc._id, action: { $in: ['receipt_printed_twice', 'receipt_came_out'] }, changes: { $elemMatch: { field: 'receiptNumber', newValue: asNumber(number) } },
}).exec()

/** Of these numbers, the ones a person typed for LGR's own receipt. ⚠ Never one the device gave LGR or confirmed. None once something cites the sale's number, as with every typed number. */
async function typedOnly(doc: any, numbers: string[]): Promise<string[]> {
  if (!numbers.length || await receiptNumberCited(doc)) return []
  const typed = await Promise.all(numbers.map(async number => !!await saidByPerson(doc, number) && !await saidByDevice(doc, number)))
  return numbers.filter((_, i) => typed[i])
}

/** #1632: the numbers a person typed for LGR's own receipt of this sale, and that are said to be reversed: one of them typed wrong is taken back. */
export function typedAndReversed(doc: any): Promise<string[]> {
  const its = doc.register?.settled?.alsoPrinted
  return typedOnly(doc, [...(its?.said?.answer === 'reversed' && its.receiptNumber ? [its.receiptNumber] : []), ...(doc.register?.reversedReceipts ?? [])])
}

/** Whether "reversed", said now of the one that stands beside, could be undone so: its page says it before a person confirms. */
export async function mayTakeBack(doc: any): Promise<boolean> {
  const its = doc.register?.settled?.alsoPrinted
  return !!its?.receiptNumber && !its.said && !!(await typedOnly(doc, [its.receiptNumber])).length
}

/**
 * Takes back a number typed wrong for LGR's own receipt, which is refused for its sale since that receipt was said to be reversed: the
 * slip printed by hand may have it, and then no storno of the sale could print. ⚠ No money moves and no number of the sale's changes. The
 * receipt stands beside as before it was typed, with no number, and its page asks what became of it. The trail keeps what was said and
 * who took it back.
 */
export async function takeBackNumber(c: RegisterContext, doc: any, typed: string, again = true): Promise<any> {
  const number = (await typedAndReversed(doc)).find(its => sameReceipt(its, typed))
  if (!number) {
    if (isReversed(doc, typed)) throw new RegisterRefusal(409, await receiptNumberCited(doc) ? { ...RECEIPT_NUMBER_CITED } : { ...CAME_OUT_ANSWERED })
    // Pressed twice: the first took it.
    const before = /^\d+$/.test(typed) && await AuditLog.exists({ orgId: doc.orgId, entityId: doc._id, action: TAKEN_BACK, changes: { $elemMatch: { field: 'receiptNumber', oldValue: asNumber(typed) } } }).exec()
    if (before) return doc
    throw new RegisterRefusal(409, { ...CAME_OUT_ANSWERED })
  }
  const its = doc.register.settled?.alsoPrinted
  const stands = its?.said?.answer === 'reversed' && its.receiptNumber === number
  const written = await inTransaction(async (session: ClientSession) => {
    const sale: any = await Invoice.findOneAndUpdate(
      {
        // A storno that claimed the sale meanwhile cites its number, and one the device gave meanwhile is not a person's (`notProved`).
        _id: doc._id, orgId: doc.orgId, ...notProved(number), 'register.stornoState': { $nin: ['full', 'partial'] }, 'register.refundClaims.0': { $exists: false },
        ...(stands ? { 'register.settled.alsoPrinted.receiptNumber': number, 'register.settled.alsoPrinted.said.at': its.said.at } : { 'register.reversedReceipts': number }),
      },
      stands ? { $unset: { 'register.settled.alsoPrinted.said': 1, 'register.settled.alsoPrinted.receiptNumber': 1 } } : { $pull: { 'register.reversedReceipts': number } },
      { new: true, session },
    ).lean().exec()
    if (!sale) return null
    await insertAuditEntries([{
      orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode,
      action: TAKEN_BACK, module: c.audit.module, entityType: c.audit.entityType,
      entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register.unp,
      changes: [{ field: 'receiptNumber', oldValue: number, newValue: null }, { field: 'secondReceipt', oldValue: 'reversed', newValue: null }],
    }], session)
    return sale
  })
  if (written) return written
  if (!again) throw new RegisterRefusal(409, { ...CAME_OUT_ANSWERED })
  return takeBackNumber(c, await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec(), typed, false)
}
