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

interface Named { own: boolean; from: number; to: number }

/** The frames of `bytes` that name a command. What names none is left out. */
function named(request: Uint8Array, bytes: Uint8Array): Named[] {
  const out: Named[] = []
  const [stx, , number, command] = request
  for (let i = 0; i < bytes.length; i++) {
    if (stx === ISL_STX && bytes[i] === ISL_STX) {
      const end = bytes.indexOf(ISL_ETX, i)
      const post = end - 5
      if (post < i + 4 || bytes[post] !== 0x05 || !islIntact(bytes, i + 1, post)) continue
      out.push({ own: bytes[i + 2] === number && bytes[i + 3] === command, from: i, to: end + 1 })
      i = end
    } else if (stx === ZFP_STX && (bytes[i] === ACK || bytes[i] === ZFP_STX)) {
      // An ACK right before a data frame goes with it.
      const data = bytes[i] === ZFP_STX ? i : bytes[i + 1] === ZFP_STX ? i + 1 : -1
      const end = bytes.indexOf(LF, i)
      if (end === -1) break
      if (data >= 0 ? end - data < 6 : end - i !== 6) continue
      if (!zfpIntact(bytes, (data >= 0 ? data : i) + 1, end)) continue
      const own = data >= 0 ? bytes[data + 2] === number && bytes[data + 3] === command : bytes[i + 1] === number
      out.push({ own, from: i, to: end + 1 })
      i = end
    }
  }
  return out
}

/** What of `bytes` answers `request`, or null where nothing of it can be taken as its answer. */
export function answerTo(request: Uint8Array, bytes: Uint8Array, inDoubt: boolean): Uint8Array | null {
  const frames = named(request, bytes)
  if (!inDoubt && frames.every(f => f.own)) return bytes
  const own = frames.filter(f => f.own)
  return own.length ? Uint8Array.from(own.flatMap(f => [...bytes.subarray(f.from, f.to)])) : null
}

/** Reads until the make's last byte (or a lone NAK), as ever, and goes on where what came was not this command's answer. */
export class HeuristicCollector {
  private buffer: number[] = []
  private answer: Uint8Array | null = null
  /** Something came that names no command, while it could have been an earlier one's. */
  unclear = false

  constructor(private readonly request: Uint8Array, private inDoubt: boolean) {}

  /** Whether the answer is whole. */
  push(chunk: Uint8Array): boolean {
    if (this.answer) return true
    const lone = !this.buffer.length && chunk.length === 1 && chunk[0] === NAK
    for (const b of chunk) this.buffer.push(b)
    const last = this.buffer[this.buffer.length - 1]
    if (!lone && last !== LF && last !== ISL_ETX) return false
    const heard = Uint8Array.from(this.buffer)
    this.answer = answerTo(this.request, heard, this.inDoubt)
    if (this.answer) return true
    this.unclear ||= !named(this.request, heard).length
    this.inDoubt = true
    this.buffer = []
    return false
  }

  bytes(): Uint8Array {
    return this.answer ?? new Uint8Array(0)
  }
}
