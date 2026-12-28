import { formatDateTime } from '../format/format'
import { SHOP_TIME_ZONE } from './receipt-refusal'

/** The device whose slip a person holds, by its name and its number: a shop can have two, and a number of the other one would stand on this one's. */
export function slipDevice(fiscal: { deviceName?: string; deviceNumber?: string } | undefined): string {
  const { deviceName, deviceNumber } = fiscal ?? {}
  return deviceName && deviceNumber ? `${deviceName} (${deviceNumber})` : deviceNumber || deviceName || ''
}

/** #1751: a device as the server offers it for a receipt printed by hand. `inactive`: not in use, `since` when; `nowIn`: the other warehouse it is set to; `missing`: LGR has none with that number. */
export interface SlipDevice { number: string; name?: string; inactive?: boolean; since?: string; nowIn?: string; missing?: boolean }

/** Where that device is now, in words; nothing while it stands where the sale was made. */
export function slipDeviceNow(t: (key: string, params?: Record<string, unknown>) => string, d: SlipDevice | null | undefined): string {
  if (!d) return ''
  if (d.missing) return t('cashRegister.byHand.deviceNow.missing')
  return [
    ...(d.inactive ? [d.since ? t('cashRegister.byHand.deviceNow.inactiveSince', { date: formatDateTime(d.since, { timeZone: SHOP_TIME_ZONE }) }) : t('cashRegister.byHand.deviceNow.inactive')] : []),
    ...(d.nowIn === undefined ? [] : [d.nowIn ? t('cashRegister.byHand.deviceNow.moved', { warehouse: d.nowIn }) : t('cashRegister.byHand.deviceNow.movedAway')]),
  ].join(' ')
}
