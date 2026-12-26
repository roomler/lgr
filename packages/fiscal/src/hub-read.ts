import { AsyncLocalStorage } from 'node:async_hooks'
import { deviceTurn, deviceTurnTaken, pageYesHolds, yesPartHolds } from './device-turn.js'
import type { FiscalDeviceStatus, IFiscalPrinter, StatusPart } from './types.js'

/**
 * FR-20.128 (B57): what the hub asks of a fiscal device by itself: the mark each such command carries to the till (`hubMarks`),
 * and the status it reads for itself after a bridge registered (`readForHub`, from `api/websocket/till-printer-ask.ts`).
 */
const asking = new AsyncLocalStorage<'probe' | 'document'>()

/**
 * What the command sent now says of who asked for it: nothing where a person did, `probe: true` where the hub sends it by itself
 * (the contract's rules 8 and 10), and `prints: true` beside it where it belongs to a document (rule 14). That one is the till's
 * use, like every document's, so no install and no way back begins within an automatic Z or right after it.
 * ⚠ A till is sent back to the version before only for commands WITHOUT `probe` that its printer left unanswered, so one the hub
 * sends by itself and does not mark sends a till back for a printer that is switched off, and one that a person pressed and that
 * is marked hides a printer that fails.
 */
export function hubMarks(): { probe?: true; prints?: true } {
  const its = asking.getStore()
  return its === undefined ? {} : its === 'document' ? { probe: true, prints: true } : { probe: true }
}

/**
 * Runs what the hub began by itself on a device: a timer's or a scheduler's, and that is no document (the clocks, the
 * memory's number). A document of its own goes through `documentOfTheHub`, its read of a status through `readForHub`. ⚠ Never around
 * what a person's request does, the owed Z that goes first in its turn among it.
 */
export const byTheHubItself = <T>(run: () => T): T => asking.run('probe', run)

/** A document no person asked for: a forgotten session's close with its Z, an owed Z once its device is back. */
export const documentOfTheHub = <T>(run: () => T): T => asking.run('document', run)

/** A document came between two commands of the hub's read, or a yes to an update or a page's reload, and goes first. Nothing is said of the device by it. */
export class HubReadGaveWay extends Error {
  constructor() {
    super('The fiscal device is wanted for something else: the status is read later')
    this.name = 'HubReadGaveWay'
  }
}

/** What is behind the part that has just ended has its turn by now, or has queued for one. */
const nextInLine = () => new Promise<void>(resolve => { setImmediate(resolve) })

/**
 * Read the device's status for the hub, through the counted printer (`getPrinter`) and in the device's turn. The caller has just
 * seen that nothing runs on the device or waits for it.
 *
 * A driver whose status is several commands (`statusInParts`, the Eltrade's) takes a turn for each, and between two of them the
 * read gives way to whoever waits, and to a yes given there (`HubReadGaveWay`; the caller reads again later). ⚠ A command of it is never cut short, and its
 * answer is handed to nobody else: a document that waited behind it asks for itself.
 */
export async function readForHub(deviceId: string, printer: IFiscalPrinter): Promise<FiscalDeviceStatus> {
  const turn = <T>(run: () => Promise<T>) => deviceTurn(deviceId, run, { printsNothing: true })
  let first = true
  let gaveWay = false
  const part: StatusPart = async run => {
    if (!first) {
      await nextInLine()
      gaveWay ||= deviceTurnTaken(deviceId) || yesPartHolds(deviceId) || !!pageYesHolds(deviceId)
      if (gaveWay) throw new HubReadGaveWay()
    }
    first = false
    return turn(run)
  }
  return byTheHubItself(async () => {
    if (printer.statusInParts !== true) return turn(() => printer.getStatus())
    const status = await printer.getStatus(part)
    if (gaveWay) throw new HubReadGaveWay()
    return status
  })
}
