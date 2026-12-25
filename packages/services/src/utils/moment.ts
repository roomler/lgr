/**
 * #1628: a moment, for a cache that counts how old an entry is: on the steady clock, and on the wall clock beside it.
 *
 * The wall clock alone kept an entry an hour too long once the clock was set back by an hour. The steady clock moves
 * with no clock that is set, but on Linux (`CLOCK_MONOTONIC`) it stands still while the machine sleeps, where the wall
 * clock comes back right. So an entry is as old as the older of the two says: a clock set forward only asks again
 * sooner. What is left: a machine that slept AND whose clock was set back by as much counts the sleep as no time.
 */
export interface Moment {
  steady: number
  wall: number
}

export const momentNow = (): Moment => ({ steady: performance.now(), wall: Date.now() })

/** Milliseconds since that moment, by the clock that says more. */
export const ageOf = (m: Moment): number => Math.max(performance.now() - m.steady, Date.now() - m.wall)
