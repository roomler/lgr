/**
 * Whose answer is this, on a Tremol, a Datecs or a Daisy? (#1664) The page's half: an answer that came late, to a command this page had
 * given up, was handed to the server as the next one's, and a Z the printer had refused was recorded as printed.
 *
 * The rule and its reasons: `packages/fiscal/src/late-answers.ts`. Copied rather than imported: no UI module depends on a server
 * package. The till's shell has it too (`desktop/src-tauri/src/framing.rs`). ⚠ Change all three together: `unit/fiscal-late-answers.test.ts`
 * holds this one and the server's to one table.
 */

const ISL_STX = 0x01
const ISL_ETX = 0x03
const ZFP_STX = 0x02
const ACK = 0x06
const LF = 0x0A
const NAK = 0x15

/** How long after a command was given up its answer may still come. */
export const DOUBT_MS = 120_000

function zfpIntact(b: Uint8Array, from: number, lf: number): boolean {
  let xor = 0
  for (let i = from; i < lf - 2; i++) xor ^= b[i]
  return b[lf - 2] === ((xor >> 4) & 0x0F) + 0x30 && b[lf - 1] === (xor & 0x0F) + 0x30
}

function islIntact(b: Uint8Array, from: number, post: number): boolean {
  let sum = 0
  for (let i = from; i <= post; i++) sum = (sum + b[i]) & 0xFFFF
  return [12, 8, 4, 0].every((shift, k) => b[post + 1 + k] === ((sum >> shift) & 0x0F) + 0x30)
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

/** Reads until the make's last byte (or a lone NAK), as ever, and goes on where what came was not this command's answer. */
export class HeuristicCollector {
  private buffer: number[] = []
  private answer: Uint8Array | null = null
  private readonly asked: Asked

  constructor(request: Uint8Array, numbers: DeviceNumbers) {
    this.asked = new Asked(request, numbers)
  }

  /** Whether the answer is whole. */
  push(chunk: Uint8Array): boolean {
    if (this.answer) return true
    const lone = !this.buffer.length && chunk.length === 1 && chunk[0] === NAK
    for (const b of chunk) this.buffer.push(b)
    const last = this.buffer[this.buffer.length - 1]
    if (!lone && last !== LF && last !== ISL_ETX) return false
    this.answer = this.asked.take(Uint8Array.from(this.buffer))
    return !!this.answer
  }

  bytes(): Uint8Array {
    return this.answer ?? new Uint8Array(0)
  }

  /** What was dropped (`Asked.dropped`), for the server's log: nobody else hears of it. */
  dropped(): string[] {
    return [...this.asked.dropped]
  }

  /** The budget is over, or the line failed. */
  gaveUp(): void {
    this.asked.gaveUp()
  }
}
