/**
 * #1742: on which device a person printed a receipt by hand, of a sale made with the printer away (#1712). Such a sale names the
 * device LGR would have printed on, or none where the warehouse has several, and the paper may be of another: one that replaced it since, or the
 * other of two. Its УНП is that device's for good, and its storno prints there alone, so where there is more than one the person says which.
 *
 * ⚠ Only of a sale made with the printer away, and only until its УНП is drawn. Any other's device is the one it was sent to, or was about to be.
 */
import { FiscalDevice, Invoice } from 'db/models'
import { RegisterRefusal } from './register.service.js'
import { madeWithPrinterAway } from './unsent-sale.js'

export interface SlipDevice { number: string; name?: string }

/** The devices such a receipt can be of: the sale's own, and those that stand in its warehouse now. Null: nothing is asked of this sale. */
export async function slipDevicesOf(doc: any): Promise<SlipDevice[] | null> {
  const { warehouseId, unp, fiscalDeviceNumber: own } = doc.register
  if (unp || !warehouseId || !madeWithPrinterAway(doc)) return null
  const orgId = new Invoice.base.Types.ObjectId(String(doc.orgId))
  const found: any[] = await FiscalDevice.find({ orgId, $or: [{ warehouseId, isActive: true }, ...(own ? [{ deviceNumber: own }] : [])] }, { deviceNumber: 1, name: 1 }).sort({ _id: 1 }).lean().exec()
  const devices = found.map((d): SlipDevice => ({ number: String(d.deviceNumber), ...(d.name ? { name: d.name } : {}) }))
  // One whose row is gone still may have printed it.
  return own && !devices.some(d => d.number === own) ? [{ number: String(own) }, ...devices] : devices
}

/**
 * The sale as it stands with the device its receipt was printed on: `said`, or the only one it can be. Refused where the person has to
 * say, or said one it cannot be of. ⚠ Never guessed: a УНП of the wrong device cannot be taken back, and the storno would go there.
 */
export async function onItsSlipDevice(doc: any, said?: string): Promise<any> {
  const asked = await slipDevicesOf(doc)
  const own = doc.register.fiscalDeviceNumber
  const numbers = asked ? asked.map(d => d.number) : own ? [String(own)] : []
  if (said ? !numbers.includes(said) : numbers.length > 1) {
    throw new RegisterRefusal(422, {
      code: 'by_hand_which_device',
      deviceNumbers: numbers,
      message: `Say on which fiscal device the receipt of this sale was printed by hand: ${numbers.join(', ') || 'none is known for it'}. Nothing was changed.`,
    })
  }
  const number = said ?? numbers[0]
  return asked && number ? { ...doc, register: { ...doc.register, fiscalDeviceNumber: number } } : doc
}

/** What the claim writes of it, and asks: that no print drew the sale's number on another device meanwhile. */
export const slipDeviceClaim = (doc: any): { only: Record<string, unknown>; set: Record<string, string> } =>
  madeWithPrinterAway(doc) && !doc.register.unp && doc.register.fiscalDeviceNumber
    ? { only: { 'register.unp': null }, set: { 'register.fiscalDeviceNumber': doc.register.fiscalDeviceNumber } } : { only: {}, set: {} }
