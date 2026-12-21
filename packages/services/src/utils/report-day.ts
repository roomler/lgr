/**
 * The bounds of a report's period, from what a date field sends.
 *
 * `YYYY-MM-DD` names a whole DAY of the org, in its zone (`orgTimeZone`), as the report handlers bound a period
 * (`biz/reports/report-zone.ts`, #1452). `new Date('2026-01-31')` is that day's first millisecond in UTC, so a period
 * ending on it would leave out whatever was booked later on its last day; and the server's own clock is UTC, two or
 * three hours behind Sofia. Anything else is read as the moment it names.
 *
 * `undefined`: nothing was asked for. `null`: what was asked for is no date. A route answers that
 * with 422: an invalid Date reaches an aggregation as 1970, and the report comes back wrong, quietly.
 */
import { localDayEnd, localDayOf, localDayStart } from '../biz/local-day.js'

const DAY = /^\d{4}-\d{2}-\d{2}$/

function parse(value: unknown, day: (date: string) => Date): Date | undefined | null {
  if (value === undefined || value === null || value === '') return undefined
  const text = String(value)
  if (DAY.test(text) && Number.isNaN(Date.parse(`${text}T00:00:00.000Z`))) return null
  const date = DAY.test(text) ? day(text) : new Date(text)
  return Number.isNaN(date.getTime()) ? null : date
}

export function reportDayStart(value: unknown, timeZone: string): Date | undefined | null {
  return parse(value, (date) => localDayStart(date, timeZone))
}

export function reportDayEnd(value: unknown, timeZone: string): Date | undefined | null {
  return parse(value, (date) => localDayEnd(date, timeZone))
}

/**
 * The org's year so far: from 00:00 of 1 January of the year its clock shows to the end of its today, in its zone.
 * Never `new Date(new Date().getFullYear(), 0, 1)` to now: on the server (UTC) from 00:00 to 02:00 Sofia time on
 * 1 January that was the whole year before, and an entry of the org's today (00:00 UTC of it) lay after "now" (#1452).
 */
export function yearSoFar(timeZone: string, now: Date = new Date()): { start: Date; end: Date } {
  const today = localDayOf(now, timeZone)
  return { start: localDayStart(`${today.slice(0, 4)}-01-01`, timeZone), end: localDayEnd(today, timeZone) }
}
