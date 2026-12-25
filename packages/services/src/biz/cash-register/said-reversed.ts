/**
 * #1632: a person said that a receipt was reversed on the fiscal device (`own-receipt.ts#settleCameOut`). It stays said: a storno
 * that cites it reverses a receipt that stands no more, so its number is never the document's own, whoever brings it after that:
 * a person who types it, or the run that printed it, once it has the device's word.
 *
 * It is said of the one receipt that stands beside (`alsoPrinted`, in two places). When one more comes out it takes that place, and
 * the number of the one before goes to `register.reversedReceipts`: the last `KEPT`, and each took a print that stood still and
 * a person's answer. ⚠ Whatever writes over an `alsoPrinted` spreads `movesReversed`, and asks `asSaid` of the document.
 */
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

export function assertNotReversed(doc: any, number: string): void {
  if (isReversed(doc, number)) throw new RegisterRefusal(409, { ...RECEIPT_NUMBER_REVERSED })
}

/** What a write over what stands beside asks: that nobody has said anything of it since it was read. */
export const asSaid = (doc: any): Record<string, unknown> => Object.fromEntries(BESIDE.map((at, i) => [`${at}.said.at`, besideOf(doc)[i]?.said?.at ?? null]))

/** With a write that puts another receipt in the place of `its`: the number of one said to be reversed is kept. */
export const movesReversed = (its: any): Record<string, unknown> =>
  its?.said?.answer === 'reversed' && its.receiptNumber ? { $push: { 'register.reversedReceipts': { $each: [its.receiptNumber], $slice: -KEPT } } } : {}
