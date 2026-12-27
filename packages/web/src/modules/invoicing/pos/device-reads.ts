/**
 * FR-20.134 (#1281): when the sale page asks whether the printer it sells through is connected, while another tab or the
 * till's desktop holds it. Every 15 seconds; every 2 for a minute after it was found away, or a sale was refused for it, so
 * the pay button is back within 2 seconds of the printer. Its clock is handed in, for its test.
 */

/** What one read found. `none`: the warehouse has no device, or there is nothing to ask for. `not asked`: the tab is hidden. */
export type DeviceSeen = 'here' | 'away' | 'none' | 'not asked'

export const READ_MS = 15_000
export const SOON_MS = 2_000
/**
 * ⚠ A printer that is off all day must not be asked for every 2 seconds all day: the minute runs from the moment it went
 * away, never from the last read that found it so. It costs 26 reads more, each time a printer goes.
 */
export const SOON_FOR_MS = 60_000
/**
 * ⚠ A read with no answer is given up on, or no other is asked until the page is loaded again: a server that lost its
 * power leaves the connection open. Past the 40 seconds a read may wait in the ingress's hold, sent again twice.
 */
export const READ_DEADLINE_MS = 45_000

export interface DeviceReadsEnv<Timer> {
  now: () => number
  after: (ms: number, go: () => void) => Timer
  cancel: (timer: Timer) => void
  /** One read. It throws when it got no answer. `quiet`: the failure before it was said already. `givenUp`: its deadline passed. */
  read: (quiet: boolean, givenUp: AbortSignal) => Promise<DeviceSeen>
}

export function createDeviceReads<Timer>(env: DeviceReadsEnv<Timer>) {
  let timer: Timer | undefined
  let stopped = false
  let away = false
  let soonUntil = 0
  let failed = false
  let reading: Promise<void> | null = null
  let next: Promise<void> | null = null

  const soon = () => env.now() < soonUntil

  function schedule(): void {
    if (timer !== undefined) env.cancel(timer)
    timer = stopped ? undefined : env.after(soon() ? SOON_MS : READ_MS, tick)
  }
  function tick(): void {
    const quiet = soon() && failed
    schedule()
    // ⚠ Never two at once: in the hold a read waits for tens of seconds, and an older answer could land last.
    if (!reading) void ask(quiet)
  }
  function found(seen: DeviceSeen): void {
    if (seen === 'not asked') return
    const was = soon()
    if (seen !== 'away') soonUntil = 0
    else if (!away) soonUntil = env.now() + SOON_FOR_MS
    away = seen === 'away'
    if (soon() !== was) schedule()
  }
  function ask(quiet: boolean): Promise<void> {
    if (stopped) return Promise.resolve()
    reading = (async () => {
      const read = new AbortController()
      let late: Timer | undefined
      try {
        const deadline = new Promise<never>((_, reject) => {
          late = env.after(READ_DEADLINE_MS, () => {
            read.abort()
            reject(new Error('no answer in time'))
          })
        })
        const seen = await Promise.race([env.read(quiet, read.signal), deadline])
        failed = false
        found(seen)
      } catch {
        failed = true // what was known stays
      } finally {
        if (late !== undefined) env.cancel(late)
        reading = null
      }
    })()
    return reading
  }

  /** Ask now. It resolves with a read that began after this call. */
  function look(): Promise<void> {
    if (!reading) return ask(false)
    return (next ??= reading.then(() => {
      next = null
      return ask(false)
    }))
  }

  return {
    start: schedule,
    look,
    /** A sale was refused because the printer is away: ask now, and soon again for a minute. */
    refused(): Promise<void> {
      away = true
      soonUntil = env.now() + SOON_FOR_MS
      schedule()
      return look()
    },
    stop(): void {
      stopped = true
      schedule()
    },
  }
}
