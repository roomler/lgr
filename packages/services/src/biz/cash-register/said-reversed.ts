/**
 * #1632: a person said that a receipt was reversed on the fiscal device (`own-receipt.ts#settleCameOut`). It stays said: a storno
 * that cites it reverses a receipt that stands no more, so its number is never the document's own, whoever brings it after that:
 * a person who types it, or the run that printed it, once it has the device's word.
 *
 * It is said of the one receipt that stands beside (`alsoPrinted`, in two places). When one more comes out it takes that place, and
 * the number of the one before goes to `register.reversedReceipts`: the last `KEPT`, and each took a print that stood still and
 * a person's answer. ⚠ Whatever writes over an `alsoPrinted` spreads `movesReversed`, and asks `asSaid` of the document.
 *
 * A number a person typed wrong for such a receipt can be taken back (`own-receipt.ts#takeBackNumber`), one the device gave cannot: a run
 * that has its word for a receipt beside writes the number into `register.provedReceipts` in the same write (`movesReversed`), and
 * the taking back asks that it is not there (`notProved`). So of the two at once the second reads what the first one wrote.
 */
import { needsReceiptByHand } from './by-hand.js'
import { sameReceipt } from './record-printed.js'
import { RegisterRefusal } from './register.service.js'

/** The two places where a receipt stands beside the document's own: LGR's beside what a person said, and one that came out beside its number. */
export const BESIDE = ['register.settled.alsoPrinted', 'register.fiscal.alsoPrinted'] as const
const besideOf = (doc: any): any[] => [doc?.register?.settled?.alsoPrinted, doc?.register?.fiscal?.alsoPrinted]
const KEPT = 50

/** As a number: a device pads it, a person does not, and which padding a real slip prints is not known. */
export const asNumber = (number: string) => ({ $regex: `^0*${Number(number)}$` })

/** Where a document says that the receipt with this number was reversed, as conditions of a query. */
export const saysReversed = (number: string): Array<Record<string, unknown>> => [
  ...BESIDE.map(at => ({ [`${at}.said.answer`]: 'reversed', [`${at}.receiptNumber`]: asNumber(number) })),
  { 'register.reversedReceipts': asNumber(number) },
]
/** What a write that makes `number` the document's own asks: no person said that it was reversed on the device. */
export const notReversed = (number: string) => ({ $nor: saysReversed(number) })

/** The same of a document as it was read. */
export const isReversed = (doc: any, number: string | undefined): boolean =>
  besideOf(doc).some(its => its?.said?.answer === 'reversed' && sameReceipt(its.receiptNumber, number))
  || (doc?.register?.reversedReceipts ?? []).some((its: string) => sameReceipt(its, number))

/** #1617: a person said that this receipt was reversed on the device. A storno of the document would cite a receipt that stands no more. */
const RECEIPT_NUMBER_REVERSED = {
  code: 'receipt_number_reversed',
  message: 'It is on record that the receipt with this number was reversed on the fiscal device, so it is not the receipt of this document. Nothing was changed. Check the slip.',
} as const

/**
 * ⚠ #1636: a number is unique on its own device alone, and the slip a person holds can be another device's. That one is never the
 * sale's: its storno belongs on the device its УНП names, and would cite there a receipt of the other. So the numbers of the
 * two are not told apart here: the refusal of a sale names its device, and what to do with a slip of another one. Only of one that
 * has no receipt with a number (`needsReceiptByHand`): the way out is a receipt by hand. (#1640: the till's storno does not look for that device yet.)
 */
export function assertNotReversed(doc: any, number: string): void {
  if (!isReversed(doc, number)) return
  const device: string | undefined = needsReceiptByHand(doc) ? doc.register.fiscalDeviceNumber : undefined
  throw new RegisterRefusal(409, {
    ...RECEIPT_NUMBER_REVERSED,
    ...(device ? {
      deviceNumbers: [device],
      message: `${RECEIPT_NUMBER_REVERSED.message} It must be a slip of device ${device}. One of another device is not the receipt of this sale: reverse it on that device, print the receipt by hand on ${device}, and type its number.`,
    } : {}),
  })
}

/** What a write over what stands beside asks: that nobody has said anything of it since it was read. */
export const asSaid = (doc: any): Record<string, unknown> => Object.fromEntries(BESIDE.map((at, i) => [`${at}.said.at`, besideOf(doc)[i]?.said?.at ?? null]))

const keeps = (at: string, number: string) => ({ [at]: { $each: [number], $slice: -KEPT } })
/**
 * With a write that puts another receipt in the place of `its`: the number of one said to be reversed is kept. `proved`: the number
 * the device gave the run that writes; with no `its`, nothing but that is written.
 */
export const movesReversed = (its: any, proved?: string): Record<string, unknown> => {
  const kept = {
    ...(its?.said?.answer === 'reversed' && its.receiptNumber ? keeps('register.reversedReceipts', its.receiptNumber) : {}),
    ...(proved ? keeps('register.provedReceipts', proved) : {}),
  }
  return Object.keys(kept).length ? { $push: kept } : {}
}

/** The device itself gave LGR this number of a receipt beside the document. Of one from before #1632 only the trail says so. */
export const isProved = (doc: any, number: string | undefined): boolean =>
  (doc?.register?.provedReceipts ?? []).some((its: string) => sameReceipt(its, number))
/** What a write that takes `number` back asks: the device did not give it since the document was read. */
export const notProved = (number: string) => ({ $nor: [{ 'register.provedReceipts': asNumber(number) }] })
