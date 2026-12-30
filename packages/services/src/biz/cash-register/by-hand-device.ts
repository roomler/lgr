/**
 * #1742: on which device a person printed a receipt by hand, of a sale made with the printer away (#1712). Such a sale names the
 * device LGR would have printed on, or none where the warehouse has several, and the paper may be of another: one that replaced it since, or the
 * other of two. Its УНП is that device's for good, and its storno prints there alone, so where there is more than one the person says which.
 *
 * #1751: and the one that printed it may have been put out of use, or moved to another warehouse, before anybody said so. It is offered all the
 * same, and where it is now is said of it: left out, the person was given the other device alone, and its УНП stands for good.
 *
 * ⚠ Only of a sale made with the printer away, and only until its УНП is drawn. Any other's device is the one it was sent to, or was about to be.
 */
import { FiscalDevice, Invoice, Warehouse } from 'db/models'
import { RegisterRefusal } from './register.service.js'
import { madeWithPrinterAway } from './unsent-sale.js'

/** `inactive`, `since` when: put out of use. `nowIn`: the warehouse it is set to, where that is not the sale's. `missing`: LGR has no such device any more. */
export interface SlipDevice { number: string; name?: string; inactive?: true; since?: string; nowIn?: string; missing?: true }

const FIELDS = { deviceNumber: 1, name: 1, warehouseId: 1, isActive: 1, deactivatedAt: 1, stoodIn: 1, createdAt: 1 }
const active = (d: any): boolean => d.isActive !== false
const isIn = (d: any, warehouseId: unknown): boolean => String(d.warehouseId) === String(warehouseId)

/** The devices as the page names them, those in use in this warehouse first. */
async function described(orgId: unknown, warehouseId: unknown, devices: any[]): Promise<SlipDevice[]> {
  const elsewhere = devices.filter(d => !isIn(d, warehouseId)).map(d => d.warehouseId)
  const names = new Map<string, string>((elsewhere.length ? await Warehouse.find({ orgId, _id: { $in: elsewhere } }, { name: 1 }).lean().exec() : []).map((w: any) => [String(w._id), w.name]))
  const left = (d: any) => (active(d) && isIn(d, warehouseId) ? 0 : 1)
  return [...devices].sort((a, b) => left(a) - left(b)).map((d): SlipDevice => ({
    number: String(d.deviceNumber),
    ...(d.name ? { name: d.name } : {}),
    ...(active(d) ? {} : { inactive: true as const, ...(d.deactivatedAt ? { since: new Date(d.deactivatedAt).toISOString() } : {}) }),
    ...(isIn(d, warehouseId) ? {} : { nowIn: names.get(String(d.warehouseId)) ?? '' }),
  }))
}

/**
 * The devices such a receipt can be of, or null: nothing is asked of this sale.
 *
 * The sale's own, those in use in its warehouse, and those that were put out of use there or moved away since the sale. A sale that names none was
 * made with several there, and then one put out of use before it counts too: a shop may print by hand on just that one. Fewer than two that can
 * have stood there then: one left and nothing says which, so every other device of the organization is offered as well.
 */
export async function slipDevicesOf(doc: any): Promise<SlipDevice[] | null> {
  const { warehouseId, unp, fiscalDeviceNumber: own } = doc.register
  if (unp || !warehouseId || !madeWithPrinterAway(doc)) return null
  const orgId = new Invoice.base.Types.ObjectId(String(doc.orgId))
  const all: any[] = await FiscalDevice.find({ orgId }, FIELDS).sort({ _id: 1 }).lean().exec()
  const sold = +new Date(doc.createdAt ?? doc.issueDate)
  const sinceTheSale = (at: unknown): boolean => !!at && +new Date(at as Date) >= sold
  const stays = (d: any): any[] => d.stoodIn ?? []
  const movedAway = (d: any): boolean => !isIn(d, warehouseId) && stays(d).some(s => String(s.warehouseId) === String(warehouseId) && sinceTheSale(s.until))
  const stoodThere = (d: any): boolean => movedAway(d)
    || (isIn(d, warehouseId) && !sinceTheSale(stays(d).at(-1)?.until ?? d.createdAt) && (active(d) || !d.deactivatedAt || sinceTheSale(d.deactivatedAt)))
  const unknown = !own && all.filter(stoodThere).length < 2
  const found = all.filter(d => unknown || d.deviceNumber === own || movedAway(d) || (isIn(d, warehouseId) && (active(d) || !own || sinceTheSale(d.deactivatedAt))))
  const devices = await described(orgId, warehouseId, found)
  // One whose row is gone still may have printed it.
  return own && !devices.some(d => d.number === own) ? [{ number: String(own), missing: true }, ...devices] : devices
}

/**
 * #1751: the device whose УНП this sale carries, when it does not stand in the sale's warehouse any more; null while it does, or the sale has no УНП.
 * Nothing but that device prints the sale's receipt (`waitsFor`), so its page says where it is and what to do. ⚠ Whether such a sale may take
 * another device's УНП is not decided: here nothing gives it one.
 */
export async function numberOfDeviceLeft(doc: any): Promise<SlipDevice | null> {
  const { warehouseId, unp, fiscalDeviceNumber: number } = doc.register
  if (!unp || !number || !warehouseId) return null
  const orgId = new Invoice.base.Types.ObjectId(String(doc.orgId))
  const device: any = await FiscalDevice.findOne({ orgId, deviceNumber: number }, FIELDS).lean().exec()
  if (!device) return { number: String(number), missing: true }
  return active(device) && isIn(device, warehouseId) ? null : (await described(orgId, warehouseId, [device]))[0]
}

/**
 * The sale as it stands with the device its receipt was printed on: `said`, or the only one it can be. Refused where the person has to
 * say, or said one it cannot be of. ⚠ Never guessed: a УНП of the wrong device cannot be taken back, and the storno would go there.
 * ⚠ Of a sale that names none, one alone is no answer either: there were several when it was made (#1751).
 */
export async function onItsSlipDevice(doc: any, said?: string): Promise<any> {
  const asked = await slipDevicesOf(doc)
  const own = doc.register.fiscalDeviceNumber
  const numbers = asked ? asked.map(d => d.number) : own ? [String(own)] : []
  if (said ? !numbers.includes(said) : numbers.length > (asked && !own ? 0 : 1)) {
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
