/**
 * The reading half of a till's Web Serial port, kept alive through what the line itself does (#1523).
 *
 * A break, a framing or a parity error or an overrun is NOT the end of a port: the browser errors the
 * `readable` stream it had given out, and `port.readable` is a NEW stream from then on, the port still open.
 * A reader left on the old stream fails every read after it. A printer switched on after the port was opened
 * puts a break on the line, so the day's first command used to meet a dead reader.
 *
 * ⚠ **A read is always waiting, a command in progress or not.** Chrome looks at the port only while a read
 * waits: with none, a break is kept for the next read, which was the sale's. With one it is met when it
 * comes, and the stream is replaced minutes before anybody sells.
 *
 * ⚠ **This never sends or repeats a command.** A break while one is on the wire fails that command with
 * `SerialLineError`: its bytes have left, and only the driver on the server knows whether it was a question
 * (`eltrade-transport.ts`, `STATE_READS`) or something that may have printed.
 *
 * ⚠ On Windows Chromium says a break only when it starts a read, so one under a command can pass for a plain silence.
 * The driver therefore never sends one that moves money or a register again after a silence either (`AFTER_SILENCE`, #1525).
 */

export interface SerialPortLike {
  readonly readable: ReadableStream<Uint8Array> | null
}

/** The line failed under a command, and is open again. The driver knows it by its words: they cross pods as text. */
export class SerialLineError extends Error {
  constructor(cause: unknown) {
    super(`Serial line error: ${(cause as Error)?.message || cause}`)
    this.name = 'SerialLineError'
  }
}

type Heard = { value?: Uint8Array; done: boolean } | { error: unknown }

/** Failures in a row, no byte between them, that are met at once. After these the idle line is asked less often. */
const EAGER_FAILURES = 3
const RETRY_BASE_MS = 100
const RETRY_MAX_MS = 5_000

export class SerialLine {
  private stream: ReadableStream<Uint8Array> | null = null
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  /** What was heard for the command in progress. Null between commands: a late byte answers nobody. */
  private inbox: Heard[] | null = null
  private waiting: ((h: Heard) => void) | null = null
  /** Why nothing can be read any more: the port is gone, or its stream was cancelled. */
  private ended: Heard | null = null
  private failures = 0
  private wake: (() => void) | null = null

  constructor(private readonly port: SerialPortLike) {
    if (!this.attach()) throw new Error('The serial port cannot be read')
  }

  /** It failed several times in a row, with no byte between them. */
  get failing(): boolean {
    return this.failures >= EAGER_FAILURES
  }

  /** A command starts, before its bytes go out: what is heard from here on is its answer. */
  begin(): void {
    this.inbox = this.ended ? [this.ended] : []
    this.wake?.()
  }

  /** The command is over, whatever came of it. */
  end(): void {
    this.inbox = null
    this.waiting = null
  }

  /** The next bytes for the command in progress. Throws `SerialLineError`, or what ended the port. */
  async read(): Promise<{ value?: Uint8Array; done: boolean }> {
    const heard = this.inbox?.shift() ?? this.ended ?? await new Promise<Heard>((resolve) => { this.waiting = resolve })
    if ('error' in heard) throw heard.error
    return heard
  }

  /** Give up on the read that waits: it answers `done`. The port has to be opened again after it. */
  async cancel(): Promise<void> {
    await this.reader?.cancel()
  }

  /** Let the port go, so that it can be closed. A reader may not be released while a read of it waits. */
  async close(): Promise<void> {
    const reader = this.detach()
    try { await reader?.cancel() } catch { /* the stream had failed already: the release goes on */ }
    try { reader?.releaseLock() } catch { /* already released: the close goes on */ }
  }

  /** The port went away under us: nothing of it is read or said any more. */
  detach(): ReadableStreamDefaultReader<Uint8Array> | null {
    const reader = this.reader
    this.reader = null
    this.hear({ error: new Error('Serial port closed — device disconnected') }, true)
    this.wake?.()
    return reader
  }

  private attach(): boolean {
    const stream = this.port.readable
    // The same stream again is the one that failed: there is no other.
    if (!stream || stream === this.stream) return false
    this.stream = stream
    this.reader = stream.getReader()
    void this.listen(this.reader)
    return true
  }

  private async listen(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    // A line that only fails (held low by a printer that is off) is not asked in a tight loop. A command asks at once.
    if (this.failures > EAGER_FAILURES && !this.inbox) {
      await this.pause(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(this.failures - EAGER_FAILURES, 10)))
    }
    while (this.reader === reader) {
      let heard: { value?: Uint8Array; done: boolean }
      try {
        heard = await reader.read()
      } catch (e) {
        if (this.reader === reader) this.failed(reader, e)
        return
      }
      if (this.reader !== reader) return
      if (heard.value?.length) this.failures = 0
      this.hear(heard, heard.done)
      if (heard.done) return
    }
  }

  private failed(reader: ReadableStreamDefaultReader<Uint8Array>, e: unknown): void {
    this.failures++
    this.reader = null
    try { reader.releaseLock() } catch { /* a failed stream's lock: the next stream does not need it */ }
    if (this.attach()) this.hear({ error: new SerialLineError(e) }, false)
    else this.hear({ error: e }, true) // the device is lost: the port's `disconnect` event follows
  }

  private hear(heard: Heard, last: boolean): void {
    if (last) this.ended ??= heard
    if (this.waiting) {
      const waiting = this.waiting
      this.waiting = null
      waiting(heard)
    } else {
      this.inbox?.push(heard)
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.wake = null; resolve() }
      const timer = setTimeout(done, ms)
      this.wake = done
    })
  }
}
