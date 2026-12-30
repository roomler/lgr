import { AsyncLocalStorage } from 'node:async_hooks'
import { MAY_BE_TAKEN_MS } from 'services/biz/fiscal-presence.service'
import { RunStoodStillError, leaseClock, type Held } from 'services/biz/hot-path-key'

/**
 * One turn per fiscal device, in the process holding it.
 *
 * A driver serialises COMMANDS, and that is not enough. A receipt is many commands, and two receipts
 * on one device clear each other: the second one's open finds the first one's receipt open and voids
 * it, or the lines of both land under one УНП. Two sessions on one warehouse is normal, and FR-23 sends
 * every back-office issue and payment to the device the till prints on, so it is not a rare case.
 *
 * A turn runs from the read of the device's counter to the close of the receipt, the error path's
 * void included. Inside one, nothing else prints on the device, which is what makes the counter
 * evidence: read in a turn, a counter that moved by one moved for this document. Read outside a turn
 * it proves nothing (`payment-receipt.service.ts`, a dead receipt).
 *
 * Everything that prints a document takes a turn, because every document moves that counter: a sale, a
 * storno, a receipt, a Z or an X, a fiscal-memory report, a service receipt. A command that prints
 * nothing does not: a status read must still answer while a Z runs.
 *
 * ⚠ Re-entrant, through the async context: what runs inside a turn may call what also takes the turn.
 * A turn is never held while waiting for another device's, so turns cannot deadlock against each
 * other, and a slow holder only makes the next one wait.
 *
 * ⚠ In THIS process. With two pods a request runs on the pod holding the printer (FR-24.50), so that is
 * the one place a queue is needed, and the one place it can work.
 */

/**
 * How long a turn is waited for. Past the longest one command may take (5 minutes, a Z or a
 * fiscal-memory report, `eltrade.ts#TIMEOUT_MS`), so a sale behind a slow Z prints when the Z is done
 * and is not refused. It exists for a holder that never ends: a transport that hangs for good.
 */
export const TURN_WAIT_MS = 330_000

/** The device did not come free in time. Nothing was sent to it. */
export class DeviceBusyError extends Error {
  readonly code = 'device_busy'
  constructor(readonly deviceId: string) {
    super('The fiscal device is busy with another document. Nothing was printed; try again in a moment.')
    this.name = 'DeviceBusyError'
  }
}

/**
 * #1287, "The turn" (row 67): the till that carries the device is updating. From the hub's yes at its second question
 * until it says `started`, or the turn comes back, nothing prints on its devices: refused at the device's turn, before
 * anything reaches the device. A `DeviceBusyError` by kind, so every path that marks a document whose device never
 * came free (failed, with the reason) marks this one so too; `reason` tells the two apart.
 */
export class DeviceUpdatingError extends DeviceBusyError {
  readonly reason = 'till_updating'
  constructor(deviceId: string) {
    super(deviceId)
    this.message = 'The till that carries this fiscal device is updating. Nothing was printed; try again in a minute.'
  }
}

/**
 * #1540: what a till's shell answered a command with while it keeps its printer shut for its update (`till_updating`, the
 * turn's protocol, section 8), in words. The command never reached the printer. No advice about its line goes with it.
 */
export const TILL_SHUT_WORDS = 'LGR Desktop on the till that carries this fiscal device is updating and did not pass the command to the printer. Try again in a minute.'

/**
 * FR-20.129: the same of a sale page that is loading LGR's new version (`page_reloading`, `ui-shared/useFiscalBridge.ts`).
 */
export const PAGE_SHUT_WORDS = 'The sale page that carries this fiscal device is loading a new version of LGR and did not pass the command to the printer. Try again in a minute.'

/**
 * #1434 (N6): the device's turn waits this long for the record's word on it (`refusal`, a read of the database), on the
 * server (`maxTimeMS`) and here. A read that fails or runs past it prints nothing (`DeviceRefusalUnreadError`): it fails
 * closed. Mend 1 (F7): 10 s, so a slow database delays a print rather than refusing it.
 */
export const REFUSAL_READ_MS = 10_000

/**
 * #1434 (N6): whether the till that carries the device is updating could not be read in time: nothing is sent to the
 * device, as for a device that never came free (a `DeviceBusyError` by kind, `reason` telling it apart), and the
 * person is told so in our own words, never the database's.
 */
export class DeviceRefusalUnreadError extends DeviceBusyError {
  readonly reason = 'refusal_unread'
  constructor(deviceId: string, cause?: unknown) {
    super(deviceId)
    this.message = 'Whether the till that carries this fiscal device is updating could not be read in time. Nothing was printed; try again in a moment.'
    if (cause !== undefined) Object.assign(this, { cause })
  }
}

/** #1434 (N6): the record's word on the device, within `REFUSAL_READ_MS`, or `DeviceRefusalUnreadError`. */
async function refusedNow(read: TurnRefusal, deviceId: string): Promise<Refused | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DeviceRefusalUnreadError(deviceId)), REFUSAL_READ_MS) })
  const word = read(deviceId, REFUSAL_READ_MS)
  word.catch(() => /* a read that fails after its deadline: answered to nobody */ undefined)
  try {
    return await Promise.race([word, late])
  } catch (e: unknown) {
    throw e instanceof DeviceRefusalUnreadError ? e : new DeviceRefusalUnreadError(deviceId, e)
  } finally {
    clearTimeout(timer)
  }
}

/** What refuses the device: the name of a turn or of a yes, or (#1845) of a yes that is only being asked for and that nobody has said. */
export type Refused = string | { asking: string }
/**
 * #1287: the yes the hub keeps in the rollout's record, which every process reads: what refuses the device now, or
 * null. Installed by the API (`api/lib/till-turn.ts`); with none, nothing is refused by it.
 */
export type TurnRefusal = (deviceId: string, maxTimeMS: number) => Promise<Refused | null>
let refusal: TurnRefusal | null = null
/** Answers the one that stood, for whoever puts it back. */
export function setTurnRefusal(fn: TurnRefusal | null): TurnRefusal | null {
  const was = refusal
  refusal = fn
  return was
}

/**
 * How long the part of a yes this process gave holds by itself, before the record that keeps the yes is written.
 * The record is written within a request's milliseconds; this bounds a yes whose asker died before it wrote it.
 * ⚠ The asker's whole confirm runs inside a budget well inside this (`till-turn.service.ts#YES_BUDGET_MS`, B56 mend 3,
 * F1): a yes whose record was kept after a part ran out is no yes.
 */
export const YES_PART_MS = 15_000
/**
 * The parts of a yes this process gave, by device: each confirm's own part, by its own name, and when (B56 mend 3, F1),
 * by the process's monotonic clock (`performance.now()`, #1425 item 7): a step of the wall clock neither ends a part
 * early nor keeps one alive.
 * ⚠ Several per device: two confirms of one turn give two parts, and the one that gives its part back never takes the
 * other's with it, so a part is never given back by one confirm and then read as alive by another.
 */
const yesParts = new Map<string, Map<string, number>>()

/**
 * #1545: how long the mark of a document on its way holds by itself. Its request's end takes it off; this bounds one
 * whose request never ended. ⚠ Far above the writes between a door and its print: past it a yes may be given again, the
 * print is then refused at the device's turn, and the document says so.
 */
export const ON_ITS_WAY_MS = 120_000
/** The documents a door let through that have not ended, by device, each when it came by the monotonic clock. */
const onTheirWay = new Map<string, Map<symbol, number>>()

/**
 * #1545: **a document that owes a receipt is on its way to the device**, from its door, before anything is written, until
 * the returned function is called (its request's end): meanwhile no part of a yes is given for the device
 * (`giveYesPart`). Without it a yes given while the document was being written refused its print, and a paid sale stood
 * with no receipt. ⚠ Marked BEFORE the door reads whether a yes refuses it, so of the two one always sees the other.
 * It delays no document and sends nothing; a bridge an admin took off its till waits for it too (`anyOnItsWay`). In this process, as the turn is: a document that prints
 * runs in the process that holds the device (FR-24.50), which is the one asked for the device's part.
 */
export function documentOnItsWay(deviceId: string, now = performance.now()): () => void {
  const mark = Symbol(deviceId)
  const marks = onTheirWay.get(deviceId) ?? new Map<symbol, number>()
  marks.set(mark, now)
  onTheirWay.set(deviceId, marks)
  return () => {
    marks.delete(mark)
    if (!marks.size && onTheirWay.get(deviceId) === marks) onTheirWay.delete(deviceId)
  }
}

/** Whether a document that a door let through owes the device a receipt now: its bridge is not let go under it (#1287). */
export function anyOnItsWay(deviceId: string, now = performance.now()): boolean {
  return [...(onTheirWay.get(deviceId)?.values() ?? [])].some(at => now - at < ON_ITS_WAY_MS)
}

/**
 * #1287: this process's part of a yes for the device, given in the same step in which the device's turn shows no
 * receipt open (`open` says whether one is, by what this process's driver saw: `receipt-left.ts`). Synchronous on
 * purpose: no turn can be taken between the look and the yes, and from the yes every turn asked here is refused.
 * `name`: the confirm's own name for its part, never shared with another confirm.
 */
export function giveYesPart(deviceId: string, name: string, open: boolean, now = performance.now()): boolean {
  if (open || tails.has(deviceId) || anyOnItsWay(deviceId, now)) return false
  const parts = yesParts.get(deviceId) ?? new Map<string, number>()
  parts.set(name, now)
  yesParts.set(deviceId, parts)
  return true
}

/** The part given back: the yes was not kept, or its record is written and refuses from now on. Only this one. */
export function takeYesPartBack(deviceId: string, name: string): void {
  const parts = yesParts.get(deviceId)
  if (!parts) return
  parts.delete(name)
  if (!parts.size) yesParts.delete(deviceId)
}

/** Whether a part of a yes given here refuses the device now (tests, and the turn itself): any part still alive. */
export function yesPartHolds(deviceId: string, now = performance.now()): boolean {
  const parts = yesParts.get(deviceId)
  if (!parts) return false
  for (const [name, at] of parts) if (now - at >= YES_PART_MS) parts.delete(name)
  if (!parts.size) yesParts.delete(deviceId)
  return parts.size > 0
}

/**
 * FR-20.129 (row 77): how long the yes to a sale page's reload refuses the device's printing, when neither a bridge
 * registers the device again nor the page gives the yes back.
 */
export const PAGE_YES_MS = 120_000
/** How long a question that is over is remembered: a copy of it that arrives late is never answered yes (row 90). */
const PAGE_NAME_KEPT_MS = 15 * 60_000
/** The yes this process gave a page that holds the device's port, by device: its question's name, and when, by the monotonic clock. */
const pageYes = new Map<string, { name: string; at: number }>()
/** The questions that are over, by device and name, and when each ended. */
const pageOver = new Map<string, number>()
const overKey = (deviceId: string, name: string) => `${deviceId}:${name}`

function pageOverNow(deviceId: string, name: string, now: number): void {
  for (const [key, at] of pageOver) if (now - at >= PAGE_NAME_KEPT_MS) pageOver.delete(key)
  pageOver.set(overKey(deviceId, name), now)
}

/** The name of the yes that refuses the device now because its page reloads, or null. One past its 2 minutes is over. */
export function pageYesHolds(deviceId: string, now = performance.now()): string | null {
  const yes = pageYes.get(deviceId)
  if (!yes) return null
  if (now - yes.at < PAGE_YES_MS) return yes.name
  pageYes.delete(deviceId)
  pageOverNow(deviceId, yes.name, now)
  return null
}

/**
 * FR-20.129: the yes to the page that holds the device's port and is about to reload: given in the same step in which
 * no receipt is open on the device (`open`, as in `giveYesPart`), none waits for its turn and none is on its way. From
 * it everything that would print is refused, at the doors and at the device's turn, until a bridge registers the device
 * (`endPageYes`), the page gives it back, or 2 minutes pass.
 *
 * ⚠ In this process, as the turn and a document on its way are: what prints runs in the process that holds the device,
 * and a process holds one only once its bridge has registered there, which ends what an earlier page was told.
 * ⚠ A copy of the question whose yes stands is the same yes, its 2 minutes not begun again; a copy of one that is over is no yes.
 */
export function givePageYes(deviceId: string, name: string, open: boolean, now = performance.now()): boolean {
  const stands = pageYesHolds(deviceId, now)
  if (pageOver.has(overKey(deviceId, name))) return false
  if (stands === name) return true
  if (open || tails.has(deviceId) || anyOnItsWay(deviceId, now)) return false
  if (stands) pageOverNow(deviceId, stands, now)
  pageYes.set(deviceId, { name, at: now })
  return true
}

/** The page does not reload after all. By the question's name: a word of another question ends nothing (row 90). Whether a yes ended. */
export function takePageYesBack(deviceId: string, name: string, now = performance.now()): boolean {
  const mine = pageYesHolds(deviceId, now) === name
  if (mine) pageYes.delete(deviceId)
  pageOverNow(deviceId, name, now)
  return mine
}

/** A bridge has registered the device again: it prints. */
export function endPageYes(deviceId: string, now = performance.now()): void {
  const name = pageYesHolds(deviceId, now)
  if (name) takePageYesBack(deviceId, name, now)
}

/**
 * #1845: how long a document its door let through waits for a question to its till to end. The mark of such a document makes
 * the answer a no, and the hub takes the question off its record within the confirm's 8 seconds; one whose asker died
 * ends by itself at a part's life (`YES_PART_MS`). A little past that, for the clock of another machine.
 */
export const ASKING_WAIT_MS = YES_PART_MS + 5_000
const ASK_AGAIN_MS = 50

/** The turn on a device now: since when it has waited for an update's question, if it has, and whether the till's shell refused its last command. */
const waits = new Map<string, { since?: number; shut?: boolean }>()
/** Whether this turn has waited its `ASKING_WAIT_MS`: one wait for the question and for the shell together, begun at `at` where none has. */
function waitedOut(deviceId: string, at = performance.now()): boolean {
  const its = waits.get(deviceId)
  return !its || performance.now() - (its.since ??= at) >= ASKING_WAIT_MS
}
const aMoment = () => new Promise(resolve => setTimeout(resolve, ASK_AGAIN_MS))

/**
 * Whether an update refuses what is about to print, read in the device's turn.
 *
 * #1845: the hub writes that it ASKS for a yes before it asks the process that holds the device, so a sale its door had just
 * let through met that note here: paid, and refused its receipt, while the question itself was answered no because of it.
 * Such a document (`anyOnItsWay`) now waits until the question is over, and then the record says which it was.
 * ⚠ It never prints over a question: only once nothing refuses. A question may still become a yes where this process's
 * mark was not seen (its bridge was away), and the record is the one place that knows. ⚠ The part given here is looked at
 * AFTER the record: none is given while this turn is held, so what both have let go stays free.
 */
async function updateRefuses(deviceId: string): Promise<boolean> {
  const began = performance.now()
  for (;;) {
    const word = refusal ? await refusedNow(refusal, deviceId) : null
    if (!word && !yesPartHolds(deviceId)) return false
    if (typeof word === 'string' || !anyOnItsWay(deviceId) || waitedOut(deviceId, began)) return true
    await aMoment()
  }
}

/**
 * #1845: a bridge's way to its device, every driver's, where a till's shell may refuse a command for its update.
 *
 * LGR Desktop up to 0.1.18 carries no command from the moment it SENDS its second question until it HEARS the answer. The hub's
 * record is free before that, by the answer's way to the till, so a document that had waited for the question was sent into a shell
 * still shut, and its sale stood paid with no receipt. Its refusal (`TILL_SHUT_WORDS`) is the one fact that says so, and it is given
 * before anything reaches the port (`bridge.rs#relay`): the same frame goes out again until the shell takes it.
 *
 * ⚠ For a document its door let through, in its turn, inside the turn's one wait; never on any other failure, after which the device
 * may have the command. The record is read again before each repeat: under a yes that was said nothing goes out, and one that cannot
 * be read ends the wait with the shell's own refusal. ⚠ Never a `DeviceBusyError` from here: it says that nothing was printed, and
 * half a receipt may be. Where nothing is refused this costs nothing, and no shell after 0.1.18 refuses while it asks (#1540).
 */
export function throughTill<A extends unknown[], R>(deviceId: string, send: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a) => {
    for (;;) {
      try {
        const answer = await send(...a)
        note(deviceId, false)
        return answer
      } catch (e: unknown) {
        const shut = (e as Error)?.message === TILL_SHUT_WORDS
        note(deviceId, shut)
        if (!shut || !(await mayOpen(deviceId))) throw e
      }
      await assertNotStoodStill() // #1617, each repeat too
    }
  }
}
function note(deviceId: string, shut: boolean): void {
  const its = inDeviceTurn(deviceId) ? waits.get(deviceId) : undefined
  if (its) its.shut = shut
}
async function mayOpen(deviceId: string): Promise<boolean> {
  if (!inDeviceTurn(deviceId) || !anyOnItsWay(deviceId) || waitedOut(deviceId)) return false
  await aMoment()
  return !(await updateRefuses(deviceId).catch(() => /* unread: nothing goes out on a guess */ true))
}

/** #1845: whether the till's shell refused this turn's last command for its update. The printer is not at fault, and is not marked so. */
export const refusedByShell = (deviceId: string): boolean => inDeviceTurn(deviceId) && !!waits.get(deviceId)?.shut

/** The driver methods that print a document, each a turn of its own when not already in one. */
export const PRINTING_COMMANDS: ReadonlySet<string> = new Set([
  'moveServiceCash',
  'printStornoReceipt',
  'printDailyZReport',
  'printDailyXReport',
  'printOperatorReport',
  'printFiscalMemoryReportByDate',
  'printFiscalMemoryReportByNumber',
  'printEJReport',
])

/**
 * FR-9.12 (#1349): what goes first in every outermost turn on a device, before what the turn was taken for. The till
 * installs it (`api/src/invoicing/lib/owed-z.ts`): a Z a session's close owes the device prints before the device's
 * next document, so that document lands in the next day and the Z keeps its session's totals. It runs inside the turn,
 * so what it prints takes no turn of its own, and a throw from it refuses the turn's own work with nothing sent. What it
 * answers is handed to the turn's work (`run`): a close then knows an owed Z printed before its own (#1349, fourteenth
 * review).
 */
export type TurnOpener = (deviceId: string) => Promise<unknown>
let opener: TurnOpener | null = null
export function setTurnOpener(fn: TurnOpener | null): void {
  opener = fn
}

const tails = new Map<string, Promise<unknown>>()
const holding = new AsyncLocalStorage<ReadonlySet<string>>()

/**
 * #1617: what the run whose turn this is holds (`hot-path-key.ts#leaseClock`), and whether it stood still for longer than that lasts.
 * A turn is this process's alone. One that stood still wakes in it, and by then another process may print on the device:
 * its next line went on that till's receipt, and a receipt it had not opened yet was a second one for its sale.
 */
const looks = new AsyncLocalStorage<Held>()

/** Whether this run stood still: from then on it sends the device nothing. False where nothing is held (a Z, a report, a status read). */
export async function runStoodStill(): Promise<boolean> {
  const held = looks.getStore()
  return !!held?.late() && await held.stoodStill()
}

/**
 * ⚠ The one look, and **every driver takes it where a frame leaves it**, right before it is written, a repeat of a frame and a
 * read included (`unit/print-look.test.ts` holds each of them to it). It reads two clocks, and a database only where they say
 * late (`leaseClock`), so it costs a sale nothing. ⚠ Awaited, and nothing awaited between it and the write. What it cannot see:
 * a process that stops in the instant between this and the write, and a frame a till's page or its Desktop was already handed.
 */
export async function assertNotStoodStill(): Promise<void> {
  if (await runStoodStill()) throw new RunStoodStillError()
}

/** Both of them. ⚠ Asking one takes time the other's clock counts, so both are looked at again until neither is late. */
const both = (a: Held, b: Held): Held => {
  const late = () => a.late() || b.late()
  return {
    late,
    async stoodStill() {
      while (late()) if (await a.stoodStill() || await b.stoodStill()) return true
      return false
    },
  }
}

/** Runs `run` with `held` asked before each command, on top of what is asked already. */
export function whileHeld<T>(held: Held, run: () => Promise<T>): Promise<T> {
  const outer = looks.getStore()
  return looks.run(outer ? both(outer, held) : held, run)
}

/**
 * What a run that stood still still has to ask the device, to say what it left there: commands go out again, on a clock of their
 * own. `stillOurs`, where it may close what is open: asked again before another process can have taken the device.
 */
export function lookingAnew<T>(stillOurs: (() => Promise<boolean>) | undefined, run: () => Promise<T>): Promise<T> {
  return looks.run(stillOurs ? leaseClock(stillOurs, MAY_BE_TAKEN_MS) : leaseClock(), run)
}

/** Whether this async context holds the device's turn. (#869: only an operation that does not is an outermost one.) */
export function inDeviceTurn(deviceId: string): boolean {
  return !!holding.getStore()?.has(deviceId)
}

/** #1650: work that a turn only sets going and does not wait for: it queues for one of its own, where this one may be over by then. */
export function outsideTurns<T>(run: () => T): T {
  return holding.exit(run)
}

/**
 * Whether anything in this process holds the device's turn or waits for it: a document is printing on it, or is about
 * to. Between two commands of a document none is out, and this still says so (#1222: a bridge is let go only after).
 */
export function deviceTurnTaken(deviceId: string): boolean {
  return tails.has(deviceId)
}

/**
 * Run `run` in the device's turn: when every turn asked for before it has ended, and nothing else meanwhile.
 *
 * `printsNothing` (#1448): a turn that opens or closes the device's connection, and prints nothing: the server's
 * Connect, Disconnect and deactivation, and the reopen of a device it held over TCP (`api/src/websocket/
 * fiscal-server-holds.ts`). It queues with every other turn, so an open and a close of one device never interleave, and
 * neither lands inside a document; and it is refused by nothing a print is refused by (a till's update, #1287) and runs
 * no opener (an owed Z, #1349), which would print.
 *
 * `held` (#1617): what is asked before each command `run` sends. Not of the opener's, which is no document of this run's.
 */
export async function deviceTurn<T>(deviceId: string, run: (opened?: unknown) => Promise<T>, opts: { waitMs?: number; noOpener?: boolean; printsNothing?: boolean; held?: Held } = {}): Promise<T> {
  const { held } = opts
  const work = held ? (opened?: unknown) => whileHeld(held, () => run(opened)) : run
  if (inDeviceTurn(deviceId)) return work()
  // #1287: a part of a yes given here refuses before the turn is even queued, so a yes and a turn never cross.
  // FR-20.129: so does the yes to a page that reloads. #1845: a part left of a question that is over refuses no document
  // its door let through; that one waits for its end in the turn (`updateRefuses`).
  if (!opts.printsNothing && ((yesPartHolds(deviceId) && !anyOnItsWay(deviceId)) || pageYesHolds(deviceId))) throw new DeviceUpdatingError(deviceId)

  const ahead = tails.get(deviceId) ?? Promise.resolve()
  let finish!: () => void
  const mine = new Promise<void>(resolve => { finish = resolve })
  const tail = ahead.then(() => mine)
  tails.set(deviceId, tail)

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const came = await Promise.race([
      ahead.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), opts.waitMs ?? TURN_WAIT_MS) }),
    ])
    if (!came) throw new DeviceBusyError(deviceId)
    return await holding.run(new Set([...(holding.getStore() ?? []), deviceId]), async () => {
      waits.set(deviceId, {})
      // #1287: the yes the rollout's record keeps, read in the turn and before its opener: nothing reaches the device.
      // ⚠ In the turn: a yes asked meanwhile sees the turn taken and is not given, so the record cannot change under it.
      // #1434 (N6): within its own deadline; a read that fails or runs past it prints nothing, said in our own words.
      if (!opts.printsNothing && await updateRefuses(deviceId)) throw new DeviceUpdatingError(deviceId)
      // `noOpener`: the turn IS the opener's work, run by its own caller (`owed-z.ts#printOwedZ`).
      const opened = opener && !opts.noOpener && !opts.printsNothing ? await opener(deviceId) : undefined
      return work(opened)
    })
  } finally {
    clearTimeout(timer)
    finish()
    // ⚠ Only once what is ahead has settled, which is what `tail` waits for. A waiter that gave up can
    // be last in the queue with the holder still running, and a forgotten queue lets the next caller
    // in beside it.
    void tail.then(() => { if (tails.get(deviceId) === tail) tails.delete(deviceId) })
  }
}
