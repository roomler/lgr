/**
 * Whose answer is this? (#1664)
 *
 * A till gives a command up after its budget. A printer that answers later than that says it while the NEXT command waits, and the
 * Tremol, Datecs and Daisy drivers took it as that one's: a Z the printer had refused was recorded as printed. An Eltrade's driver
 * has always asked (`eltrade.ts#transact`: SEQ and CMD).
 *
 * What an answer says of the command it belongs to:
 *  - a Tremol's data frame `02 LEN NBL CMD DATA CS CS 0A`: the number and the command;
 *  - a Tremol's ACK frame `06 NBL STE1 STE2 CS CS 0A`: the number;
 *  - a Datecs's or a Daisy's frame `01 LEN SEQ CMD DATA 05 BCC×4 03`: the number and the command;
 *  - a lone ACK, a NAK, and anything whose checksum is wrong: nothing.
 *
 * ⚠ No real device has shown that this number is the request's (a Tremol's protocol says so of its ACK frame alone), and a till must not stand
 * still over it. So the number is proven first, by each device, on each connection, its ACK frames and its frames with data each for themselves.
 *
 * The rule, the same here, in the shell (`desktop/src-tauri/src/framing.rs`) and in the page (`ui-shared/composables/fiscalWhoseAnswer.ts`):
 *  1. A number COUNTS once the device gave two commands their own, no wrong one between. Until then its answer is taken, whatever it says.
 *  2. An intact frame whose number counts and names another command is dropped, and the wait goes on inside the same budget: but only while a
 *     command given up is remembered, or where it says the last answer again. ⚠ Else no other answer can be on its way: the number is wrong,
 *     the answer is this command's, and the proof begins anew. A device wrong on its CLOSE alone would else wait out every sale's budget.
 *  3. So is one that names a command given up in the last `DOUBT_MS`, before the number counts too, unless the device has said a wrong
 *     one: a late answer is itself the number given back. Taken once: said again, it is the device's habit.
 *     And one with data that names the command answered just before, where this is another command: a device may say its ACK frame first.
 *  4. Behind a command that was given up (`DOUBT_MS`), or behind a frame that was dropped, what names nobody is dropped too, the first only
 *     where a number of the device counts. Anywhere else it is read as it always was.
 *  5. Two commands in a row that heard nothing but what was dropped: the numbers are not ours after all, and count no more.
 *
 * ⚠ The judging part is held to one table with the other two (`unit/fiscal-late-answers.test.ts`, `framing.rs`): change all three together.
 */
import { logger } from 'services/logger'
import { byTheHubItself } from './hub-read.js'
import { islBcc, toHex } from './isl-frame.js'
import type { SendCommandFn } from './ws-fiscal-printer.js'

const ISL_STX = 0x01
const ISL_ETX = 0x03
const ZFP_STX = 0x02
const ACK = 0x06
const LF = 0x0A

/** How long after a command was given up its answer may still come. */
export const DOUBT_MS = 120_000

function zfpIntact(b: Uint8Array, from: number, lf: number): boolean {
  let xor = 0
  for (let i = from; i < lf - 2; i++) xor ^= b[i]
  return b[lf - 2] === ((xor >> 4) & 0x0F) + 0x30 && b[lf - 1] === (xor & 0x0F) + 0x30
}

function islIntact(b: Uint8Array, from: number, post: number): boolean {
  return islBcc(b, from, post).every((x, k) => x === b[post + 1 + k])
}

/** One frame that names a command: its number, its command where it says one, and where it stands. */
interface Named { kind: 'ack' | 'data'; number: number; command: number | null; from: number; to: number }

/** The frames of `bytes` that name a command, as the make of `request` writes them. What names none is left out. */
function named(request: Uint8Array, bytes: Uint8Array): Named[] {
  const out: Named[] = []
  const stx = request[0]
  for (let i = 0; i < bytes.length; i++) {
    if (stx === ISL_STX && bytes[i] === ISL_STX) {
      const end = bytes.indexOf(ISL_ETX, i)
      const post = end - 5
      if (post < i + 4 || bytes[post] !== 0x05 || !islIntact(bytes, i + 1, post)) continue
      out.push({ kind: 'data', number: bytes[i + 2], command: bytes[i + 3], from: i, to: end + 1 })
      i = end
    } else if (stx === ZFP_STX && (bytes[i] === ACK || bytes[i] === ZFP_STX)) {
      // An ACK right before a data frame goes with it.
      const data = bytes[i] === ZFP_STX ? i : bytes[i + 1] === ZFP_STX ? i + 1 : -1
      const end = bytes.indexOf(LF, i)
      if (end === -1) break
      if (data >= 0 ? end - data < 6 : end - i !== 6) continue
      if (!zfpIntact(bytes, (data >= 0 ? data : i) + 1, end)) continue
      out.push(data >= 0
        ? { kind: 'data', number: bytes[data + 2], command: bytes[data + 3], from: i, to: end + 1 }
        : { kind: 'ack', number: bytes[i + 1], command: null, from: i, to: end + 1 })
      i = end
    }
  }
  return out
}

/** A command that was given up. */
interface GivenUp { number: number; command: number; at: number }
/** The commands given up since the device last answered one. */
export interface Unanswered { list: GivenUp[] }

/** What the numbers in one kind of a device's frames have shown: not ours, nothing yet, right once, right for two commands. */
const NOT_OURS = -1
const NOTHING = 0
const COUNTS = 2

/** What is known of the numbers in one device's answers, on one connection. */
export class DeviceNumbers {
  readonly kinds = { ack: { right: NOTHING, last: -1 }, data: { right: NOTHING, last: -1 } }
  /** Commands in a row that heard only what was dropped. */
  missed = 0
  /** The command answered last: its data may still come behind its ACK frame. */
  answered: { number: number; command: number } | null = null

  constructor(readonly unanswered: Unanswered = { list: [] }) {}

  /** Another device may stand on the line now: its numbers count for nothing yet. The commands given up stay. */
  lineOpened(): void {
    this.all(NOTHING)
  }

  all(right: number): void {
    this.kinds.ack.right = this.kinds.data.right = right
    this.missed = 0
  }

  /** The commands whose answer may still come. */
  late(): GivenUp[] {
    return this.unanswered.list = this.unanswered.list.filter(c => Date.now() - c.at < DOUBT_MS)
  }

  /** One of its two kinds of frames is known to give our number back. */
  counts(): boolean {
    return this.kinds.ack.right === COUNTS || this.kinds.data.right === COUNTS
  }
}

/** One command, from its frame to its answer or the end of its budget. */
export class Asked {
  /** Only a frame is taken that names this command, or one whose number counts for nothing. */
  private strict: boolean
  private readonly late: GivenUp[]
  private readonly came = new Set<GivenUp>()
  /** What was dropped: a frame's number and command, in hex ("24 20", an ACK frame "24"), or "?" for what names nobody. Never what it said. */
  readonly dropped = new Set<string>()

  constructor(private readonly request: Uint8Array, private readonly numbers: DeviceNumbers) {
    this.late = numbers.late()
    this.strict = this.late.length > 0 && numbers.counts()
  }

  /** What of `bytes` is this command's answer, or null: dropped, and the wait goes on. */
  take(bytes: Uint8Array): Uint8Array | null {
    const frames = named(this.request, bytes)
    const left = frames.filter((f) => {
      const its = !this.anothers(f)
      if (!its) this.dropped.add([f.number, f.command].flatMap(b => b?.toString(16).padStart(2, '0') ?? []).join(' '))
      return its
    })
    this.strict ||= left.length < frames.length
    if (this.strict && !left.length) {
      if (!frames.length) this.dropped.add('?')
      return null
    }
    // The device does one command after the other, so whatever came before this one is over.
    this.numbers.unanswered.list = []
    this.numbers.missed = 0
    this.numbers.answered = { number: this.request[2], command: this.request[3] }
    return this.strict ? Uint8Array.from(left.flatMap(f => [...bytes.subarray(f.from, f.to)])) : bytes
  }

  /** Whether this frame is another command's. Notes what it says of the device's numbers. */
  private anothers(f: Named): boolean {
    const names = (number: number, command: number) => f.number === number && (f.command === null || f.command === command)
    const kind = this.numbers.kinds[f.kind]
    const own = names(this.request[2], this.request[3])
    const late = own || kind.right === NOT_OURS ? undefined : this.late.find(c => names(c.number, c.command))
    // ⚠ Told by its command too: a device that always says one number says the command it was asked.
    const last = this.numbers.answered
    const again = !!last && names(last.number, last.command)
    const rest = kind.right !== NOT_OURS && again && f.command !== null && f.command !== this.request[3]
    if (!own && !late && !rest) {
      // Another's answer is one that was given up on, or the last one said again. Where it can be neither, the number is not ours after all.
      if (kind.right === COUNTS && (this.late.length > 0 || again)) return true
      kind.right = NOT_OURS
      return false
    }
    // Two commands: a device that always says one number is right once by chance.
    if (kind.right < 1 || kind.last !== f.number) kind.right = Math.min(COUNTS, Math.max(NOTHING, kind.right) + 1)
    kind.last = f.number
    if (late) this.came.add(late)
    return !own
  }

  /** The budget is over, or the line failed. */
  gaveUp(): void {
    const { unanswered } = this.numbers
    // An answer comes once: said again, that number is the device's habit.
    unanswered.list = unanswered.list.filter(c => !this.came.has(c))
    unanswered.list.push({ number: this.request[2], command: this.request[3], at: Date.now() })
    if (this.dropped.size && ++this.numbers.missed === 2) this.numbers.all(NOT_OURS)
  }
}

/** The command may have been done: ⚠ its words say "timeout", so it is read as a lost answer everywhere (`errors.ts`), never as a refusal. */
export class LateAnswerError extends Error {
  constructor() {
    super('Fiscal device timeout: what came may be the answer to an earlier command, so nobody knows whether the device did this one')
    this.name = 'LateAnswerError'
  }
}

/** How `Asked.dropped` says one: ⚠ a till's word is checked against it, so nothing of an answer gets into the log. */
const DROPPED = /^(\?|[0-9a-f]{2}( [0-9a-f]{2})?)$/

/**
 * One line in the log for each command that dropped something. ⚠ Whether a device gives our number back is seen from the
 * answers in the log, and one that was dropped here, in the page or in the till's shell stands in no other line.
 */
export function noteDropped(deviceId: string | undefined, request: Uint8Array, by: 'server' | 'till', said: Iterable<unknown>): void {
  const dropped = [...said].filter(s => typeof s === 'string' && DROPPED.test(s)).slice(0, 8)
  if (dropped.length) logger.warn({ deviceId, by, command: toHex(request.subarray(2, 4)), dropped }, 'Fiscal answer of another command dropped')
}

/**
 * By device, not by connection: a bridge that connects again is a new driver, and the old one's late answer can still reach it.
 * ⚠ In this process alone: after a restart, or on the other pod, nothing is known of a command that was given up.
 */
const unanswered = new Map<string, Unanswered>()

function unansweredOf(deviceId: string): Unanswered {
  const its = unanswered.get(deviceId) ?? { list: [] }
  unanswered.set(deviceId, its)
  return its
}

/** The numbers a driver of a Tremol, a Datecs or a Daisy gives its commands, and what the device's answers say of them. */
export class CommandNumbers extends DeviceNumbers {
  private seq: number | null = null

  constructor(readonly deviceId: string, private readonly span: number) {
    super(unansweredOf(deviceId))
  }

  /** The next number: from 1, as ever, but on from the last one where a driver before this gave a command up. */
  next(): number {
    const last = this.late().at(-1)
    this.seq = ((this.seq ?? (last ? (last.number - 0x20) & 0xFF : 0)) + 1) % this.span
    return this.seq
  }
}

/** The collected answer of a connection the server holds itself: `take` after each chunk that may end it. */
export class OwnAnswer {
  private chunks: Uint8Array[] = []
  private readonly asked: Asked

  constructor(private readonly request: Uint8Array, private readonly numbers: CommandNumbers) {
    this.asked = new Asked(request, numbers)
  }

  push(chunk: Uint8Array): Buffer {
    this.chunks.push(chunk)
    return Buffer.concat(this.chunks)
  }

  /** The answer, or null: nothing of it so far, and the wait goes on. ⚠ The bytes are kept: the start of the answer may stand behind what was dropped. */
  take(): Buffer | null {
    const own = this.asked.take(Buffer.concat(this.chunks))
    if (!own) return null
    noteDropped(this.numbers.deviceId, this.request, 'server', this.asked.dropped)
    return Buffer.from(own)
  }

  /** The budget is over. */
  gaveUp(): void {
    noteDropped(this.numbers.deviceId, this.request, 'server', this.asked.dropped)
    this.asked.gaveUp()
  }
}

/** How long the question that empties an old till's port may take. */
const EMPTY_MS = 4_000

/**
 * The commands of a Tremol, a Datecs or a Daisy behind a till or a page.
 *
 * The till's shell and the page drop an earlier command's answer themselves and wait on. ⚠ One from before #1664 does neither: it hands
 * the late answer over and leaves this command's own in its port, so every answer after it would be one behind. The command is then
 * in doubt, and before the next one the port is emptied: the device is asked its status through the shell's other reader (`isl`), which
 * reads on past whatever is not its own, and nobody takes the answer.
 */
export class BridgedCommands {
  private behind = false

  constructor(
    private readonly send: SendCommandFn,
    private readonly numbers: CommandNumbers,
    private readonly status: (seq: number) => Buffer,
    /** #1617: awaited last before each frame leaves. */
    private readonly look: () => Promise<void>,
  ) {}

  async ask(build: (seq: number) => Buffer): Promise<Buffer> {
    await this.look()
    if (this.behind) {
      this.behind = false
      const question = this.status(this.numbers.next())
      // It ends in silence, as a rule: the port is empty then, which is all it is for.
      await byTheHubItself(() => this.send(question, { protocol: 'isl', timeoutMs: EMPTY_MS }))
        .catch((e: unknown) => logger.debug({ e }, 'Fiscal port emptied'))
      await this.look()
    }
    const frame = build(this.numbers.next())
    const asked = new Asked(frame, this.numbers)
    let bytes: Buffer
    try {
      bytes = Buffer.from(await this.send(frame))
    } catch (e) {
      asked.gaveUp()
      throw e
    }
    const own = asked.take(bytes)
    noteDropped(this.numbers.deviceId, frame, 'server', asked.dropped)
    if (own) return Buffer.from(own)
    this.behind = true
    asked.gaveUp()
    throw new LateAnswerError()
  }
}
