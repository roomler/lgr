import { AsyncLocalStorage } from 'node:async_hooks'
import { deviceTurn, deviceTurnTaken, inDeviceTurn } from './device-turn.js'
import type { FiscalDeviceStatus, IFiscalPrinter, StatusPart } from './types.js'

/**
 * FR-20.128 (B57): a status the hub reads for itself, after a bridge registered (`api/websocket/till-printer-ask.ts`), and what
 * keeps it from costing a document time. It goes through the counted printer (`getPrinter`) in the device's turn, and each of
 * its commands carries `probe: true` to the till (`hubMarks`, the contract's rule 8).
 *
 * ⚠ A command of it is never cut short: a till's shell reads a late answer as the next command's (#1651). So a document that
 * comes meanwhile waits for the command that is out, and for no more than that one:
 * - a driver whose status is several commands (`statusInParts`, the Eltrade's) takes a turn for each, and between two of them
 *   the read gives way to whoever waits (`HubReadGaveWay`; the caller reads again later);
 * - one whose status is one command (a Datecs, a Tremol) holds a document for all of it, up to the 30 s its relay gives a
 *   silent device. A sale asks the same status first, so it takes the answer it has just waited for (`statusOrWaitedFor`)
 *   and waits no longer than for its own. ⚠ A storno and a Z ask nothing first and do wait longer: such a device is asked
 *   only once it is known to answer (`device-reach.ts#answersStatus`).
 */
const asking = new AsyncLocalStorage<'read' | 'other' | 'document'>()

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
export const byTheHubItself = <T>(run: () => T): T => asking.run('other', run)

/** A document no person asked for: a forgotten session's close with its Z, an owed Z once its device is back. */
export const documentOfTheHub = <T>(run: () => T): T => asking.run('document', run)

/** Whether this is the read of `readForHub`, which neither takes an answer from itself nor forgets one. */
const isTheRead = () => asking.getStore() === 'read'

/** A document came between two commands of the hub's read, and goes first. Nothing is said of the device by it. */
export class HubReadGaveWay extends Error {
  constructor() {
    super('A document waits for the fiscal device: the status is read later')
    this.name = 'HubReadGaveWay'
  }
}

/** An answer this old was read before anything that a document in its turn could mean by "now". */
const FRESH_MS = 2_000
/**
 * A read that stayed unanswered for this long is the answer of a document that waited for it too: it would wait as long
 * again for the same silence. ⚠ A shorter silence is not (an Eltrade's, 7.5 s): that document asks for itself, as ever.
 */
const LONG_SILENCE_MS = 15_000
let longSilenceMs = LONG_SILENCE_MS
/** Tests only: a relay's 30 s cannot be waited out in each. */
export function setLongSilenceForTests(ms: number | null): void {
  longSilenceMs = ms ?? LONG_SILENCE_MS
}

interface Read { answer: Promise<FiscalDeviceStatus>; began: number; ended?: number }
/** The hub's read of each printer: under way, or just over with a document that waited for it. */
const reads = new WeakMap<IFiscalPrinter, Read>()
/** The answers handed on by `statusOrWaitedFor`: read before, so they prove nothing of now (`getPrinter`). */
const handedOn = new WeakSet<object>()
export const isHandedOn = (result: unknown): boolean => typeof result === 'object' && result !== null && handedOn.has(result)

/** What is behind the read that has just ended has its turn by now, or has queued for one. */
const nextInLine = () => new Promise<void>(resolve => { setImmediate(resolve) })

/** Read the device's status for the hub. The caller has just seen that nothing runs on the device or waits for it. */
export async function readForHub(deviceId: string, printer: IFiscalPrinter): Promise<FiscalDeviceStatus> {
  const turn = <T>(run: () => Promise<T>) => deviceTurn(deviceId, run, { printsNothing: true, noOpener: true })
  let first = true
  let gaveWay = false
  const part: StatusPart = async run => {
    if (!first) {
      await nextInLine()
      gaveWay ||= deviceTurnTaken(deviceId)
      if (gaveWay) throw new HubReadGaveWay()
    }
    first = false
    return turn(run)
  }
  const read: Read = { answer: undefined!, began: performance.now() }
  const over = () => { read.ended = performance.now() }
  read.answer = asking.run('read', () => printer.statusInParts === true
    ? printer.getStatus(part).finally(over).then(status => { if (gaveWay) throw new HubReadGaveWay(); return status })
    : turn(() => printer.getStatus().finally(over)))
  reads.set(printer, read)
  try {
    return await read.answer
  } finally {
    await nextInLine()
    // Kept only for a document that waited behind it: one that comes from now on asks for itself.
    if (!deviceTurnTaken(deviceId) && reads.get(printer) === read) reads.delete(printer)
  }
}

/**
 * A status anybody else asks of the printer: `run` sends it, unless the hub's own read is under way (asked outside a turn,
 * it would only queue behind it in the till), or is what this document has just waited for in the device's line. Handed on
 * once, so whatever a document reads after its first command is read anew.
 */
export function statusOrWaitedFor(deviceId: string, printer: IFiscalPrinter, run: () => Promise<FiscalDeviceStatus>): Promise<FiscalDeviceStatus> {
  const read = isTheRead() ? undefined : reads.get(printer)
  if (!read) return run()
  if (inDeviceTurn(deviceId)) {
    if (read.ended === undefined) return run()
    reads.delete(printer)
    if (performance.now() - read.ended > FRESH_MS) return run()
  }
  return read.answer.then(status => {
    if (!status.connected && (read.ended ?? performance.now()) - read.began < longSilenceMs) return run()
    const same = { ...status }
    handedOn.add(same)
    return same
  }, run)
}

/** Another command goes to the printer: what the hub read before it is no longer what the device says now. */
export function forgetHubRead(printer: IFiscalPrinter): void {
  if (!isTheRead()) reads.delete(printer)
}
