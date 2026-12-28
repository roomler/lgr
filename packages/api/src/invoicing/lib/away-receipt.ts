/** #1712: the door's half of `services/biz/cash-register/printer-away.ts`: what the device that is away can take. Out of `cash-register-till.ts`, at its size limit (FR-32.26). */
import { unsupportedReason } from 'fiscal/capabilities'
import { toFiscalPaymentType } from 'fiscal/types'
import { receiptAwayIn, type ReceiptAway } from 'services/biz/cash-register/printer-away'
import { RegisterRefusal } from 'services/biz/cash-register/register.service'

const onAReceipt = (method: string): boolean => { try { return !!toFiscalPaymentType(method) } catch { return false } }

/** #1712: the receipt a sale with no printer is owed, or null. Cash on delivery is refused as with it connected, where no device of the shop takes it: its print later would fail with the receipt open. ⚠ By a tender no receipt carries, a bank transfer from the office, it is owed none (#1742): it could never print. */
export async function awayReceipt(orgId: string, warehouseId: unknown, methods: string[]): Promise<ReceiptAway | null> {
  if (!methods.every(onAReceipt)) return null
  const away = await receiptAwayIn(orgId, warehouseId)
  const refusals = away && methods.includes('cash_on_delivery') ? away.devices.map(d => unsupportedReason(d.manufacturer, d.connectionType, 'cashOnDelivery')) : []
  if (refusals.length && refusals.every(Boolean)) throw new RegisterRefusal(422, { code: 'cod_not_supported', message: refusals[0]! })
  return away
}
