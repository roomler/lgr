/**
 * FR-23 — the settle door: a person looked at the device, and says whether a document nothing could
 * prove printed. One door and one right (`cash-sales.settle`: a storno's roles) for everything held in doubt:
 * `POST /cash-register/documents/:id/settle`.
 *
 *   - **A payment's receipt.** Printed: its session counts it and its payment is recorded. Not printed:
 *     it is voided with its number and УНП, and its amount goes back to the invoice.
 *   - **A storno.** Printed: the rest of the storno runs, with no device: the refund, the stock. Not
 *     printed: it is voided with its number and УНП, and its sale is given back.
 *   - **A till sale** (`saleInDoubt`). Its money stands either way, so this only says what its storno
 *     does. Printed needs the number off the slip, because a storno cites it and every driver refuses one
 *     with no digits to cite. Not printed makes it `failed`, whose storno prints nothing, which is true.
 *     A number a person typed is corrected at this door too, until something cites it.
 *   - **A till sale whose receipt failed** (#1583, `byHand`): a person printed one on the device by hand (`by-hand.ts`).
 *   - **Any of them, of which one more receipt came out** (#1617, `cameOut`): a person says that there is none, or that it was
 *     reversed on the device (`own-receipt.ts#settleCameOut`). LGR's own beside one by hand too (with `ownReceipt`).
 *   - **One that stands `printed` and in doubt at once** (#1608), which an older version left: its paper is proved, and only its
 *     money is missing. One press books it (`bookPrinted`), nobody asks the device, and "not printed" is refused. ⚠ Where only
 *     the device's counter said that it printed (`moneyMissing`), it is in doubt like every other: a person looks, and says either.
 *
 * ⚠ What they said is durable from the claim on, and the claim leaves a lease: a document is found by
 * its lapsing until `completedAt`. A settle that stops before the money is booked is finished by the
 * next touch, or by its session's close, with no device. Unsetting the lease left a receipt nothing
 * could find, with its hold on the invoice and its session unable to close.
 *
 * ⚠ A person's word is taken only for what only a person can know: what the device can still change, or
 * can answer, it is asked first. Nothing is final while it holds a receipt open, and a person cannot see
 * that from its journal. The next document clears it: voided if it took no money, and finished in cash if
 * it did, which prints it. Settled "not printed" first, that is a fiscal receipt nobody booked, and the
 * next press prints a second. So for a fiscal document the door goes to the device the document printed
 * on, by its number (`settleDevice`, in the till):
 *  - **Active and here:** asked, in its turn. Open: `RECEIPT_OPEN_ON_DEVICE`. Busy: 409 `device_busy`. A read
 *    that failed is no answer: `RECEIPT_DEVICE_AWAY`. Only a driver with no way to ask (no `isReceiptOpen`:
 *    Tremol, Datecs) leaves it to the person.
 *  - **Active and not here:** `RECEIPT_DEVICE_AWAY`, both answers, nothing written. A half-printed slip with
 *    no money on the device reads as printed, and the next clear voids it, so "printed" waits too.
 *  - **No row, or deactivated:** the person's word stands. That is the way out for a device gone for good,
 *    so nothing is stuck.
 * A text document is none of this: the device holds no money on one.
 *
 * **A refund's storno** (R2). Printed: its session gives the money back and the refund is recorded on
 * its credit note. Not printed: it is voided with its number and УНП, and its hold and its claim on the
 * receipt it cites go back. It runs a receipt's steps.
 *
 * ⚠ A storno cites a number, so a receipt that printed can bring one too, off the slip: a credit note's
 * refund cites it. With none it stands as printed, and that refund goes by bank, until one is brought: a fiscal
 * receipt that stands printed with no number, settled so or with its 71h read failed, may be given one later at
 * this door. One it brought is held to all a sale's is, and corrected the same way, until a refund's storno
 * cites it. It turns a bank refund into a storno on the device, which is what the law wants. A sale that stands printed
 * with none (by hand, or its device gave none) takes one the same way: without it no storno of it can print (#1583).
 */
import type { ClientSession } from 'mongoose'
import { AuditLog, Invoice } from 'db/models'
import { recordAuditEntry } from '../audit-log.service.js'
import { LEASE_MS, takeLease } from '../hot-path-key.js'
import { assertByHand, momentOffSlip, withItsUnp, writeByHand, type OffTheSlip } from './by-hand.js'
import { moneyMissing, momentTyped, numberUnread, printedByHand, receiptNumberMissing, saleInDoubt, saleInDoubtFilter, saleProgress } from './in-doubt.js'
import { settleCameOut, settleOwnReceipt } from './own-receipt.js'
import { sameReceipt } from './record-printed.js'
import { STILL_AT_WORK, neverSent } from './unsent-sale.js'
import { runReceiptSteps } from './payment-receipt.service.js'
import { PAYMENT_RECEIPT, PAYMENT_STORNO } from './pos-union.js'
import type { RegisterPrinter } from './printer.js'
import { RegisterRefusal, finishSale, runStornoSteps, type RegisterContext } from './register.service.js'

const oid = (v: unknown) => new Invoice.base.Types.ObjectId(String(v))

/** What finishes each kind of document once a person has said, with no device. */
const FINISHES: Record<string, (c: RegisterContext, id: string) => Promise<any>> = {
  [PAYMENT_RECEIPT]: (c, id) => runReceiptSteps(c, id),
  [PAYMENT_STORNO]: (c, id) => runReceiptSteps(c, id),
  cash_storno: runStornoSteps,
  cash_sale: finishSale,
}

/** The types the door takes. */
export const SETTLEABLE_TYPES = Object.keys(FINISHES)

/** The device holds a receipt open: what it does next decides what is true. */
export const RECEIPT_OPEN_ON_DEVICE = {
  code: 'receipt_open_on_device',
  message: 'A receipt is still open on the fiscal device, so nothing is final yet. Print an X report on the device page, which clears it, then look at the device again: whatever printed then, printed.',
} as const

/** The device holds what decides this and is not there to say: connect it, or say it is gone for good. */
export const RECEIPT_DEVICE_AWAY = {
  code: 'receipt_device_away',
  message: 'The fiscal device this document printed on is not answering, and what it holds decides this. Nothing was changed. Connect it, then look at it again. A device gone for good is deactivated on its page, after which your word stands.',
} as const

/** Another document holds the device right now. It was not asked. */
export const SETTLE_DEVICE_BUSY = {
  code: 'device_busy',
  message: 'The fiscal device is busy with another document, so it could not be asked. Nothing was changed. Try again in a moment.',
} as const

/** Somebody is finishing this sale right now. A person can say once that is done. */
export const SALE_BEING_FINISHED = {
  code: 'sale_in_progress',
  message: 'This sale is still being rung up. Nothing was changed. Wait for it to finish, then try again.',
} as const

/**
 * How long the door waits for the device's turn, and for its answer. ⚠ Well under the 30 s a request is cut
 * at (`idleTimeout`): someone is looking at this page. A Z can hold the device for minutes, and they hear
 * busy and press again. A device switched off with its tab still open takes a driver 90 s to give up on, and
 * an answer past the cut reaches nobody, so the person would never read what to do about it.
 */
const ASK_WAIT_MS = 10_000
const ASK_ANSWER_MS = 20_000

/** Whose words these are, in the words the message has to use. */
const NAMES: Record<string, string> = { [PAYMENT_RECEIPT]: 'receipt', [PAYMENT_STORNO]: 'storno', cash_storno: 'storno', cash_sale: 'sale' }

const SALE_NEVER_SENT = {
  code: 'sale_never_sent',
  message: 'Nothing of this sale was sent to the fiscal printer, so its receipt did not print and it has no number. While its session is open, print the receipt from its page.',
}

/** #1617: of a receipt that came out beside the one on record: there is none, or it was reversed on the device. */
export type CameOutAnswer = 'none' | 'reversed'

/**
 * What a person says about a document in doubt. `receiptNumber`: off the slip, for a sale that printed, and for a
 * receipt when they have it. `confirmNumber`: the slip says this number, whatever it collides with (`typedReceiptNumber`).
 */
export interface SettleAnswer {
  printed: boolean
  receiptNumber?: string
  confirmNumber?: boolean
  /** #1583: LGR's print failed, and this person printed the receipt on the device by hand. */
  byHand?: boolean
  /** #1617: this answers whether LGR's own receipt came out, beside what was settled (`own-receipt.ts`). */
  ownReceipt?: boolean
  /** With `ownReceipt`: the number on record beside the sale's that `receiptNumber` replaces, typed wrong; empty where none is. */
  corrects?: string
  /** #1617: this answers for a receipt that came out beside what the document stands with, or with `ownReceipt` for LGR's own beside what a person said, and nothing else is read of the answer. */
  cameOut?: CameOutAnswer
  /** With the number of a receipt printed by hand, or of LGR's own that becomes the sale's: the date and time on its slip (`YYYY-MM-DDTHH:mm`, in Bulgarian time). */
  printedAt?: string
}

/** A number is checked against the device's last one, and the device is not here to say. The number may wait. */
const NUMBER_UNCHECKED = {
  code: 'receipt_number_unchecked',
  message: 'The fiscal device does not answer, so the receipt number cannot be checked. Nothing was changed. Connect the device, or bring the number later.',
} as const

/** #1608: a run of LGR's saw it print, so nobody has to say whether it did. */
const RECEIPT_IS_PRINTED = {
  code: 'receipt_is_printed',
  message: 'The receipt of this document printed, and LGR has that on record: only its money was not booked. Nothing was changed. Confirm that it printed, and it is booked.',
} as const

/** #1617: they said "not printed", and the run that printed it had the device's answer meanwhile. */
const PRINTED_AFTER_ALL = {
  code: 'receipt_printed_after_all',
  message: 'It did print: the fiscal device confirmed it to LGR while you were answering, and that stands. Nothing was voided or given back. Load the page again.',
} as const

/** "It did not print" and "a person printed it" are two answers. */
const BY_HAND_NOT_PRINTED = {
  code: 'receipt_answer_contradicts',
  message: 'A receipt printed by hand is printed: `byHand` goes with `printed: true`. Nothing was changed.',
} as const

/** #1617: a person said that this receipt was reversed on the device. A storno of the document would cite a receipt that stands no more. */
const RECEIPT_NUMBER_REVERSED = {
  code: 'receipt_number_reversed',
  message: 'It is on record that the receipt with this number was reversed on the fiscal device, so it is not the receipt of this document. Nothing was changed. Check the slip.',
} as const

/** As a number: a device pads it, a person does not, and which padding a real slip prints is not known. */
const asNumber = (number: string) => ({ $regex: `^0*${Number(number)}$` })
/** The two places where a receipt stands beside the document's own: LGR's beside what a person said, and one that came out beside its number. */
const BESIDE = ['register.settled.alsoPrinted', 'register.fiscal.alsoPrinted'] as const
/** What a write that makes `number` the document's own asks: no person said that it was reversed on the device. */
const notReversed = (number: string) => ({ $nor: BESIDE.map(at => ({ [`${at}.said.answer`]: 'reversed', [`${at}.receiptNumber`]: asNumber(number) })) })
/** The same of the document as it was read. */
function assertNotReversed(doc: any, number: string): void {
  const beside = [doc?.register?.settled?.alsoPrinted, doc?.register?.fiscal?.alsoPrinted]
  if (beside.some(its => its?.said?.answer === 'reversed' && sameReceipt(its.receiptNumber, number))) throw new RegisterRefusal(409, { ...RECEIPT_NUMBER_REVERSED })
}

/** A number as typed, and, when a person confirmed it, what it collided with: what the trail has to say. */
interface TypedNumber {
  number: string
  confirmedOver?: string
}

/**
 * How far either side of a document another one's number counts as taken: a device's numbers repeat only
 * when its fiscal memory is replaced, and it then counts from one again under the same device number. A
 * refusal against that older series would leave a real sale nothing could settle.
 */
const TAKEN_WITHIN_MS = 31 * 86_400_000

/**
 * The number a storno of this document will cite, as the person typed it off the slip. A misread is a
 * legal citation on a fiscal storno, and a device that refuses it refuses every storno of that sale.
 *  - Digits, or the driver refuses the storno.
 *  - Not above the device's last number, read in the turn the open flag was read in. Nothing a device has
 *    not reached is on a slip. A device that cannot say skips this, and so does one whose counter has gone
 *    back since this document read it: its fiscal memory was replaced, and it speaks for another series.
 *  - Not one the same device gave another document around then: another session's too, because two on one
 *    device is normal. As a number, because a device pads it and a person does not. One that stands only beside another document
 *    (`alsoPrinted`) is taken too, unless a person said that there is no such receipt.
 *
 * ⚠ No lower bound. `getLastReceiptNumber` and the stored number are both 71h, but nobody has held a real
 * slip against 71h, and if the slip's series is the fiscal one it runs below the device's document counter.
 * A lower bound there would refuse a real sale with no way out.
 *
 * ⚠ So the last two are questions, never a wall: both rest on the same unproved series. If the slip's series is
 * the fiscal one, its numbers are ones the document counter passed days ago, usually under another receipt,
 * and a real slip would read as taken with nothing to lift it but a false citation. The answer names what it
 * collided with, and the same request with `confirmNumber`, on the door's own rights, goes through and is on
 * the trail. Digits are never confirmable: the driver refuses the storno. Nor is a number a storno cites.
 *
 * It asks nothing of the document's type, so a receipt's number off its slip is read the same way (R2).
 */
export async function typedReceiptNumber(doc: any, typed: string | undefined, lastOnDevice: number | undefined, confirmed: boolean | undefined): Promise<TypedNumber> {
  const number = String(typed ?? '').trim()
  if (!/^\d{1,10}$/.test(number)) {
    throw new RegisterRefusal(422, {
      code: 'receipt_number_required',
      message: doc.type === 'cash_sale'
        ? 'A sale that printed needs its receipt number off the slip, in digits: its storno cites it.'
        : 'A receipt number is the digits off the slip. Leave it out if you do not have it: the receipt stands as printed, and a refund of it goes by bank.',
    })
  }
  assertNotReversed(doc, number)
  const counterBefore = doc.register?.fiscal?.counterBefore
  const sameSeries = !(typeof counterBefore === 'number' && lastOnDevice !== undefined && counterBefore > lastOnDevice)
  const collisions: string[] = []
  if (lastOnDevice !== undefined && sameSeries && Number(number) > lastOnDevice) {
    if (!confirmed) {
      throw new RegisterRefusal(422, {
        code: 'receipt_number_off_device',
        last: lastOnDevice,
        message: `Receipt number ${number} is above the last number this device has given (${lastOnDevice}). Check the slip. If it says this number, send it again with confirmNumber.`,
      })
    }
    collisions.push(`above the device's last number, ${lastOnDevice}`)
  }
  const deviceNumber = doc.register?.fiscalDeviceNumber
  const answer = (): TypedNumber => ({ number, ...(collisions.length ? { confirmedOver: collisions.join('; ') } : {}) })
  if (!deviceNumber) return answer()
  const around = new Date(doc.createdAt ?? Date.now()).getTime()
  const taken: any = await Invoice.findOne({
    orgId: doc.orgId, _id: { $ne: doc._id }, 'register.fiscalDeviceNumber': deviceNumber,
    $or: [{ 'register.fiscalReceiptNumber': asNumber(number) }, ...BESIDE.map(at => ({ [`${at}.receiptNumber`]: asNumber(number), [`${at}.said.answer`]: { $ne: 'none' } }))],
    createdAt: { $gte: new Date(around - TAKEN_WITHIN_MS), $lte: new Date(around + TAKEN_WITHIN_MS) },
  }, { invoiceNumber: 1 }).lean().exec()
  if (taken) {
    if (!confirmed) {
      throw new RegisterRefusal(422, {
        code: 'receipt_number_taken',
        document: taken.invoiceNumber,
        message: `Receipt number ${number} on this device is ${taken.invoiceNumber}'s. Check the slip. If it says this number, send it again with confirmNumber.`,
      })
    }
    collisions.push(`${taken.invoiceNumber}'s number on this device`)
  }
  return answer()
}

/** A storno cites this number, or an invoice for the sale carries it, so it is a legal citation now. */
const RECEIPT_NUMBER_CITED = {
  code: 'receipt_number_cited',
  message: 'A storno or an invoice cites this receipt number, so it stands.',
} as const

/**
 * Whether a storno stands on this document's number: its claim, of either kind. A refund's storno holds its
 * claim from before it prints until it is voided (`takeBudget`, `giveBackBudget`), on a sale as on a receipt.
 */
const stornoCites = (reg: any) => reg?.stornoState === 'full' || reg?.stornoState === 'partial' || !!reg?.refundClaims?.length

/** Whether anything cites this document's number, so that it stands. Its page offers a correction by the same answer (`numberCited`). */
export const receiptNumberCited = async (doc: any): Promise<boolean> => stornoCites(doc.register)
  || !!await Invoice.exists({ orgId: doc.orgId, 'cashSaleRef.cashSaleId': doc._id, 'cashSaleRef.receiptNumber': { $regex: /^\d+$/ }, status: { $nin: ['voided', 'cancelled'] } }).exec()

/**
 * A number typed off a slip, corrected by the door and the rights that took it, under the same checks. All
 * three places it is stored are rewritten and the trail says old to new. Once a storno cites it, it stands:
 * what a storno's claim writes is in the correction's filter (`stornoCites`), so of a correction and a claim
 * one gives way. A storno voided since cites nothing: it gave its claim back, and a refused number is why one
 * is corrected. An invoice for a sale carries the number too (`cashSaleRef.receiptNumber`), printed, so it
 * counts as citing. A receipt's invoice does not: it reads the receipt's number as it prints.
 *
 * A receipt with none yet is given one the same way. What a person said goes on the document as a settle's does,
 * and it printed when it tried to, the moment its storno cites. A sale too (#1583); an invoice issued for one with no
 * number carries none, so it cites nothing. ⚠ One printed by hand printed when its slip says, never when LGR tried,
 * and so did LGR's own that a person found (`momentTyped`): their moments are corrected here too.
 */
async function correctReceiptNumber(c: RegisterContext, doc: any, answer: SettleAnswer, lastOnDevice: number | undefined): Promise<any | null> {
  const old: string | undefined = doc.register.settled?.receiptNumber
  const byHand = printedByHand(doc)
  const offSlip = byHand || momentTyped(doc) // one by hand with no number yet has no moment either
  if (await receiptNumberCited(doc)) throw new RegisterRefusal(409, { ...RECEIPT_NUMBER_CITED })
  const { number, confirmedOver } = await typedReceiptNumber(doc, answer.receiptNumber, lastOnDevice, answer.confirmNumber)
  const was: Date | undefined = offSlip && old ? doc.register.printedAt : undefined
  // Its number corrected alone keeps the moment it has.
  const at = offSlip && !(was && answer.printedAt === undefined) ? momentOffSlip(doc, answer.printedAt) : was
  if (number === old && at?.getTime() === was?.getTime()) return doc
  const write = (session?: ClientSession) => Invoice.findOneAndUpdate(
    {
      _id: doc._id, orgId: doc.orgId, 'register.stornoState': { $nin: ['full', 'partial'] }, 'register.refundClaims.0': { $exists: false }, ...notReversed(number),
      ...(old ? { 'register.settled.receiptNumber': old } : { 'register.fiscalReceiptNumber': doc.register.fiscalReceiptNumber ?? null }),
      ...(was ? { 'register.printedAt': was } : {}),
    },
    {
      $set: {
        'register.settled.receiptNumber': number, 'register.fiscal.receiptNo': number, 'register.fiscalReceiptNumber': number,
        ...(doc.register.settled ? {} : { 'register.settled.printed': true, 'register.settled.by': oid(c.user.id), 'register.settled.at': new Date() }),
        ...(offSlip
          ? { ...(byHand ? { 'register.settled.byHand': true } : {}), 'register.printedAt': at, 'register.fiscal.printedAt': at }
          : !old && doc.register.fiscal?.attemptedAt ? { 'register.printedAt': doc.register.fiscal.attemptedAt } : {}),
        ...(confirmedOver ? { 'register.settled.confirmedOver': confirmedOver } : {}),
      },
      // What stood of a number that could not be read (`numberUnread`) is answered by it.
      $unset: { ...(confirmedOver ? {} : { 'register.settled.confirmedOver': 1 }), ...(numberUnread(doc) ? { 'register.receiptError': 1 } : {}) },
    },
    { new: true, session },
  ).lean().exec()
  // One marked by a script (2026-12-23) may have no УНП yet, and its storno cites one.
  const corrected: any = byHand ? await withItsUnp(c.orgId, doc, write) : await write()
  if (!corrected) {
    const now: any = await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec()
    if (stornoCites(now?.register)) throw new RegisterRefusal(409, { ...RECEIPT_NUMBER_CITED })
    assertNotReversed(now, number)
    return null
  }
  await recordAuditEntry({
    orgId: c.orgId, userId: c.user.id, operatorCode: c.user.operatorCode,
    action: 'correct_receipt_number', module: c.audit.module, entityType: c.audit.entityType,
    entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register?.unp,
    changes: [
      { field: 'receiptNumber', oldValue: old ?? null, newValue: number },
      ...(at && at.getTime() !== was?.getTime() ? [{ field: 'printedAt', oldValue: was?.toISOString() ?? null, newValue: at.toISOString() }] : []),
      ...(confirmedOver ? [{ field: 'confirmedOver', oldValue: null, newValue: confirmedOver }] : []),
    ],
  })
  return corrected
}

/** What a settle is called on the trail. ⚠ A receipt printed by hand by a name of its own: LGR never printed it (#1583). */
const actionOf = (doc: any) => (doc.register.settled.byHand ? 'receipt_by_hand' : 'settle_receipt')

/** The trail of what a person said: on the settle itself, and on what finishes one that stopped. `error`: why LGR's own print failed. */
function auditSettlement(c: RegisterContext, doc: any, error?: string): Promise<boolean> {
  const { settled, printedAt } = doc.register
  return recordAuditEntry({
    // Whoever said it, which is not whoever finishes it.
    orgId: c.orgId, userId: String(settled.by), operatorCode: String(settled.by) === c.user.id ? c.user.operatorCode : undefined,
    action: actionOf(doc), module: c.audit.module, entityType: c.audit.entityType,
    entityId: String(doc._id), entityName: doc.invoiceNumber, unpNumber: doc.register?.unp,
    changes: [
      settled.byHand
        ? { field: 'printed', oldValue: 'failed', newValue: 'by hand' }
        : { field: 'printed', oldValue: 'unknown', newValue: settled.printed ? 'yes' : 'no' },
      ...(error ? [{ field: 'receiptError', oldValue: error, newValue: null }] : []),
      ...(settled.byHand && settled.receiptNumber && printedAt ? [{ field: 'printedAt', oldValue: null, newValue: new Date(printedAt).toISOString() }] : []),
      ...(settled.receiptNumber ? [{ field: 'receiptNumber', oldValue: null, newValue: settled.receiptNumber }] : []),
      ...(settled.confirmedOver ? [{ field: 'confirmedOver', oldValue: null, newValue: settled.confirmedOver }] : []),
    ],
  })
}

/**
 * A settle stopped between its claim and its audit row: whatever finishes it writes the row. What was
 * said must be on the trail however it ended. One a crash stopped after the row has it already.
 */
export async function auditStoppedSettlement(c: RegisterContext, doc: any): Promise<void> {
  if (!doc.register?.settled) return
  const written = await AuditLog.exists({ orgId: oid(c.orgId), entityId: doc._id, action: actionOf(doc) }).exec()
  if (!written) await auditSettlement(c, doc)
}

/**
 * What the door asks of a device that is here, in its turn: whether anything it holds can still change the
 * answer, which refuses. Answers its last number when `wantsLast`, read in the same turn; undefined when it
 * cannot say.
 */
export async function askDevice(device: RegisterPrinter, wantsLast: boolean): Promise<number | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const asked = device.operation(async () => {
    if ((await device.receiptOpen?.()) === true) throw new RegisterRefusal(409, { ...RECEIPT_OPEN_ON_DEVICE })
    return wantsLast ? device.lastReceiptNumber() : undefined
  }, { waitMs: ASK_WAIT_MS })
  // It may outlive the wait, and whatever it says then is nobody's to hear.
  asked.catch(() => undefined)
  try {
    return await Promise.race([
      asked,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The device did not answer in time')), ASK_ANSWER_MS) }),
    ])
  } catch (e: any) {
    if (e instanceof RegisterRefusal) throw e
    // ⚠ Not left to the person. A driver that cannot say answers `undefined` above, and this one could
    // and did not: read as "cannot say", a dropped line was what let a real receipt be settled away.
    throw new RegisterRefusal(409, e?.code === 'device_busy' ? { ...SETTLE_DEVICE_BUSY } : { ...RECEIPT_DEVICE_AWAY })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The device's last number, for one a person typed on a document whose print is no question any more. Not here, or here and
 * silent (its bridge is connected, the device is off): either way only the number has to wait, so it says that (#1608).
 */
export async function lastForNumber(doc: any, deviceOf?: (doc: any) => Promise<RegisterPrinter | null>): Promise<number | undefined> {
  try {
    const device = await deviceOf?.(doc)
    return device ? await askDevice(device, true) : undefined
  } catch (e: unknown) {
    throw e instanceof RegisterRefusal && e.body.code === RECEIPT_DEVICE_AWAY.code ? new RegisterRefusal(409, { ...NUMBER_UNCHECKED }) : e
  }
}

/**
 * #1608: a storno or a payment's receipt that stands `printed` and in doubt at once. A run of an older version held it, and the
 * one that printed it woke after: the money of it was left out. The paper is on record, so this asks nobody whether it
 * printed, and writes neither its number nor its moment. What is left of it runs, its session and its payment, its goods once.
 * ⚠ A storno was marked complete that way. It is open again, under a lease, until its refund is booked: stopped here, it is found.
 */
async function bookPrinted(c: RegisterContext, doc: any, printed: boolean): Promise<any | null> {
  if (!printed) throw new RegisterRefusal(409, { ...RECEIPT_IS_PRINTED })
  const now = new Date()
  const claimed: any = await Invoice.findOneAndUpdate(
    { _id: doc._id, orgId: oid(c.orgId), status: { $ne: 'voided' }, 'register.fiscal.state': 'printed', 'register.fiscal.inDoubt': true, 'register.fiscal.error': null },
    {
      $set: { 'register.settled': { printed: true, by: oid(c.user.id), at: now }, leaseUntil: new Date(now.getTime() + LEASE_MS) },
      $unset: { 'register.fiscal.inDoubt': 1, 'register.receiptError': 1, completedAt: 1 },
    },
    { new: true },
  ).lean().exec()
  if (!claimed) return resumeSettled(c, doc, printed)
  await auditSettlement(c, claimed)
  return finishSettled(c, claimed)
}

/**
 * What a person said, done. ⚠ "Not printed" stands only while nothing proves that it did (#1617): the run that printed it may have
 * the device's answer meanwhile, which stands over their word (`recordPrinted`). Then nothing of it is voided or given back, that
 * run books it, or this one does where it stopped, and whoever said it hears so.
 */
async function finishSettled(c: RegisterContext, doc: any): Promise<any> {
  const finish = () => FINISHES[doc.type](c, String(doc._id))
  if (doc.register.settled.printed) return finish()
  let after: any
  try {
    after = await finish()
  } catch (e: unknown) {
    if (!(e instanceof RegisterRefusal && e.body.code === STILL_AT_WORK.code)) throw e
    after = await Invoice.findOne({ _id: doc._id, orgId: doc.orgId }).lean().exec()
    if (after?.register?.fiscal?.state !== 'printed') throw e
  }
  if (after?.register?.fiscal?.state === 'printed') throw new RegisterRefusal(409, { ...PRINTED_AFTER_ALL })
  return after
}

/**
 * #1583: a person printed the receipt of this sale on the device by hand (`by-hand.ts`). ⚠ The device is asked only when a
 * number was typed, to check it: LGR has nothing on the device to wait for, and a printer another program holds is one
 * LGR cannot reach, which is when this happens.
 */
async function settleByHand(c: RegisterContext, doc: any, answer: SettleAnswer, deviceOf?: (doc: any) => Promise<RegisterPrinter | null>): Promise<any> {
  if (!answer.printed) throw new RegisterRefusal(422, { ...BY_HAND_NOT_PRINTED })
  assertByHand(doc)
  let slip: OffTheSlip | undefined
  if (String(answer.receiptNumber ?? '').trim()) {
    const at = momentOffSlip(doc, answer.printedAt)
    slip = { ...await typedReceiptNumber(doc, answer.receiptNumber, await lastForNumber(doc, deviceOf), answer.confirmNumber), at }
  }
  const claimed = await writeByHand(c.orgId, doc, c.user.id, slip)
  await auditSettlement(c, claimed, doc.register.receiptError)
  return claimed.completedAt ? claimed : finishSale(c, String(claimed._id))
}

/**
 * What a person says about a document in doubt. Answers what it became, or null when it is not in
 * doubt. What they said, and who said it, stays on the document and in the audit trail. `deviceOf` finds
 * the device that has to be asked first, and may refuse (`settleDevice`); null when the word stands.
 */
export async function settleInDoubt(c: RegisterContext, id: string, answer: SettleAnswer, deviceOf?: (doc: any) => Promise<RegisterPrinter | null>): Promise<any | null> {
  const now = new Date()
  const { printed } = answer
  const doc: any = await Invoice.findOne({ _id: oid(id), orgId: oid(c.orgId), type: { $in: SETTLEABLE_TYPES } }).lean().exec()
  if (!doc) return null
  if (answer.cameOut) return settleCameOut(c, doc, answer.cameOut, deviceOf, answer.ownReceipt)
  if (answer.ownReceipt) return settleOwnReceipt(c, doc, answer, deviceOf)
  if (answer.byHand) return settleByHand(c, doc, answer, deviceOf)
  const isSale = doc.type === 'cash_sale'
  const inDoubt = isSale ? saleInDoubt(doc, now.getTime()) : !!doc.register?.fiscal?.inDoubt
  if (moneyMissing(doc)) return bookPrinted(c, doc, printed)
  // #1608: printed by the counter's word alone. ⚠ That number may be another receipt's, and a storno was called complete.
  const counted = !isSale && inDoubt && doc.register.fiscal.state === 'printed'
  // #1553: proved, whatever number is typed: nothing of it reached a printer, so another sale's number would be booked as its own.
  if (inDoubt && printed && neverSent(doc)) throw new RegisterRefusal(409, { ...SALE_NEVER_SENT })
  // A sale must say. A fiscal receipt may: without it the refund of a credit note has nothing to cite.
  const fiscalReceipt = doc.type === PAYMENT_RECEIPT && doc.register?.fiscal?.mode !== 'text'
  // #454: a fiscal storno settled as printed may bring its number off the slip too. Without it SUPTO 18.4
  // lists the storno with a blank Fiscal Receipt #. It is the storno's own number: nothing cites it.
  const fiscalStorno = (doc.type === PAYMENT_STORNO || doc.type === 'cash_storno') && doc.register?.fiscal?.mode !== 'text'
  const brought = (fiscalReceipt || fiscalStorno) && !!String(answer.receiptNumber ?? '').trim()
  // A number a person typed, typed again, or a receipt's first: the one thing this door takes on a document no longer in doubt.
  const numberless = receiptNumberMissing(doc)
  const corrects = (isSale || fiscalReceipt) && printed && !inDoubt && (!!doc.register?.settled?.receiptNumber || numberless) && answer.receiptNumber !== undefined
  let lastOnDevice: number | undefined
  if (inDoubt) {
    const device = await deviceOf?.(doc)
    if (device) lastOnDevice = await askDevice(device, (isSale || brought) && printed)
  }
  if (corrects) {
    const corrected = await correctReceiptNumber(c, doc, answer, await lastForNumber(doc, deviceOf))
    // One whose settle stopped halfway is told the new number, and the same answer finishes it below.
    if (!corrected || corrected.completedAt) return corrected
    return resumeSettled(c, corrected, printed)
  }
  const typed = (isSale || brought) && printed && inDoubt ? await typedReceiptNumber(doc, answer.receiptNumber, lastOnDevice, answer.confirmNumber) : undefined
  const receiptNumber = typed?.number
  const receiptError = `A person who checked the device settled this ${NAMES[doc.type]} as not printed.`
  // ⚠ A sale read as not in doubt can be by now: its number was never asked for, so it is not claimed.
  const claimed: any = isSale && printed && !receiptNumber ? null : await Invoice.findOneAndUpdate(
    {
      _id: doc._id, orgId: oid(c.orgId), status: { $ne: 'voided' },
      ...(isSale ? saleInDoubtFilter(now) : { 'register.fiscal.inDoubt': true, ...(counted ? { 'register.fiscal.state': 'printed' } : { completedAt: { $exists: false } }) }),
    },
    {
      $set: {
        'register.settled': { printed, by: oid(c.user.id), at: now, ...(receiptNumber ? { receiptNumber } : {}), ...(typed?.confirmedOver ? { confirmedOver: typed.confirmedOver } : {}) },
        // A finished sale has nothing left to find it by, and nothing left to do.
        ...(doc.completedAt && !counted ? {} : { leaseUntil: new Date(now.getTime() + LEASE_MS) }),
        ...(printed
          // ⚠ What has its number printed when it tried to, which is what a device's last number is read
          // against, and the moment a storno of it cites.
          ? { 'register.fiscal.state': 'printed', 'register.fiscal.printedAt': now, 'register.printedAt': ((isSale || receiptNumber) && doc.register?.fiscal?.attemptedAt) || now }
          : { 'register.fiscal.state': 'failed', 'register.fiscal.error': receiptError, 'register.receiptError': receiptError }),
        ...(receiptNumber ? { 'register.fiscal.receiptNo': receiptNumber, 'register.fiscalReceiptNumber': receiptNumber } : {}),
      },
      $unset: {
        'register.fiscal.inDoubt': 1, ...(printed ? { 'register.receiptError': 1 } : {}),
        ...(counted ? { completedAt: 1, ...(printed ? { 'register.fiscal.error': 1 } : {}), ...(receiptNumber ? {} : { 'register.fiscal.receiptNo': 1, 'register.fiscalReceiptNumber': 1 }) } : {}),
      },
    },
    { new: true },
  ).lean().exec()
  if (!claimed) {
    const resumed = await resumeSettled(c, doc, printed)
    if (resumed) return resumed
    // Whoever holds its lease is finishing it: not "nothing to settle", because in a moment there is.
    const stands: any = await Invoice.findOne({ _id: doc._id, orgId: oid(c.orgId) }).lean().exec()
    // #1617: its own run said that it printed since this read it in doubt.
    if (inDoubt && !printed && stands?.register?.fiscal?.state === 'printed' && !stands.register.settled) throw new RegisterRefusal(409, { ...PRINTED_AFTER_ALL })
    if (isSale && saleProgress(stands) === 'live') throw new RegisterRefusal(409, { ...SALE_BEING_FINISHED })
    return null
  }
  await auditSettlement(c, claimed)
  if (claimed.completedAt) return claimed
  return finishSettled(c, claimed)
}

/**
 * A second `/settle` of one that stopped halfway. What was said first stands: the same answer finishes
 * it once its lease has lapsed, and the opposite is refused. Null when there is nothing to finish, or
 * the first still holds it.
 */
async function resumeSettled(c: RegisterContext, doc: any, printed: boolean): Promise<any | null> {
  const stopped: any = await Invoice.findOne({
    _id: doc._id, orgId: oid(c.orgId), 'register.settled': { $exists: true }, completedAt: { $exists: false },
  }).lean().exec()
  if (!stopped) return null
  if (stopped.register.settled.printed !== printed) {
    throw new RegisterRefusal(409, {
      code: 'receipt_already_settled',
      message: `This ${NAMES[stopped.type]} was already settled as ${stopped.register.settled.printed ? 'printed' : 'not printed'}, and that stands.`,
    })
  }
  if (!(await takeLease(Invoice, c.orgId, stopped._id))) return null
  await auditStoppedSettlement(c, stopped)
  return finishSettled(c, stopped)
}
