import { Org } from 'db/models'
import { mongoose } from 'db/connection'
import { BULGARIAN_TIME_ZONE, calendarDate, isDateOnly, localDayOf, zoneOrBulgarian } from './local-day.js'

/**
 * The org's time zone (`Org.settings.timezone`), when it names one this runtime knows; Bulgarian time otherwise.
 * An id that is no ObjectId names no org and reads Bulgarian time too: `findById` would throw a CastError (#1402).
 */
export async function orgTimeZone(orgId: unknown): Promise<string> {
  if (!mongoose.isValidObjectId(orgId)) return BULGARIAN_TIME_ZONE
  const org: { settings?: { timezone?: unknown } } | null = await Org.findById(orgId, { 'settings.timezone': 1 }).lean().exec()
  return zoneOrBulgarian(org?.settings?.timezone)
}

/**
 * Today in the org's time zone, as the date-only value a document keeps for its `issueDate` (`calendarDate`). A
 * document the server makes (from a quote, a reservation, a number clash; an order from products) takes this, never
 * `new Date()`: a list filtered to its day lost it (#1355).
 */
export async function orgToday(orgId: unknown, at: Date = new Date()): Promise<Date> {
  return calendarDate(at, await orgTimeZone(orgId))
}

/** Today in the org's time zone as `YYYY-MM-DD`: what an export file is named by, never the server's UTC day (#1910). */
export async function orgDayName(orgId: unknown, at: Date = new Date()): Promise<string> {
  return localDayOf(at, await orgTimeZone(orgId))
}

/**
 * The year of the org's day at `at` (now): the year a yearly number series draws from when the document has no date
 * yet, never the year of the server's clock. The server runs in UTC, so from 00:00 to 02:00 Sofia time on 1 January
 * `new Date().getFullYear()` still named the year before (#1402).
 */
export async function orgYear(orgId: unknown, at: Date = new Date()): Promise<number> {
  return Number(localDayOf(at, await orgTimeZone(orgId)).slice(0, 4))
}

/**
 * The year a document's day falls in, or null when `day` is no date. A day is kept two ways, and this reads both:
 * - a calendar date, `YYYY-MM-DD` or 00:00 UTC of it (every document but a till one: `calendarDate`), is its own
 *   year, whatever the zone: 00:00 UTC of 1 January is still 31 December in New York;
 * - a moment (a till's sale, its storno, a payment's receipt) is the year of its day in `zone`.
 * ⚠ A moment at exactly 00:00:00.000 UTC reads as a calendar date: east of UTC, Sofia and Berlin, both say one day.
 */
export function yearOfDay(day: unknown, zone: string): number | null {
  if (day === null || day === undefined || day === '') return null
  if (isDateOnly(day)) return Number(day.slice(0, 4))
  if (!(day instanceof Date) && typeof day !== 'string' && typeof day !== 'number') return null
  const d = new Date(day)
  if (Number.isNaN(d.getTime())) return null
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) return d.getUTCFullYear()
  return Number(localDayOf(d, zone).slice(0, 4))
}

/** Whether `day` is read without the org's zone: a calendar date, or no date at all (then `numberYear` asks the zone). */
function isCalendarDay(day: unknown): boolean {
  if (isDateOnly(day)) return true
  if (!(day instanceof Date) && typeof day !== 'string') return false
  const d = new Date(day)
  return !Number.isNaN(d.getTime()) && d.getTime() % 86_400_000 === 0
}

/**
 * The year a number of a yearly series carries (#1402): the year of the document's issue date in the org's zone
 * (`yearOfDay`), so a number and its date agree on the year when it is drawn. A form opened at 23:50 on 31 December and
 * issued at 00:10 with its date left at the 31st takes the old year's next number; a back-dated document takes its
 * own date's year. Only where no date exists when the number is drawn (a reservation, a till session, a companion
 * document's first print, a series' preview with no date) is it the year of now in the org's zone (`orgYear`).
 *
 * Afterwards: a till receipt is dated in its number's year (`datedAsItPrints`), and an edit that moves a numbered
 * document's, cash order's or payment order's date into another year is refused (`number-year-lock.ts`), and so is
 * one of an order's, an internal order's, a journal entry's, a movement's or a count's (#1406).
 *
 * A calendar date needs no zone, so no Org is read for it.
 */
export async function numberYear(orgId: unknown, day?: unknown, at: Date = new Date()): Promise<number> {
  if (isCalendarDay(day)) return yearOfDay(day, BULGARIAN_TIME_ZONE)!
  const zone = await orgTimeZone(orgId)
  return yearOfDay(day, zone) ?? Number(localDayOf(at, zone).slice(0, 4))
}
