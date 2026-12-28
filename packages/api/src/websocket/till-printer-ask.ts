import { PAGE_SHUT_WORDS, REFUSAL_READ_MS, anyOnItsWay, deviceTurnTaken, pageYesHolds, yesPartHolds } from 'fiscal/device-turn'
import { getPrinter, isDeviceConnected, type PrinterHolder } from 'fiscal/fiscal-device.service'
import { HubReadGaveWay, readForHub } from 'fiscal/hub-read'
import { fiscalInFlight } from 'fiscal/in-flight'
import type { FiscalDeviceStatus } from 'fiscal/types'
import { countWork } from 'services/background/work-in-flight'
import { printerAsk } from 'services/biz/desktop/till-turn-proof.service'
import { deviceRefusedBy } from 'services/biz/desktop/till-turn.service'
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

/** Whether nothing prints on the device here, waits to, or is about to (a document its door let through), and no yes given here refuses it. */
const free = (deviceId: string) => isDeviceConnected(deviceId) && !deviceTurnTaken(deviceId) && !anyOnItsWay(deviceId) && !yesPartHolds(deviceId) && !pageYesHolds(deviceId)

/** When each device was last read by the hub here, and whether it answered: a till's two askers do not ask side by side. */
const lastRead = new Map<string, { ended: number; answered: boolean }>()

/** The one read of both askers: the device's status, in its turn, counted (`readForHub`). Null when it gave way. */
async function readNow(deviceId: string): Promise<FiscalDeviceStatus | null> {
  try {
    const status = await countWork('timer', 'printer-ask', () => readForHub(deviceId, getPrinter(deviceId)))
    if (status.errors?.some(e => e.includes(PAGE_SHUT_WORDS))) return null // FR-20.129: the page loads anew: no silence of the device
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
 * FR-20.128 (B57): an Eltrade is asked for its status after every registration of its bridge, by whoever holds it: what the check
 * of an update reads in the till's shell (its command was carried and answered), and what the device's page shows.
 *
 * ⚠ **An Eltrade only** (the contract's rule 15): its answers carry the number of their question. A Tremol, a Datecs and a Daisy
 * are asked nothing by this until #1651: a late answer of theirs was read as the next command's, and a Z the printer refused was
 * booked as printed that way (#1664 drops it, on no real device yet). They hold their line for 30 s over a question they ignore, too.
 *
 * One answered read ends it. Unanswered, a browser's is over; a till's is asked again inside the {@link SHELL_CHECKS_MS} its
 * shell checks in, a printer that starts slowly among them, and each rest is twice the one before and never shorter than
 * the time the read held the device.
 */
export const SHELL_CHECKS_MS = 3 * 60_000
/** How soon a device that was busy, or a hub that was paused, is looked at again. */
const LOOK_AGAIN_MS = 1_000

export interface Registered {
  deviceId: string
  manufacturer: string
  /** The till whose bridge it is; a browser's is none. */
  till: PrinterHolder | undefined
  /** Whether that bridge still holds the device here, and whether a command of anybody's is out on it. */
  held: () => boolean
  commandOut: () => boolean
  /** Told of each read, answered or not. Never throws. */
  onRead: (status: FiscalDeviceStatus) => Promise<unknown>
}

/** Ask after a registration: an updated till's device of any make ({@link askPrinterAfterUpdate}), and an Eltrade. Never throws, never awaited. */
export function askAfterRegistration(r: Registered): void {
  const { deviceId } = r
  askPrinterAfterUpdate(r.till, deviceId, r.held)
  if (r.manufacturer !== 'eltrade' || !isDeviceConnected(deviceId)) return // ⚠ no other make until #1651
  // ⚠ This very driver: an admin who corrects the device's maker puts another one behind the same bridge (`rebindBridgePrinter`).
  const printer = getPrinter(deviceId)
  const over = () => !r.held() || !isDeviceConnected(deviceId) || getPrinter(deviceId) !== printer
  const began = performance.now()
  let asked = false
  let rest = 0
  const again = (ms: number) => { setTimeout(() => { void look() }, ms).unref() }
  const busy = () => schedulersPaused() || !free(deviceId) || r.commandOut()
  const look = async (): Promise<void> => {
    // The process stops: it waits for what is in flight, so nothing new is begun.
    if (over() || isStopping()) return
    if (asked && performance.now() - began > SHELL_CHECKS_MS) return
    const other = lastRead.get(deviceId)
    if (asked && other?.answered && other.ended > began) return // by the asker after an update
    if (busy()) return again(LOOK_AGAIN_MS)
    const since = other && other.ended > began ? performance.now() - other.ended : Infinity
    if (asked && since < rest) return again(rest - since)
    // Nor under a yes that the rollout's record keeps: the till's shell refuses every command then. Not known: not asked.
    const yes = await deviceRefusedBy(deviceId, Date.now(), REFUSAL_READ_MS).catch((e: unknown) => {
      logger.debug({ err: e, deviceId }, 'Whether an update refuses a fiscal device could not be read: its status is asked later')
      return 'unread'
    })
    if (yes) return again(ASK_EVERY_MS)
    // ⚠ Looked at anew, and nothing awaited between here and taking the device's turn. #1597: nor is a read begun in a handover's drain.
    if (over() || isStopping()) return
    if (busy()) return again(LOOK_AGAIN_MS)
    const sent = performance.now()
    const status = await readNow(deviceId).catch((e: unknown) => {
      logger.debug({ err: e, deviceId }, 'A fiscal device could not be asked for its status after its bridge registered')
      return undefined
    })
    if (status === null) return again(LOOK_AGAIN_MS)
    asked = true
    rest = Math.max(rest * 2, performance.now() - sent, ASK_EVERY_MS)
    if (status) await r.onRead(status)
    if (r.till && !status?.connected) again(rest)
  }
  void look()
}
