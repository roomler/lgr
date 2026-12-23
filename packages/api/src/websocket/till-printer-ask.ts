import { deviceTurn, deviceTurnTaken } from 'fiscal/device-turn'
import { getDeviceStatus, type PrinterHolder } from 'fiscal/fiscal-device.service'
import { fiscalInFlight } from 'fiscal/in-flight'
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
  if (!held() || deviceTurnTaken(deviceId) || fiscalInFlight() > 0) return 'later'
  await countWork('timer', 'printer-ask', () => deviceTurn(deviceId, () => getDeviceStatus(deviceId), { printsNothing: true, noOpener: true }))
  return 'asked'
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
