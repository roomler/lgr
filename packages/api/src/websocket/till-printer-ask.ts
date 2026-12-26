import { answersStatus } from 'fiscal/device-reach'
import { anyOnItsWay, deviceTurnTaken } from 'fiscal/device-turn'
import { getPrinter, isDeviceConnected, type PrinterHolder } from 'fiscal/fiscal-device.service'
import { HubReadGaveWay, readForHub } from 'fiscal/hub-read'
import { fiscalInFlight } from 'fiscal/in-flight'
import type { FiscalDeviceStatus } from 'fiscal/types'
import { countWork } from 'services/background/work-in-flight'
import { printerAsk } from 'services/biz/desktop/till-turn-proof.service'
import { logger } from 'services/logger'
import { schedulersPaused } from 'services/scheduler/registry'
import { isStopping } from '../front/graceful-stop.js'

/**
 * #1526 (2): after an update the hub asks the till's device for its status itself, so that the next device till does not
 * wait (`printer_unproven`) until somebody sells on this one. A status read and nothing else: its answer proves the
 * printer by #1476's own listener (`installPrinterProof`).
 *
 * Set going by the registration of a till's bridge, in the process that holds it: an update restarts the shell, so its
 * bridge always registers again, before or after the shell's `started` (which may reach another process). It asks only
 * once the rollout's record says that till runs the version it took, and no printer is proven under it yet.
 */
export const ASK_EVERY_MS = 3_000
/** The first go: long enough for `started` and for a printer that comes back with its till. */
export const ASK_FOR_MS = 2 * 60_000
/**
 * After it, looked at once a minute, and asked only while a till waits for this very answer: a printer switched on later
 * still lifts the hold by itself. ⚠ Never without a waiting till: a command counts as the till in use for ten minutes
 * in the shell (`BUSY_WINDOW_SECS`), and would put off that till's own next update.
 */
export const LOOK_EVERY_MS = 60_000

/** One look. `over`: nothing is left to ask for; `ask`: the status was read; `later`: not now. */
export async function askPrinterOnce(orgId: string, desktopId: string, deviceId: string, first: boolean, held: () => boolean): Promise<'over' | 'asked' | 'later'> {
  const want = await printerAsk(orgId, desktopId, deviceId)
  if (want === 'proven') return 'over'
  if (want === 'not_updated') return first ? 'later' : 'over'
  if (!first && want !== 'waited') return 'later'
  // The process stops: it waits for what is in flight (`fiscalInFlight`), so nothing new is begun, and nothing is left to ask.
  if (isStopping()) return 'over'
  // #1283: nor while the schedulers are paused for a handover. Looked at again as ever: after it, or by the next process.
  if (schedulersPaused()) return 'later'
  // ⚠ Never while a sale or another fiscal command runs: neither beside one, nor in line behind one. Nothing is awaited
  // between this look and taking the device's turn; a sale that comes meanwhile takes its turn after the one read.
  if (!held() || !free(deviceId) || fiscalInFlight() > 0) return 'later'
  return await readNow(deviceId) ? 'asked' : 'later'
}

/** Whether nothing prints on the device here, waits to, or is about to (a document its door let through). */
const free = (deviceId: string) => isDeviceConnected(deviceId) && !deviceTurnTaken(deviceId) && !anyOnItsWay(deviceId)

/** When each device was last read by the hub here, and whether it answered: a till's two askers do not ask side by side. */
const lastRead = new Map<string, { ended: number; answered: boolean }>()

/** The one read of both askers: the device's status, in its turn, counted (`readForHub`). Null when it gave way to a document. */
async function readNow(deviceId: string): Promise<FiscalDeviceStatus | null> {
  try {
    const status = await countWork('timer', 'printer-ask', () => readForHub(deviceId, getPrinter(deviceId)))
    lastRead.set(deviceId, { ended: performance.now(), answered: status.connected })
    return status
  } catch (e) {
    if (e instanceof HubReadGaveWay) return null
    throw e
  }
}

/** For a till's bridge only (a browser's names no holder). Ask for as long as `held` says that this very bridge holds the device here. Never throws, never awaited. */
export function askPrinterAfterUpdate(holder: PrinterHolder | undefined, deviceId: string, held: () => boolean): void {
  if (!holder) return
  const { orgId, desktopId } = holder
  const began = performance.now()
  const next = () => {
    const first = performance.now() - began < ASK_FOR_MS
    setTimeout(() => { void look(first) }, first ? ASK_EVERY_MS : LOOK_EVERY_MS).unref()
  }
  const look = async (first: boolean) => {
    if (!held()) return
    try {
      if (await askPrinterOnce(orgId, desktopId, deviceId, first, held) === 'over') return
    } catch (e) {
      logger.debug({ err: e, deviceId, desktopId }, 'The turn: a till\'s printer could not be asked after its update; asked again')
    }
    next()
  }
  next()
}

/**
 * FR-20.128 (B57): every device is asked for its status after every registration of its bridge, by whoever holds it: what the
 * check of an update reads in the till's shell (its command was carried and answered), and what an Eltrade's page shows.
 *
 * One answered read ends it. Unanswered, a browser's is over; a till's is asked again inside the {@link SHELL_CHECKS_MS} its
 * shell checks in, a printer that starts slowly among them, and each rest is twice the one before and never shorter than
 * the time the read held the device.
 */
export const SHELL_CHECKS_MS = 3 * 60_000
/** How soon a device that was busy, or a hub that was paused, is looked at again. */
const LOOK_AGAIN_MS = 1_000
/** An unanswered read as short as this held nobody up: the port was shut, or the till refused it (it updates). */
const HELD_NOBODY_MS = 2_000

export interface Registered {
  deviceId: string
  /** The device's row, as the registration read it. */
  device: { manufacturer?: string; statusAnsweredAt?: Date | null }
  /** The till whose bridge it is; a browser's is none. */
  till: PrinterHolder | undefined
  /** Whether that bridge still holds the device here, and whether a command of anybody's is out on it. */
  held: () => boolean
  commandOut: () => boolean
  /** Told of each read, answered or not. */
  onRead?: (status: FiscalDeviceStatus) => Promise<unknown>
}

/**
 * Whether the device is asked at all, and asked again. ⚠ A device not known to answer is worse off for every question it
 * ignores: a Datecs, a Daisy or a Tremol holds its line for 30 s then, and a storno or a Z it does print waits behind it. So
 * those are asked only once they have answered a status (a sale's own, the Devices page's), and an Eltrade not known to
 * answer once, as it always was. (After an update {@link askPrinterAfterUpdate} asks whatever is known, as before.)
 */
export function mayAsk(r: Pick<Registered, 'deviceId' | 'device'>, again: boolean): boolean {
  return answersStatus(r.deviceId, r.device) || (!again && r.device.manufacturer === 'eltrade')
}

/** Ask after a registration, and once more after an update ({@link askPrinterAfterUpdate}). Never throws, never awaited. */
export function askAfterRegistration(r: Registered): void {
  const { deviceId, till, held } = r
  askPrinterAfterUpdate(till, deviceId, held)
  const began = performance.now()
  let asked = 0
  let rest = ASK_EVERY_MS
  const again = (ms: number) => { setTimeout(() => { void look() }, ms).unref() }
  const look = async (): Promise<void> => {
    // The process stops: it waits for what is in flight, so nothing new is begun.
    if (!held() || isStopping()) return
    if (asked && performance.now() - began > SHELL_CHECKS_MS) return
    const other = lastRead.get(deviceId)
    if (asked && other?.answered && other.ended > began) return // by the asker after an update
    // ⚠ Nothing is awaited between this look and taking the device's turn. #1597: nor is a read begun in a handover's drain.
    if (schedulersPaused() || !free(deviceId) || r.commandOut()) return again(LOOK_AGAIN_MS)
    const since = other && other.ended > began ? performance.now() - other.ended : Infinity
    if (asked && since < rest) return again(rest - since)
    if (!asked && !mayAsk(r, false)) return
    const sent = performance.now()
    let took: number | undefined
    try {
      const status = await readNow(deviceId)
      if (!status) return again(LOOK_AGAIN_MS)
      took = performance.now() - sent
      asked++
      await r.onRead?.(status)
      if (status.connected) return
    } catch (e) {
      took ??= performance.now() - sent
      asked++
      logger.debug({ err: e, deviceId }, 'A fiscal device could not be asked for its status after its bridge registered')
    }
    if (!till || !(took < HELD_NOBODY_MS || mayAsk(r, true))) return
    again(Math.max(rest, took))
    rest = Math.max(rest * 2, took)
  }
  void look()
}
