/**
 * #1640: which device a sale's storno prints on. ⚠ The one that printed the sale, by the number on the sale, and no other:
 * the storno cites that device's УНП and receipt number. LGR's Tremol and Datecs drivers do not look whose receipt it is, and
 * a device that takes the command prints it as a storno of its own (`unit/storno-wrong-device.test.ts`).
 *
 * Out of `register.service.ts`, which is on the large-files list (FR-32.26); the route's resolver reads it too.
 */

/**
 * Whether the sale's receipt was a fiscal one, which its storno must reverse on the device. A device
 * that gave no number (a Tremol, which is busy printing when it could be asked) still printed one.
 */
export function printedFiscally(original: any): boolean {
  return !!original.register?.isFiscal && (!!original.register?.fiscalReceiptNumber || original.register?.fiscal?.state === 'printed')
}

/** The number of the device this sale's storno belongs on. None: a slip, a sale that printed nothing, or one with no device on record. */
export const stornoDeviceOf = (sale: any): string | undefined => (sale && printedFiscally(sale) && sale.register.fiscalDeviceNumber) || undefined

const WHY = {
  away: 'That device is not connected. Nothing was reversed. Connect it and try again.',
  held: 'That device is connected through another server process right now. Nothing was reversed. Try again in a moment.',
  changing: 'That device is being taken off its till, or its connection is just changing. Nothing was reversed. Wait a few seconds and try again. If it stays so, ask an administrator which till the device is assigned to.',
  inactive: 'That device is not active in LGR. Nothing was reversed. If it is still in use, an administrator turns it on on its page; then connect it and try again.',
  missing: 'LGR has no fiscal device with that number. Nothing was reversed. If it is still in use, an administrator adds it with that number, in the warehouse of the sale; then connect it and try again.',
  moved: 'That device is set to another warehouse now. Nothing was reversed. An administrator sets it back to the warehouse of the sale on its page; then connect it and try again.',
} as const

/** Why the storno of this sale does not print now, naming its device. Said before the claim, so nothing is written. */
export const stornoDeviceAway = (sale: any, why: keyof typeof WHY) => ({
  code: 'storno_device_away',
  why,
  deviceNumbers: [String(sale.register.fiscalDeviceNumber)],
  receipt: { id: String(sale._id), number: sale.invoiceNumber },
  message: `Sale ${sale.invoiceNumber} printed its receipt on fiscal device ${sale.register.fiscalDeviceNumber}, and its storno prints only there. ${WHY[why]}`,
})
