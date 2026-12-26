import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import type { FiscalDeviceStatus, IFiscalPrinter, FiscalExchangeOptions } from 'fiscal/types'
import { anyOnItsWay, deviceTurnTaken } from 'fiscal/device-turn'
import { isDeviceConnected, registerPrinter, unregisterPrinter, type PrinterHolder } from 'fiscal/fiscal-device.service'
import { Desktop } from 'db/models'
import { carriesNow } from 'services/biz/desktop/till-bridges.service'
import { claimPresence, releasePresence, samePrincipal, type FiscalHolder, type LostReason } from 'services/biz/fiscal-presence.service'
import { HomeElsewhereError, anyOrgAwayFromHome, homeOf, isHomeHere } from 'db/home/home'
import { getRepos } from 'services/context'
import { RoleCheckUnavailableError, attachAccess } from 'services/biz/access/live'
import { can, type AccessCaller } from 'services/biz/access/evaluate'
import { logger } from 'services/logger'
import { podAddr } from '../tunnel/pod.js'

/**
 * What a fiscal bridge's registration does with its device, beside the socket itself (`fiscal-bridge.ts`): the driver
 * it builds, whether this server serves the device at all, and since when no longer (`letGoNotOurs`), and the device
 * row's status.
 */

/**
 * Why this session's role bridges no fiscal device, or null when it does (`till.sell`). Attaches its grant. ⚠ #1628: a
 * role that could not be read is not "no permission", after which the page's bridge does not try again.
 */
export async function bridgeRoleRefusal(session: { id: string; orgId: string } & AccessCaller): Promise<BridgeRefusal | null> {
  await attachAccess(session)
  try {
    if (session.access && can(session, 'till.sell')) return null
  } catch (e) {
    if (!(e instanceof RoleCheckUnavailableError)) throw e
    return { message: e.message, code: e.code }
  }
  return { message: 'You do not have permission to connect a fiscal device.', code: 'forbidden' }
}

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

/** The device is bound to another till (`connectionParams.bridgeDesktopId`). Final for a till's bridge: `bridge.rs#is_fatal`. */
export const NOT_ASSIGNED: BridgeRefusal = {
  message: 'This fiscal device is not assigned to this desktop.',
  code: 'device_not_assigned',
}

/**
 * #1287: the device is not among those an admin assigned to the till: taken off it, since a shell bridges only what it was
 * assigned at its start. ⚠ Never `device_not_assigned`: every shell ends the device's thread on that for good, and a device
 * given back stayed without its printer until LGR Desktop was started again. A code a shell does not know is tried again
 * (`bridge.rs#is_fatal`), after 2, 4, 8, 16 and 32 s and then once a minute, until the device is given back.
 */
export const TAKEN_OFF: BridgeRefusal = {
  message: 'This fiscal device was taken off this desktop. The bridge will try again.',
  code: 'device_taken_off',
}

/** What a till's bridge is refused a device for (FR-14.26), or null: it is not in the till's assignment, or an admin bound it to another till. */
export function refusalFor(till: { desktopId: string; deviceIds: string[] }, device: { _id: unknown; connectionParams?: { bridgeDesktopId?: unknown } }): BridgeRefusal | null {
  if (!till.deviceIds.includes(String(device._id))) return TAKEN_OFF
  // ⚠ A narrowing, never a widening: it lets no till bridge a device that is not assigned to it. A shop with one till
  // leaves it unset; one with two tills on a counter pins the device, so a reinstall of the wrong machine cannot claim it.
  const pinned = device.connectionParams?.bridgeDesktopId
  return !pinned || String(pinned) === till.desktopId ? null : NOT_ASSIGNED
}

/**
 * The devices taken off a till whose bridge has been told so here. It asks again once a minute until its shell is started
 * anew, some 1 440 times a day, so the log says it once: at the let go, or at the first refusal. Until it registers.
 */
const toldOff = new Set<string>()
const offKey = (till: PrinterHolder, deviceId: string) => `${till.desktopId}:${deviceId}`

/** Say in the log that a till was refused a device taken off it, the first time only. */
export function sayTakenOff(till: PrinterHolder | undefined, deviceId: string, deviceNumber: string): void {
  if (!till || toldOff.has(offKey(till, deviceId))) return
  toldOff.add(offKey(till, deviceId))
  logger.warn({ ...till, deviceId, deviceNumber }, 'Fiscal bridge refused: its device was taken off this till. It tries again each minute, and that is not logged')
}

/** Close a socket without letting a dead one throw out of the caller. */
export function closeSocket(ws: any, reason: string): void {
  try {
    ws.close(4401, reason)
  } catch {
    try { ws.close() } catch { /* already gone */ }
  }
}

/**
 * A registration that failed on this server's side (a read that did not answer): no final refusal either. #1222: a
 * rejection after the socket was authenticated left it authenticated, routing nothing and never answered.
 */
export const TRY_AGAIN: BridgeRefusal = {
  message: 'The server could not register this bridge just now. The bridge will try again.',
  code: 'registration_failed',
}

/**
 * A desktop's refusal while its organisation is not written here, whose row is missing (#1222): a move's import
 * replaces the organisation's copy here, its desktops' rows with it (`take-over.service.ts`, `replaceOldCopy`), and a
 * till that comes in between finds none. `OFF_HOME`, which it tries again, never `desktop_revoked`, final for a till:
 * it deletes its key, and an admin must enrol it again. Asked by the bridge's registration and by the desktop socket,
 * at its sign in and at its heartbeat (`desktop.ts`). A row that says revoked is revoked, and a missing row where the
 * organisation is written is gone: null for both.
 *
 * ⚠ The row is read once, after the home, and a row active now is tried again, here or not: the import may put it
 * back between the caller's read and this one, and the org may be home again by then. Before, a row found again was
 * taken as revoked, and a till whose heartbeat fell in that moment deleted its key.
 */
export async function goneWhileAway(claims: { desktopId: string; orgId: string }, e: unknown): Promise<BridgeRefusal | null> {
  if ((e as { code?: string })?.code !== 'desktop_revoked') return null
  const here = await isHomeHere(claims.orgId)
  const row = await Desktop.findOne({ _id: claims.desktopId, orgId: claims.orgId }, { status: 1 }).lean()
  if (row ? row.status !== 'active' : here) return null
  logger.warn({ ...claims, row: row ? 'active' : 'missing' }, 'Desktop not revoked: its row is active now, or missing while its organisation is not written here')
  return OFF_HOME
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
  /** The till a desktop's bridge is; a browser's is none. */
  holder?: PrinterHolder
  /** Who holds it, as its presence row says: a till or a page. */
  as?: FiscalHolder
}

/** What only the hub knows of a held bridge: whether it is still the registered one, has a command out, and how it goes. */
export interface HubOfBridges {
  /** The routed bridge of a device (#1649). */
  of(deviceId: string): HeldBridge | undefined
  holds(h: HeldBridge): boolean
  commandOut(h: Pick<HeldBridge, 'ws'>): boolean
  withdraw(h: HeldBridge, why: BridgeRefusal): Promise<void>
}

/**
 * Sockets out of the routing already, waiting for what of theirs was in flight. Each keeps the printer it is routed
 * again with if its organisation is home here first, or null for a bridge never told it is registered: that one goes
 * once nothing of it is in flight, home or not, and registers again.
 */
const leaving = new WeakMap<object, IFiscalPrinter | null>()

/**
 * #1287 (B56): the held bridges whose till is not assigned their device any more. Read from the tills' rows on every tick
 * of every process, never from a message: an admin's change reaches the process that holds the bridge whichever one took
 * it, and a lost word loses nothing. A till with no row says nothing here (a move's import, #1222). A revoked one's row counts:
 * left out, its bridge on the way out would be routed again.
 */
async function unassigned(held: HeldBridge[]): Promise<Set<HeldBridge>> {
  const tills = held.filter(h => h.holder && h.deviceId)
  if (!tills.length) return new Set()
  const rows = await Desktop.find({ _id: { $in: [...new Set(tills.map(h => h.holder!.desktopId))] } }, { fiscalDeviceIds: 1 }).lean()
  const carried = new Map(rows.map(r => [String(r._id), new Set((r.fiscalDeviceIds ?? []).map(String))]))
  return new Set(tills.filter(h => carried.get(h.holder!.desktopId)?.has(h.deviceId!) === false))
}

/**
 * Let go of every held bridge whose till is not assigned its device any more (#1287), and of every one
 * whose organisation this server does not write now (FR-20.4, roomler/lgr#1222): a move
 * froze it here, or it lives on another server. Each goes by `letGo`, refused with `device_taken_off` or `org_home_elsewhere` and closed, and
 * tries again: refused, as a registration is (`refusalFor`, `offHome`), until the device is given back or the organisation is home here again. One out of the
 * routing whose organisation is home again first, or whose device is assigned to its till again, is routed again. On the hub's timer, before the heartbeat. Returns
 * the bridges let go, whose presence rows are released.
 *
 * ⚠ In time: a move's freeze forgets the cached home, and the org leaves no sooner than `DRAIN_AFTER_MS` (20 s) after
 * it, so by the first tick after the freeze (`HEARTBEAT_MS`, 5 s) nothing new reaches a bridge of the org.
 * ⚠ Never the tick's end: what fails here (a home that cannot be read) is logged, and the heartbeat of every bridge not
 * let go still runs. Before, one failed read skipped every bridge's heartbeat.
 */
export async function letGoNotOurs(held: HeldBridge[], hub: HubOfBridges): Promise<Set<HeldBridge>> {
  const gone = new Set<HeldBridge>()
  try {
    const away = new Set<string>()
    // On global, while no org has ever moved, none is away: no lookup per org.
    if (await anyOrgAwayFromHome()) {
      for (const orgId of new Set(held.map(h => h.orgId))) if (!(await isHomeHere(orgId))) away.add(orgId)
    }
    const off = await unassigned(held)
    for (const h of held) {
      const why = away.has(h.orgId) ? OFF_HOME : off.has(h) ? TAKEN_OFF : null
      if ((!why && !leaving.has(h.key)) || !hub.holds(h)) continue
      if (!why && routeAgain(h)) continue
      if (await letGo(h, hub, true, why ?? OFF_HOME)) gone.add(h)
    }
  } catch (e) {
    logger.error({ err: e }, 'Fiscal bridges: letting go of those not served here any more failed; the heartbeat goes on')
  }
  return gone
}

/**
 * #1287 (B56): whether a device was taken off the till between its bridge's sign in and its claim of the device: then the
 * claim is released, and the caller routes nothing. Without it the till would hold a device that no yes of its turn
 * names: the yes reads the presence rows (`devicesOfTill`), and this reads the assignment after the claim wrote one, so
 * of the admin's change and the claim the later reader sees the other. A read that fails releases the claim too.
 */
export async function takenOffMeanwhile(till: PrinterHolder | undefined, deviceId: string, deviceNumber: string, release: () => Promise<unknown>): Promise<boolean> {
  if (!till) return false
  let carried = false
  try {
    carried = await carriesNow(till.orgId, till.desktopId, deviceId)
  } finally {
    if (!carried) await release()
  }
  if (carried) toldOff.delete(offKey(till, deviceId))
  else sayTakenOff(till, deviceId, deviceNumber)
  return !carried
}

/**
 * #1641: a held bridge whose presence row is not its own any more. Where the row went (a manual cleanup, a sweep), or an earlier
 * connection of the same till or page put its own in, it is claimed back rather than a working till dropped. Null: nothing is
 * left to do. Else why the bridge goes: `replaced` by a later connection of its own, which is no eviction, or taken by another.
 *
 * ⚠ Only for the bridge that is routed, asked before the claim and after it: one whose socket closed, or whose till came back,
 * meanwhile left a row that nobody would ever let go of, and the till's new connection lost its device to it.
 */
export async function takeBack(h: HeldBridge, lost: LostReason, hub: HubOfBridges): Promise<LostReason | null> {
  if (!hub.holds(h)) return null
  if (!['released', 'replaced'].includes(lost.reason) || !h.deviceId || !h.as) return lost
  const again = await claimPresence({ orgId: h.orgId, deviceNumber: h.deviceNumber, deviceId: h.deviceId }, h.as, { connId: h.connId, podAddr: podAddr() }, { back: true })
  if (!hub.holds(h)) {
    if (again.ok) await releasePresence(h, h.connId)
    return null
  }
  if (again.ok) return null
  return samePrincipal(again.holder, h.as) ? { connId: h.connId, reason: 'replaced' } : { connId: h.connId, reason: 'taken_over', by: again.holder.label }
}

/** A bridge out of the routing whose reason to go is over before its command ended: routed again (#1222). */
function routeAgain(h: HeldBridge): boolean {
  const printer = leaving.get(h.key)
  if (!printer || !h.deviceId) return false
  leaving.delete(h.key)
  if (!isDeviceConnected(h.deviceId)) registerPrinter(h.deviceId, printer) // its till is kept by the printer
  logger.info({ orgId: h.orgId, deviceNumber: h.deviceNumber }, 'Fiscal bridge routed again: it is served here again')
  return true
}

/**
 * The one rule of letting a bridge go (#1222), on the hub's tick and on a registration whose status write the home
 * guard refused: at once when nothing of it is in flight, refused with `why` (`org_home_elsewhere`, `device_taken_off`) and closed; else out of
 * the routing at once, so nothing new reaches it, and let go on the first tick after that has ended. True when it
 * went. `registered`: the bridge was told so, and is routed again if its organisation is home here first.
 *
 * ⚠ A bridge never told it is registered is never routed again. A tick during the registration's status write takes
 * it as told; the registration's own let go, which comes after, clears what that tick kept.
 * ⚠ Never cut. A command handed to a socket may have reached the device, and is never sent again (#869), and between
 * two commands of a document none is out: its device's turn says so. The check and the withdrawal run with no await
 * between them. ⚠ A till closes its socket on any `fiscal:bridge:error`, so a busy bridge is told nothing until then.
 * ⚠ #1287: a device taken off its till stays in the routing while a document a door let through is on its way to it
 * (`documentOnItsWay`): out of it, a sale already written would find no printer. The next look, a tick later, asks again.
 * ⚠ A registration wakes the prints waiting for its device, and one may send its first command before the status
 * write is refused. Before, that refusal closed the bridge at once, under the command.
 */
export async function letGo(h: HeldBridge, hub: HubOfBridges, registered = true, why: BridgeRefusal = OFF_HOME): Promise<boolean> {
  const said = { orgId: h.orgId, deviceNumber: h.deviceNumber, desktopId: h.holder?.desktopId, why: why.code }
  if (why === TAKEN_OFF && h.deviceId && anyOnItsWay(h.deviceId)) return false
  if (hub.holds(h) && (hub.commandOut(h) || (!!h.deviceId && deviceTurnTaken(h.deviceId)))) {
    if (!registered && leaving.has(h.key)) leaving.set(h.key, null)
    if (leaving.has(h.key)) return false
    const printer = h.deviceId ? unregisterPrinter(h.deviceId) : undefined
    leaving.set(h.key, registered ? printer ?? null : null)
    logger.warn(said, 'Fiscal bridge out of the routing. It goes once its command has ended')
    return false
  }
  leaving.delete(h.key)
  logger.warn(said, 'Fiscal bridge let go')
  if (why === TAKEN_OFF && h.holder && h.deviceId) toldOff.add(offKey(h.holder, h.deviceId))
  await hub.withdraw(h, why)
  return true
}

/**
 * Mark a device online once its bridge is routed. True when the bridge is to be told it is registered, which is
 * whatever the write does, but for a home that left since `offHome` was asked: false, and the caller lets the bridge go
 * by the tick's rule (`letGo`), so the bridge tries again (#1222).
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

/**
 * #1520: mark a device whose bridge a stop is about to close as lost now, so that a request on the process after it
 * waits for it (#869, `fiscal/bridge-hold.ts`). While the bridge is still held the mark says nothing: a hold looks for
 * a holder first. A write that fails is logged and never holds up the stop.
 */
export async function markLost(deviceId: string, orgId: string, deviceNumber: string): Promise<void> {
  try {
    await writeDevice(deviceId, orgId, { bridgeLostAt: new Date() })
  } catch (e) {
    logger.warn({ deviceNumber, deviceId, orgId, error: (e as Error)?.message }, 'Fiscal bridge: its device could not be marked lost before the stop')
  }
}

/** What a device row's write sets, in the repository's own shape. */
type DeviceWrite = Parameters<ReturnType<typeof getRepos>['fiscalDevices']['updateInOrg']>[2]

/** A device row's write from a socket: by its id IN its org (`updateInOrg`), never by the id alone (FR-20.7). */
export function writeDevice(deviceId: string, orgId: string, data: DeviceWrite): Promise<unknown> {
  return getRepos().fiscalDevices.updateInOrg(deviceId, orgId, data)
}

/**
 * Tell a page what its device said of itself in the hub's read after the registration, and keep its firmware version: what
 * the port is, and whether it listens, before the first sale. Everything here is advisory: a failure is logged, never
 * thrown. `holds`: whether the socket is still the device's registered bridge, which alone is told.
 *
 * ⚠ An Eltrade's only: the "serial number" of a Datecs is just the first field of its answer, and would read as another
 * device on the port (`serialMismatch`).
 */
export async function tellBridgeDevice(ws: any, device: any, status: FiscalDeviceStatus, holds: () => boolean): Promise<void> {
  const deviceNumber = String(device.deviceNumber)
  try {
    const serial = status.serialNumber?.toUpperCase()
    const info = {
      type: 'fiscal:bridge:info',
      deviceNumber,
      responding: status.connected,
      device: {
        model: status.model,
        serialNumber: status.serialNumber,
        fiscalMemoryNumber: status.fiscalMemoryNumber,
        firmwareVersion: status.firmwareVersion,
        fiscalized: status.fiscalized,
        paperPresent: status.paperPresent,
        serialMismatch: !!serial && serial !== deviceNumber.toUpperCase(),
        errors: status.errors || [],
        warnings: status.warnings || [],
      },
    }
    if (holds()) ws.send(JSON.stringify(info))
    if (status.connected) {
      await writeDevice(String(device._id), String(device.orgId), { lastCommunicationAt: new Date(), ...(status.firmwareVersion ? { firmwareVersion: status.firmwareVersion } : {}) })
    }
    logger.info({ deviceNumber, ...info.device, responding: status.connected }, 'Fiscal bridge device probed')
  } catch (e: any) {
    logger.warn({ deviceNumber, error: e?.message }, 'What the fiscal device said of itself could not be told to its page, or kept')
  }
}
