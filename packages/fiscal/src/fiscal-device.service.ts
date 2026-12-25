/**
 * Fiscal device connection manager.
 *
 * Manages active connections to fiscal printers, monitors their status,
 * and routes commands to the correct printer implementation.
 */

import type { IFiscalPrinter, FiscalConnectionConfig, FiscalDeviceStatus } from './types.js'
import { DatecsFiscalPrinter } from './datecs.js'
import { EltradeFiscalPrinter } from './eltrade.js'
import { IslTcpTransport } from './isl-tcp.js'
import { tracked } from './in-flight.js'
import { outsideRequest } from 'db/home/request-context'
import { PRINTING_COMMANDS, deviceTurn, heldNow, outsideTurns, runStoodStill } from './device-turn.js'
import { watchReceipt } from './receipt-left.js'
import { noteAnswered } from './device-reach.js'
import { FiscalNotConnectedError } from './errors.js'
import { resolveFiscalTcpTarget, fiscalTcpPolicy, type FiscalTcpPolicy } from './tcp-target.js'
import { logger } from 'services/logger'
import { nodeRole } from 'config'

/** Active printer connections keyed by fiscal device ID */
const activeConnections = new Map<string, IFiscalPrinter>()

/**
 * #869: when this process last LOST each device's bridge (its socket closed and nobody took the device over), and the
 * requests waiting for a printer to be registered again. A deliberate stop (a revocation, a takeover) is no loss, and
 * nothing waits for it. A registration clears the stamp and wakes the waiters.
 */
const lostAt = new Map<string, number>()
const waiters = new Map<string, Set<() => void>>()

/** FR-9.12 (#1349): told each time this process comes to hold a device (a TCP connect, a bridge registered). */
const heldListeners = new Set<(deviceId: string) => void>()
export function onDeviceHeld(fn: (deviceId: string) => void): () => void {
  heldListeners.add(fn)
  return () => { heldListeners.delete(fn) }
}

/**
 * #1476: the till whose bridge a printer registered here is: the desktop the bridge's token names, and its org. Kept by
 * the printer object itself, so a printer routed again (#1222) keeps it and one replaced takes it away with it. A
 * browser's bridge, or a device this process opened over TCP, has none.
 */
export interface PrinterHolder { orgId: string; desktopId: string }
const holders = new WeakMap<IFiscalPrinter, PrinterHolder>()

/**
 * #1476: told of every command a device ANSWERED (fulfilled, `tracked`'s `onAnswered`) through a printer a till's bridge
 * registered here, with that till: what the turn reads as a printer that answered under the version a till runs
 * (`till-turn-proof.service.ts#provePrinterByDevice`). Synchronous and best effort: a listener never turns an answer into an
 * error, and never delays it.
 */
export type DeviceAnswered = (deviceId: string, holder: PrinterHolder, method: string, result: unknown) => void
const answeredListeners = new Set<DeviceAnswered>()
export function onDesktopDeviceAnswered(fn: DeviceAnswered): () => void {
  answeredListeners.add(fn)
  return () => { answeredListeners.delete(fn) }
}

function heardFromHolder(deviceId: string, printer: IFiscalPrinter, method: string, result: unknown): void {
  const holder = holders.get(printer)
  if (!holder) return
  for (const fn of answeredListeners) {
    try { fn(deviceId, holder, method, result) } catch { /* a listener never stops an answer */ }
  }
}

function setActive(deviceId: string, printer: IFiscalPrinter): void {
  activeConnections.set(deviceId, printer)
  lostAt.delete(deviceId)
  for (const fn of heldListeners) {
    try { fn(deviceId) } catch { /* a listener never stops the device being held */ }
  }
  const waiting = waiters.get(deviceId)
  if (!waiting) return
  waiters.delete(deviceId)
  for (const wake of waiting) wake()
}

/**
 * Create a fiscal printer instance based on manufacturer.
 */
export function createPrinter(
  manufacturer: string,
  config: FiscalConnectionConfig,
  deviceId: string,
): IFiscalPrinter {
  switch (manufacturer) {
    case 'datecs':
    case 'tremol':
    case 'daisy':
      // Tremol and Daisy use the same Bulgarian fiscal protocol as Datecs
      // (STX/LEN/SEQ/CMD/DATA/BCC/ETX frame format, same command set)
      return new DatecsFiscalPrinter(config, deviceId)
    case 'eltrade': {
      if (config.type === 'tcp' && config.tcp) {
        const transport = new IslTcpTransport(config.tcp.ip, config.tcp.port)
        return new EltradeFiscalPrinter(
          { exchange: transport.exchange, open: () => transport.open(), close: () => transport.close() },
          deviceId,
        )
      }
      throw new Error(
        `Eltrade over '${config.type}' is not opened by the server. Use connection type 'browser' `
        + `(connect from the CS Terminal or the Devices page) or 'tcp' through the serial-to-TCP bridge.`,
      )
    }
    case 'incotex':
      // Incotex has minor protocol differences — needs separate driver
      throw new Error(`Manufacturer 'incotex' not yet implemented.`)
    default:
      throw new Error(`Unknown fiscal printer manufacturer: ${manufacturer}`)
  }
}

/**
 * Connect to a fiscal device and register it as active.
 *
 * A TCP device is connected to the address `resolveFiscalTcpTarget` returns, never to the stored
 * host as typed: that host comes from a user, and this is the one place the server opens a socket
 * for it. A refused target throws `FiscalTargetError` before anything connects.
 */
export async function connectDevice(
  deviceId: string,
  manufacturer: string,
  config: FiscalConnectionConfig,
  opts: { tcpPolicy?: FiscalTcpPolicy } = {},
): Promise<IFiscalPrinter> {
  if (config.tcp) {
    const ip = await resolveFiscalTcpTarget(config.tcp.ip, opts.tcpPolicy ?? fiscalTcpPolicy(nodeRole()))
    config = { ...config, tcp: { ...config.tcp, ip } }
  }

  // Disconnect existing connection if any
  if (activeConnections.has(deviceId)) {
    await disconnectDevice(deviceId)
  }

  const printer = createPrinter(manufacturer, config, deviceId)
  await printer.connect()
  setActive(deviceId, printer)
  void askMemoryNumber(deviceId)

  logger.info({ deviceId, manufacturer }, 'Fiscal device connected and registered')
  return printer
}

/**
 * Disconnect a fiscal device.
 */
export async function disconnectDevice(deviceId: string): Promise<void> {
  const printer = activeConnections.get(deviceId)
  if (printer) {
    try {
      await printer.disconnect()
    } catch (e: any) {
      logger.warn({ deviceId, error: e.message }, 'Error disconnecting fiscal device')
    }
    activeConnections.delete(deviceId)
  }
}

/** One counted view per printer, so two `getPrinter()` calls hand out the same object. */
const trackedPrinters = new WeakMap<IFiscalPrinter, IFiscalPrinter>()

/**
 * Get an active fiscal printer connection.
 * Throws if the device is not connected.
 *
 * Each command given to it counts as in flight while it runs (`in-flight.ts`), so the API's
 * graceful stop waits for it (FR-20.23), and each one that prints a document takes the device's
 * turn (`device-turn.ts`), so it never lands inside another document.
 */
export function getPrinter(deviceId: string): IFiscalPrinter {
  const printer = activeConnections.get(deviceId)
  if (!printer) {
    throw new FiscalNotConnectedError(deviceId)
  }
  let view = trackedPrinters.get(printer)
  if (!view) {
    // Each answer is the device reached (FR-20.49): what the two-hour rule reads. #1476: and, through a till's bridge,
    // a printer that answered on that till (`onDesktopDeviceAnswered`).
    view = tracked(
      printer,
      (method, result) => {
        noteAnswered(deviceId, method, result)
        heardFromHolder(deviceId, printer, method, result)
        askIfUnknown(deviceId, printer, method, result)
      },
      // #1286: each command's outcome says whether a receipt may be left open on the device (`receipt-left.ts`).
      (method, run) => watchReceipt(deviceId, method, PRINTING_COMMANDS.has(method) ? deviceTurn(deviceId, async () => run()) : run()),
    )
    trackedPrinters.set(printer, view)
  }
  return view
}

/** #1650: the printers that answer and do not say their memory's number: not asked after each command. Asked again as below. */
const saysNone = new WeakSet<IFiscalPrinter>()
/** The devices whose question waits for its turn already. */
const asking = new Set<string>()

/**
 * #1650: asks a device for the number of its fiscal memory, which its driver keeps while the device answers
 * (`IFiscalPrinter.fiscalMemoryNumber`) and every fiscal receipt takes. True when it was asked and it answered.
 *
 * ⚠ In a turn of its own, never as part of a document: a sale sends the device what it always sent, and the drivers with no
 * queue of their own (Datecs, Tremol) never get two commands at once. Outside the request too, which it may outlive. Asked as the device connects; once it answers again
 * after a command that failed (`askIfUnknown`); every 6 hours (`time-sync.service.ts`) and by the device's page, for a
 * memory replaced while the connection stood. Never throws: a device that does not say it still sells.
 */
export async function askMemoryNumber(deviceId: string, opts: { waitMs?: number; unlessKnown?: boolean; held?: ReturnType<typeof heldNow> } = {}): Promise<boolean> {
  if (!activeConnections.get(deviceId)?.readFiscalMemoryNumber) return false
  try {
    return await outsideRequest(() => outsideTurns(() => deviceTurn(deviceId, async () => {
      const printer = activeConnections.get(deviceId)
      if (!printer?.readFiscalMemoryNumber || (opts.unlessKnown && printer.fiscalMemoryNumber)) return false
      // ⚠ Behind a run that stood still, another till may be printing on the device by now (#1626).
      if (await runStoodStill()) return false
      if (opts.unlessKnown) saysNone.add(printer) // whatever comes of it: it was answering a moment ago
      else saysNone.delete(printer)
      if (await getPrinter(deviceId).readFiscalMemoryNumber!()) saysNone.delete(printer)
      return true
    }, { printsNothing: true, waitMs: opts.waitMs, held: opts.held })))
  } catch (e: any) {
    logger.info({ deviceId, error: e?.message }, 'The fiscal device did not say the number of its fiscal memory')
    return false
  }
}

/** #1650: a device that answers, and whose memory's number is not known, is asked for it once: after the document it answered. */
function askIfUnknown(deviceId: string, printer: IFiscalPrinter, method: string, result: unknown): void {
  if (printer.fiscalMemoryNumber || method === 'readFiscalMemoryNumber' || saysNone.has(printer) || asking.has(deviceId)) return
  if (method === 'getStatus' && (result as { connected?: boolean } | undefined)?.connected === false) return
  asking.add(deviceId)
  void askMemoryNumber(deviceId, { unlessKnown: true, held: heldNow() }).finally(() => asking.delete(deviceId))
}

/** A device busy for longer is asked by the next refresh: one long report does not hold the others up. */
const REFRESH_WAIT_MS = 30_000

/** #1650: every device this process holds, asked again: its memory, or the device itself, may have been replaced on a connection that stood. */
export async function refreshMemoryNumbers(leaveTheRest: () => boolean): Promise<void> {
  for (const deviceId of getActiveDeviceIds()) {
    if (leaveTheRest()) return
    await askMemoryNumber(deviceId, { waitMs: REFRESH_WAIT_MS })
  }
}

/**
 * Check if a fiscal device is connected.
 */
export function isDeviceConnected(deviceId: string): boolean {
  return activeConnections.has(deviceId)
}

/**
 * What the device said of itself in the status every answer carries (FR-23): `false` is what makes a
 * receipt print as text. Undefined when this process holds no answer from it. No command is sent.
 */
export function lastFiscalized(deviceId: string): boolean | undefined {
  return (activeConnections.get(deviceId) as { lastStatus?: { fiscalized?: boolean } | null } | undefined)?.lastStatus?.fiscalized
}

/**
 * Get status of a connected fiscal device (the Devices page's status read, `GET …/fiscal/device/:id/status`).
 *
 * #1476 mend 1 (ruling 2): read through the counted view (`getPrinter`), as every other command, so its answer is the
 * device reached (`noteAnswered`) and, through a till's own bridge, a printer that answered on that till
 * (`onDesktopDeviceAnswered`): an admin's status press after a till's `started` proves the printer under its version, by
 * the same rule (`healthyAnswer`: `connected`, no `errors`). It used to read the printer itself and prove nothing.
 */
export async function getDeviceStatus(deviceId: string): Promise<FiscalDeviceStatus> {
  if (!activeConnections.has(deviceId)) {
    return {
      connected: false,
      paperPresent: false,
      fiscalMemoryOk: false,
      errors: ['Device not connected'],
    }
  }
  return getPrinter(deviceId).getStatus()
}

/**
 * #1650: the status as the device's page shows it, with the memory's number asked for anew. ⚠ Not in line behind a
 * document: while one prints, a status read still answers, with the number the device said last.
 */
export async function getDeviceStatusAnew(deviceId: string): Promise<FiscalDeviceStatus> {
  const status = await getDeviceStatus(deviceId)
  if (!status.connected || !(await askMemoryNumber(deviceId, { waitMs: 0 }))) return status
  return { ...status, fiscalMemoryNumber: activeConnections.get(deviceId)?.fiscalMemoryNumber }
}

/**
 * Get all active device IDs.
 */
export function getActiveDeviceIds(): string[] {
  return [...activeConnections.keys()]
}

/**
 * Register an externally-created printer (e.g., WebSocketFiscalPrinter from browser bridge).
 * Unlike connectDevice(), this does NOT call printer.connect() — the caller manages the connection.
 *
 * `holder` (#1476): the till whose bridge this is (its desktop token's), for a desktop's bridge only.
 */
export function registerPrinter(deviceId: string, printer: IFiscalPrinter, holder?: PrinterHolder): void {
  if (holder) holders.set(printer, holder)
  setActive(deviceId, printer)
  logger.info({ deviceId }, 'Fiscal printer registered (external)')
}

/**
 * Unregister a printer without calling disconnect() (for browser bridge teardown).
 *
 * `lost`: its bridge went away by itself (#869), so a request for the device may wait a few seconds for it to come
 * back (`bridge-hold.ts`). Not for a deliberate stop.
 *
 * Returns the printer it took out, if any: a bridge the hub took out of the routing is routed again with it (#1222).
 */
export function unregisterPrinter(deviceId: string, opts: { lost?: boolean } = {}): IFiscalPrinter | undefined {
  const printer = activeConnections.get(deviceId)
  activeConnections.delete(deviceId)
  if (opts.lost) lostAt.set(deviceId, Date.now())
  logger.info({ deviceId, ...(opts.lost ? { lost: true } : {}) }, 'Fiscal printer unregistered')
  return printer
}

/** #869: when this process last lost the device's bridge (ms since the epoch); undefined when it has not, or it came back. */
export function lostHereAt(deviceId: string): number | undefined {
  return lostAt.get(deviceId)
}

/**
 * #869: true as soon as a printer is registered for the device (at once when one already is), false once `ms` have
 * passed without one.
 */
export function printerRegistered(deviceId: string, ms: number): Promise<boolean> {
  if (activeConnections.has(deviceId)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let waiting = waiters.get(deviceId)
    if (!waiting) waiters.set(deviceId, (waiting = new Set()))
    const wake = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      const set = waiters.get(deviceId)
      set?.delete(wake)
      if (set && !set.size) waiters.delete(deviceId)
      resolve(activeConnections.has(deviceId))
    }, Math.max(0, ms))
    waiting.add(wake)
  })
}

/**
 * Disconnect all devices (for graceful shutdown).
 */
export async function disconnectAll(): Promise<void> {
  const ids = [...activeConnections.keys()]
  await Promise.allSettled(ids.map(id => disconnectDevice(id)))
  logger.info({ count: ids.length }, 'All fiscal devices disconnected')
}

/**
 * Build a FiscalConnectionConfig from the DB model's connectionParams.
 */
export function buildConnectionConfig(
  connectionType: string,
  params: { port?: string; baudRate?: number; ip?: string; tcpPort?: number; usbPath?: string },
): FiscalConnectionConfig {
  const config: FiscalConnectionConfig = { type: connectionType as any }

  switch (connectionType) {
    case 'serial':
      config.serial = {
        port: params.port || '/dev/ttyUSB0',
        baudRate: params.baudRate || 115200,
      }
      break
    case 'tcp':
      config.tcp = {
        // A TCP device always names its host; there is no default.
        ip: params.ip || '',
        port: params.tcpPort || 4999,
      }
      break
    case 'usb':
      config.usb = {
        path: params.usbPath || '/dev/usb/lp0',
      }
      break
    case 'browser':
      // Browser connections are managed via WebSocket bridge, no params needed
      break
  }

  return config
}
