/**
 * #1583: the receipt of a till sale did not come out, and a person printed one on the fiscal device by hand. They say so on
 * the sale's page, at the settle door and by its right (`POST /cash-register/documents/:id/settle`, `byHand`).
 *
 * Nothing prints, and neither money nor stock moves: the sale stands as it did, and only what is known of its receipt
 * changes. What was known before stays on the audit trail (`receipt_by_hand`). ⚠ One number of LGR's it may draw: the УНП of
 * a sale whose turn on the device never came, as a print later would have, because its storno cites it (`withItsUnp`).
 *
 * ⚠ Only a sale that stands `failed`: proved not printed by LGR, and nobody at it. One still `pending` prints by its own
 * retry, one in doubt is settled by looking at the device, and one that printed is never written over. The claim asks all
 * of it again in one atomic update, so of a print, a storno and two people one goes through and the others hear why.
 *
 * The number off the slip may be left out: a storno then has nothing to cite and is refused (`saleNumberMissing`) until it
 * is added at the same door. With it come the slip's date and time, which a storno cites beside it (Н-18 чл. 31 ал. 2).
 */
import { Invoice } from 'db/models'
import type { ClientSession } from 'mongoose'
import { BULGARIAN_TIME_ZONE } from '../local-day.js'
import { LEASE_MS } from '../hot-path-key.js'
import { generateUNP } from '../sequence.service.js'
import { inTransaction } from '../transaction.js'
import { slipDeviceClaim } from './by-hand-device.js'
import { slipMoment } from './foreign-receipt.js'
import { printedByHand, saleInDoubt } from './in-doubt.js'
import { NO_OPERATOR, atWork, sellerOf } from './print-later.js'
import { RegisterRefusal, originOf, stornoClaimed } from './register.service.js'
import { assertNotReversed, notReversed } from './said-reversed.js'
import { neverSent, sameAttempt } from './unsent-sale.js'

/** Why a sale cannot be said to have its receipt printed by hand. */
export type NotByHand = 'already' | 'printed' | 'reversed' | 'at_work' | 'in_doubt' | 'no_fiscal_receipt'

const MESSAGES: Record<NotByHand, string> = {
  already: 'It is on record already that the receipt of this sale was printed by hand on the fiscal device. Nothing was changed.',
  printed: 'The receipt of this sale is printed. Nothing was changed.',
  reversed: 'This sale was reversed, or is being reversed. Nothing was changed.',
  at_work: 'The receipt of this sale is being printed, or still waits to be sent to the fiscal printer. Nothing was changed.',
  in_doubt: 'It is not known whether LGR printed the receipt of this sale. Nothing was changed. Look at the fiscal device, then settle it on this page.',
  no_fiscal_receipt: 'No fiscal receipt was to print for this document. Nothing was changed.',
}

/** #1712: whether what a person said of it can be taken back (`by-hand-back.ts`): finished, nothing of it reversed, no other receipt of it known. A number cited is the door's to ask. */
export const mayTakeBackByHand = (doc: any): boolean => {
  const reg = doc?.register
  return printedByHand(doc) && reg.fiscal?.state === 'printed' && !!doc.completedAt && doc.status === 'paid' && !stornoClaimed(doc) && !reg.stornoedBy?.length && !reg.refundClaims?.length
    && !reg.settled.alsoPrinted && !reg.settled.mayHavePrinted && !reg.fiscal.alsoPrinted
}

/** The refusal, by its reason. */
export const notByHand = (why: NotByHand) => new RegisterRefusal(409, { code: 'receipt_not_by_hand', why, message: MESSAGES[why] })

/** Why this sale takes no such word as it stands, or null when it does. The page offers it by the same answer. */
export function whyNotByHand(doc: any): NotByHand | null {
  const reg = doc?.register
  if (doc?.type !== 'cash_sale' || !reg?.isFiscal || reg.legacy || reg.fiscal?.mode === 'text' || originOf(doc) === 'import') return 'no_fiscal_receipt'
  if (doc.status !== 'paid' || stornoClaimed(doc) || reg.stornoedBy?.length || reg.refundClaims?.length) return 'reversed'
  if (printedByHand(doc)) return 'already'
  const state = reg.fiscal?.state
  if (state === 'printed') return 'printed'
  if (atWork(doc) || neverSent(doc)) return 'at_work'
  if (saleInDoubt(doc) || reg.fiscal?.inDoubt) return 'in_doubt'
  if (state === 'pending') return 'at_work'
  return state === 'failed' ? null : 'no_fiscal_receipt'
}

/**
 * #1636: no receipt of this sale is known by a number, so one by hand on its device is the way on: it can be said to be by hand,
 * or it is and its number was left out. ⚠ Of any other sale that advice is a second fiscal receipt, or one that nothing takes.
 */
export const needsReceiptByHand = (doc: any): boolean => {
  const why = whyNotByHand(doc)
  return why === null || (why === 'already' && !doc.register.settled?.receiptNumber)
}

/** A storno of a sale whose receipt has no number on record: nothing to cite, until a person adds it off the slip. */
export const saleNumberMissing = (sale: any) => ({
  code: 'sale_number_missing',
  receipt: { id: String(sale._id), number: sale.invoiceNumber },
  message: `The receipt of sale ${sale.invoiceNumber} has no number on record, and a storno cites that number. Nothing was reversed. Add the number off the slip on the sale's page, then storno it.`,
})

/** A device's clock may run a little ahead of the server's. */
const CLOCKS_APART_MS = 10 * 60_000

const inShopTime = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: BULGARIAN_TIME_ZONE, dateStyle: 'short', timeStyle: 'short' }).format(d)

/** The date and time off the slip of this sale's receipt. Not before the sale, and not in the future. */
export function momentOffSlip(doc: any, typed: string | undefined): Date {
  const at = slipMoment(String(typed ?? ''))
  if (!at) {
    throw new RegisterRefusal(422, {
      code: 'receipt_moment_required',
      message: 'With the receipt\'s number come the date and time on its slip, because a storno cites them.',
    })
  }
  const [sold, now] = [new Date(doc.createdAt ?? doc.issueDate), new Date()]
  const early = +at < +sold - CLOCKS_APART_MS
  if (early || +at > +now + CLOCKS_APART_MS) {
    throw new RegisterRefusal(422, {
      code: early ? 'receipt_moment_before_sale' : 'receipt_moment_in_future',
      slipAt: at.toISOString(), otherAt: (early ? sold : now).toISOString(),
      message: `The slip says ${inShopTime(at)}, and ${early ? `the sale was made at ${inShopTime(sold)}: its receipt is not from before it` : `it is only ${inShopTime(now)} now`}. Nothing was changed. Check the date and time on the slip.`,
    })
  }
  return at
}

/** What a person typed off the slip, checked. Nothing, when they left the number out. */
export interface OffTheSlip { number: string; at: Date; confirmedOver?: string }

/**
 * Runs `write`, which says that this sale's receipt was printed by hand, and gives the sale its УНП in the same transaction
 * when it has none: its turn on the device never came, and its storno cites one. It is the one a print later would have
 * drawn, on the sale's own device and under who sold it. ⚠ A write that lost (null) draws none, so of two at once one is drawn.
 */
export async function withItsUnp(orgId: string, doc: any, write: (session?: ClientSession) => Promise<any | null>): Promise<any | null> {
  if (doc.register?.unp || !doc.register?.fiscalDeviceNumber) return write()
  const { operatorCode } = await sellerOf(orgId, doc)
  if (!operatorCode) throw new RegisterRefusal(409, { ...NO_OPERATOR })
  return inTransaction(async (session) => {
    const written = await write(session)
    if (!written || written.register.unp) return written
    const unp = await generateUNP(orgId, doc.register.fiscalDeviceNumber, operatorCode, { session })
    return Invoice.findOneAndUpdate({ _id: doc._id, orgId: doc.orgId }, { $set: { 'register.unp': unp } }, { new: true, session }).lean().exec()
  })
}

/** What the claim of a sale's receipt asks: the sale as it was read, still `failed`, with nobody at it and nothing of it reversed. */
export const failedAndFree = (doc: any, now: Date): Record<string, unknown> => ({
  type: 'cash_sale', status: 'paid', 'register.isFiscal': true,
  'register.fiscal.state': 'failed', 'register.fiscal.mode': { $ne: 'text' }, 'register.fiscal.inDoubt': { $ne: true }, ...sameAttempt(doc),
  'register.stornoState': { $nin: ['full', 'partial'] }, 'register.stornoedBy.0': { $exists: false }, 'register.refundClaims.0': { $exists: false },
  // What a person said meanwhile of LGR's own beside it is not written over (#1617).
  'register.settled.alsoPrinted.said.at': doc.register.settled?.alsoPrinted?.said?.at ?? null,
  $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }],
})

/** The claim (`failedAndFree`). Null: it lost. */
async function claim(orgId: string, doc: any, by: string, slip: OffTheSlip | undefined, session?: ClientSession): Promise<any | null> {
  const now = new Date()
  const Id = Invoice.base.Types.ObjectId
  const device = slipDeviceClaim(doc) // #1742
  return Invoice.findOneAndUpdate(
    { _id: doc._id, orgId: new Id(orgId), ...failedAndFree(doc, now), ...device.only, ...(slip ? notReversed(slip.number) : {}) },
    {
      $set: {
        'register.settled': {
          printed: true, byHand: true, by: new Id(by), at: now,
          ...(slip ? { receiptNumber: slip.number } : {}), ...(slip?.confirmedOver ? { confirmedOver: slip.confirmedOver } : {}),
          ...(doc.register.settled?.mayHavePrinted ? { mayHavePrinted: doc.register.settled.mayHavePrinted } : {}), // #1608
          ...(doc.register.settled?.alsoPrinted ? { alsoPrinted: doc.register.settled.alsoPrinted } : {}), // #1617
        },
        'register.fiscal.state': 'printed',
        ...device.set,
        ...(slip ? { 'register.fiscal.receiptNo': slip.number, 'register.fiscalReceiptNumber': slip.number, 'register.fiscal.printedAt': slip.at, 'register.printedAt': slip.at } : {}),
        // One whose request died after its print was given up: whoever says this finishes it, as a settle does.
        ...(doc.completedAt ? {} : { leaseUntil: new Date(now.getTime() + LEASE_MS) }),
      },
      // #1650: the memory LGR's own attempt met is not proved to be the one this receipt is in.
      $unset: { 'register.receiptError': 1, 'register.fiscal.error': 1, 'register.fiscal.memoryNumber': 1 },
    },
    { new: true, session },
  ).lean().exec()
}

/**
 * Whether this sale takes the word: asked before anything typed is looked at, so a person hears first what matters most.
 * ⚠ A credit note on its invoice does not stand in the way: nothing prints here, and the note's refund cites this receipt.
 */
export function assertByHand(doc: any): void {
  const why = whyNotByHand(doc)
  if (why) throw notByHand(why)
}

/** Writes what the person said. Throws why, when the sale changed since it was read. */
export async function writeByHand(orgId: string, doc: any, by: string, slip: OffTheSlip | undefined): Promise<any> {
  const claimed = await withItsUnp(orgId, doc, session => claim(orgId, doc, by, slip, session))
  if (claimed) return claimed
  const now: any = await Invoice.findOne({ _id: doc._id, orgId: new Invoice.base.Types.ObjectId(orgId) }).lean().exec()
  if (slip) assertNotReversed(now, slip.number)
  throw notByHand(whyNotByHand(now) ?? 'at_work')
}
