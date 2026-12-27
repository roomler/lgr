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
 * The rule, the same here, in the shell (`desktop/src-tauri/src/framing.rs`) and in the page (`ui-shared/composables/fiscalWhoseAnswer.ts`):
 *  1. An intact frame that names another command is dropped, and the wait goes on inside the same budget.
 *  2. Right behind a command that was given up (`DOUBT_MS`), or behind such a frame, only a frame that names THIS command is its answer.
 *  3. Anywhere else an answer that names nothing is read as it always was: a printer LGR cannot read must not stop a till.
 *
 * ⚠ The judging part is pure, and held to one table with the other two (`unit/fiscal-late-answers.test.ts`, `framing.rs`): change all three together.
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

type Whose = 'own' | 'earlier'

function zfpIntact(b: Uint8Array, from: number, lf: number): boolean {
  let xor = 0
  for (let i = from; i < lf - 2; i++) xor ^= b[i]
  return b[lf - 2] === ((xor >> 4) & 0x0F) + 0x30 && b[lf - 1] === (xor & 0x0F) + 0x30
}

/** The frames of `bytes` that name a command: which one, and where they stand. What names none is left out. */
function named(request: Uint8Array, bytes: Uint8Array): { whose: Whose; from: number; to: number }[] {
  const out: { whose: Whose; from: number; to: number }[] = []
  const [stx, , number, command] = request
  const add = (own: boolean, from: number, to: number) => out.push({ whose: own ? 'own' : 'earlier', from, to })
  for (let i = 0; i < bytes.length; i++) {
    if (stx === ISL_STX && bytes[i] === ISL_STX) {
      const end = bytes.indexOf(ISL_ETX, i)
      const post = end - 5
      if (post < i + 4 || bytes[post] !== 0x05) continue
      if (!islBcc(bytes, i + 1, post).every((b, k) => b === bytes[post + 1 + k])) continue
      add(bytes[i + 2] === number && bytes[i + 3] === command, i, end + 1)
      i = end
    } else if (stx === ZFP_STX && (bytes[i] === ACK || bytes[i] === ZFP_STX)) {
      // An ACK right before a data frame goes with it.
      const data = bytes[i] === ZFP_STX ? i : bytes[i + 1] === ZFP_STX ? i + 1 : -1
      const end = bytes.indexOf(LF, i)
      if (end === -1) break
      if (data >= 0) {
        if (end - data < 6 || !zfpIntact(bytes, data + 1, end)) continue
        add(bytes[data + 2] === number && bytes[data + 3] === command, i, end + 1)
      } else {
        if (end - i !== 6 || !zfpIntact(bytes, i + 1, end)) continue
        add(bytes[i + 1] === number, i, end + 1)
      }
      i = end
    }
  }
  return out
}

/**
 * What of `bytes` answers `request`, or null where nothing of it can be taken as its answer.
 * `inDoubt`: the command before it was given up, so an answer that names nobody may be that one's.
 */
export function answerTo(request: Uint8Array, bytes: Uint8Array, inDoubt: boolean): Uint8Array | null {
  const frames = named(request, bytes)
  if (!inDoubt && !frames.some(f => f.whose === 'earlier')) return bytes
  const own = frames.filter(f => f.whose === 'own')
  if (!own.length) return null
  return Uint8Array.from(own.flatMap(f => [...bytes.subarray(f.from, f.to)]))
}

/** The command may have been done: ⚠ its words say "timeout", so it is read as a lost answer everywhere (`errors.ts`), never as a refusal. */
export class LateAnswerError extends Error {
  constructor() {
    super('Fiscal device timeout: what came may be the answer to an earlier command, so nobody knows whether the device did this one')
    this.name = 'LateAnswerError'
  }
}

/**
 * The devices whose last command was given up: its number, and when. Kept by device, not by driver: a bridge that connects again
 * is a new driver whose numbers would start over, and meet the late answer of the old one's.
 */
const givenUp = new Map<string, { seq: number; at: number }>()

/** The numbers a driver of a Tremol, a Datecs or a Daisy gives its commands, and whether an answer can still be an earlier one's. */
export class CommandNumbers {
  private seq: number | null = null

  constructor(private readonly deviceId: string, private readonly span: number) {}

  /** The next number: from 1, as ever, but on from the last one where a driver before this gave a command up. */
  next(): number {
    this.seq = ((this.seq ?? (this.inDoubt() ? givenUp.get(this.deviceId)!.seq : 0)) + 1) % this.span
    return this.seq
  }

  inDoubt(): boolean {
    const last = givenUp.get(this.deviceId)
    if (last && Date.now() - last.at < DOUBT_MS) return true
    givenUp.delete(this.deviceId)
    return false
  }

  gaveUp(seq: number): void {
    givenUp.set(this.deviceId, { seq, at: Date.now() })
  }

  /** The device answered this command, so whatever came before it is over: it does one after the other. */
  answered(): void {
    givenUp.delete(this.deviceId)
  }
}

/** The collected answer of a connection the server holds itself: `heard` after each chunk that may end it. */
export class OwnAnswer {
  private chunks: Uint8Array[] = []
  private left = false
  /** Something came that names no command, while it could have been an earlier one's: a silence after it does not begin the doubt anew. */
  private unclear = false

  constructor(private readonly request: Uint8Array, private readonly numbers: CommandNumbers) {
    this.left = numbers.inDoubt()
  }

  get inDoubt(): boolean {
    return this.left
  }

  push(chunk: Uint8Array): Buffer {
    this.chunks.push(chunk)
    return Buffer.concat(this.chunks)
  }

  /** The answer, or null: dropped, and the wait goes on. */
  take(): Buffer | null {
    const bytes = Buffer.concat(this.chunks)
    const own = answerTo(this.request, bytes, this.left)
    if (own) {
      this.numbers.answered()
      return Buffer.from(own)
    }
    logger.warn({ request: toHex(this.request.subarray(0, 4)), answer: toHex(bytes.subarray(0, 96)) }, 'Fiscal answer of an earlier command dropped')
    this.unclear ||= !named(this.request, bytes).length
    this.chunks = []
    this.left = true
    return null
  }

  /** The budget is over. */
  gaveUp(seq: number): void {
    if (!this.unclear) this.numbers.gaveUp(seq)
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
    const seq = this.numbers.next()
    const frame = build(seq)
    const inDoubt = this.numbers.inDoubt()
    let bytes: Buffer
    try {
      bytes = Buffer.from(await this.send(frame))
    } catch (e) {
      this.numbers.gaveUp(seq)
      throw e
    }
    const own = answerTo(frame, bytes, inDoubt)
    if (own) {
      this.numbers.answered()
      return Buffer.from(own)
    }
    logger.warn({ request: toHex(frame.subarray(0, 4)), answer: toHex(bytes.subarray(0, 96)) }, 'Fiscal answer of an earlier command: this one is in doubt')
    this.behind = true
    if (!inDoubt) this.numbers.gaveUp(seq)
    throw new LateAnswerError()
  }
}
