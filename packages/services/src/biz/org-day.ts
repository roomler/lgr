import { Org } from 'db/models'
import { BULGARIAN_TIME_ZONE, calendarDate, knownTimeZone } from './local-day.js'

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
