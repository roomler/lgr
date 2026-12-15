import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import type { IFiscalPrinter, FiscalExchangeOptions } from 'fiscal/types'
import { deviceTurnTaken } from 'fiscal/device-turn'
import { unregisterPrinter } from 'fiscal/fiscal-device.service'
import { HomeElsewhereError, anyOrgAwayFromHome, homeOf, isHomeHere } from 'db/home/home'
import { getRepos } from 'services/context'
import { logger } from 'services/logger'

/**
 * What a fiscal bridge's registration does with its device, beside the socket itself (`fiscal-bridge.ts`): the driver
 * it builds, whether this server serves the device at all, and since when no longer (`letGoOffHome`), and the device
 * row's status.
 */

/**
 * Printer driver for a browser-bridged device. Datecs/Daisy keep the historical
 * WebSocketFiscalPrinter; Tremol and Eltrade have protocol-specific drivers.
 */
export function createBridgePrinter(
  manufacturer: string,
  sendCommand: (frame: Buffer, opts?: FiscalExchangeOptions) => Promise<Buffer>,
  deviceId: string,
): IFiscalPrinter {
  switch (manufacturer) {
    case 'tremol':
      return new WsTremolFiscalPrinter(sendCommand, deviceId)
    case 'eltrade':
      return new EltradeFiscalPrinter(sendCommand, deviceId)
    default:
      return new WebSocketFiscalPrinter(sendCommand, deviceId)
  }
}

/** A refusal of a registration: what the bridge is told, and the code it acts on. */
export interface BridgeRefusal {
  message: string
  code: string
}

/** The organisation is not written here now. A bridge tries `org_home_elsewhere` again: it is no final refusal. */
export const OFF_HOME: BridgeRefusal = {
  message: 'This organisation is not written on this server now: it is moving, or its home is another server. The bridge will try again.',
  code: 'org_home_elsewhere',
}

/**
 * Is a bridge of this organisation refused here? `OFF_HOME` while this server does not write the organisation now (its
 * home is another server, or a move freezes or imports it here), null while it does (FR-20.4, roomler/lgr#1222).
 *
 * ⚠ Asked before the device is looked up, before the presence row and before the routing: a bridge routes the
 * organisation's legal receipts and marks its device online, and neither may happen where the organisation is not
 * written. #1222: a till's bridge registered on its master while the organisation was freezing for its move to the
 * cloud. The hub routed its printer, the write guard then refused the device's status write (`HomeElsewhereError`),
 * nothing caught it, and the bridge was never answered: it held that socket open through the move and back, its
 * sales printing, and never heard that it was registered. And while a move in imports the organisation, its device row
 * may be gone for a moment, where the lookup answers `device_not_found`, which a desktop takes as final.
 */
export async function offHome(orgId: string, said: { deviceNumber: string; kind: string }): Promise<BridgeRefusal | null> {
  if (await isHomeHere(orgId)) return null
  const home = await homeOf(orgId)
  logger.warn({ ...said, orgId, home: home.home, state: home.state }, 'Fiscal bridge refused: its organisation is not written here now')
  return OFF_HOME
}

/** A bridge the hub holds, as its timer sees it (`presenceTick`). `key` is its socket's identity (`socketKey`). */
export interface HeldBridge {
  orgId: string
  deviceNumber: string
  deviceId?: string
  connId: string
  ws: any
  key: object
}

/** What only the hub knows of a held bridge: whether it is still the registered one, has a command out, and how it goes. */
export interface HubOfBridges {
  holds(h: HeldBridge): boolean
  commandOut(h: HeldBridge): boolean
  withdraw(h: HeldBridge): Promise<void>
}

/** Sockets out of the routing already, waiting for what of theirs was in flight: they go once it ends, home or not. */
const leaving = new WeakSet<object>()

/**
 * Let go of every held bridge whose organisation this server does not write now (FR-20.4, roomler/lgr#1222): a move
 * froze it here, or it lives on another server. Each is refused with `org_home_elsewhere` and closed (`withdraw`), and
 * tries again: refused, as a registration is (`offHome`), until the organisation is home here again. On the hub's
 * timer, before the heartbeat. Returns the bridges let go, whose presence rows are released.
 *
 * ⚠ Never cut. A command handed to a socket may have reached the device, and is never sent again (#869), and between
 * two commands of a document none is out. A bridge with a command out, or whose device's turn is taken, is taken out of
 * the routing at once, so nothing new reaches it, and goes on the first tick after that has ended. Its check and its
 * withdrawal run with no await between them.
 * ⚠ In time: a move's freeze forgets the cached home, and the org leaves no sooner than `DRAIN_AFTER_MS` (20 s) after
 * it, so by the first tick after the freeze (`HEARTBEAT_MS`, 5 s) nothing new reaches a bridge of the org.
 */
export async function letGoOffHome(held: HeldBridge[], hub: HubOfBridges): Promise<Set<HeldBridge>> {
  const away = new Set<string>()
  // On global, while no org has ever moved, none is away: no lookup per org.
  if (await anyOrgAwayFromHome()) {
    for (const orgId of new Set(held.map(h => h.orgId))) if (!(await isHomeHere(orgId))) away.add(orgId)
  }
  const gone = new Set<HeldBridge>()
  for (const h of held) {
    if ((!away.has(h.orgId) && !leaving.has(h.key)) || !hub.holds(h)) continue
    const said = { orgId: h.orgId, deviceNumber: h.deviceNumber }
    if (hub.commandOut(h) || (!!h.deviceId && deviceTurnTaken(h.deviceId))) {
      if (leaving.has(h.key)) continue
      leaving.add(h.key)
      if (h.deviceId) unregisterPrinter(h.deviceId)
      logger.warn(said, 'Fiscal bridge out of the routing: its organisation is not written here now. It goes once its command has ended')
      continue
    }
    logger.warn(said, 'Fiscal bridge let go: its organisation is not written here now')
    await hub.withdraw(h)
    gone.add(h)
  }
  return gone
}

/**
 * Mark a device online once its bridge is routed. True when the bridge is to be told it is registered, which is
 * whatever the write does, but for a home that left since `offHome` was asked: false, and the caller takes the routing
 * back and answers `OFF_HOME`, so the bridge tries again (#1222).
 *
 * ⚠ The status is advisory: every command a device answers keeps its `lastCommunicationAt`. A failed write is logged,
 * and never leaves a bridge whose printer the hub routes without its answer.
 */
export async function markOnline(deviceId: string, orgId: string, deviceNumber: string): Promise<boolean> {
  try {
    await writeDevice(deviceId, orgId, { status: 'online', lastCommunicationAt: new Date() })
    return true
  } catch (e) {
    if (e instanceof HomeElsewhereError) {
      logger.warn({ deviceNumber, deviceId, orgId, error: e.message }, 'Fiscal bridge refused once routed: its organisation is no longer written here')
      return false
    }
    logger.warn({ deviceNumber, deviceId, orgId, error: (e as Error)?.message }, 'Fiscal bridge registered, but its device could not be marked online')
    return true
  }
}

/** What a device row's write sets, in the repository's own shape. */
type DeviceWrite = Parameters<ReturnType<typeof getRepos>['fiscalDevices']['updateInOrg']>[2]

/** A device row's write from a socket: by its id IN its org (`updateInOrg`), never by the id alone (FR-20.7). */
export function writeDevice(deviceId: string, orgId: string, data: DeviceWrite): Promise<unknown> {
  return getRepos().fiscalDevices.updateInOrg(deviceId, orgId, data)
}
