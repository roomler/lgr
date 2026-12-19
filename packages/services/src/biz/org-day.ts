import { Org } from 'db/models'
import { BULGARIAN_TIME_ZONE, calendarDate, knownTimeZone, localDayOf } from './local-day.js'

/** The org's time zone (`Org.settings.timezone`), when it names one this runtime knows; Bulgarian time otherwise. */
export async function orgTimeZone(orgId: unknown): Promise<string> {
  const org: { settings?: { timezone?: unknown } } | null = await Org.findById(orgId, { 'settings.timezone': 1 }).lean().exec()
  return knownTimeZone(org?.settings?.timezone) ?? BULGARIAN_TIME_ZONE
}

/**
 * Today in the org's time zone, as the date-only value a document keeps for its `issueDate` (`calendarDate`). A
 * document the server makes (from a quote, a reservation, a number clash; an order from products) takes this, never
 * `new Date()`: a list filtered to its day lost it (#1355).
 */
export async function orgToday(orgId: unknown, at: Date = new Date()): Promise<Date> {
  return calendarDate(at, await orgTimeZone(orgId))
}

/**
 * The year of the org's day: the year a yearly number series draws from (`INV-2027-00001`), never the year of the
 * server's clock. The server runs in UTC, so from 00:00 to 02:00 Sofia time on 1 January `new Date().getFullYear()`
 * still named the year before, and a document dated the 1st took the next number of last year's series (#1402).
 */
export async function orgYear(orgId: unknown, at: Date = new Date()): Promise<number> {
  return Number(localDayOf(at, await orgTimeZone(orgId)).slice(0, 4))
}
