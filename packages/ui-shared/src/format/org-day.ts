/**
 * The org's day, as a form's date field holds it (`YYYY-MM-DD`): the browser's side of `services/biz/org-day.ts`.
 *
 * A form took its default date from `new Date().toISOString()`, the UTC day: from 00:00 to 02:00 (03:00 in summer)
 * Sofia time that is the day before, and a document issued then kept it as its issue date (#1402). These count the
 * day in the org's own zone (`settings.timezone`), as the server does for a document it makes (`orgToday`). Pure, so
 * a test reaches it by path; `composables/useOrgDay` reads the zone from the store.
 */
import { dayInZone, knownTimeZone } from './format'

/**
 * The zone the server counts an org's day in when the org names none it knows: Bulgarian time
 * (`services/biz/local-day#BULGARIAN_TIME_ZONE`, read by `orgTimeZone`). Never another: a form that fell back to a
 * different zone would default to a day the server does not count.
 */
export const FALLBACK_ZONE = 'Europe/Sofia'

/** The zone an org (as the store holds it) names, if it names one: a sign-in's brief and `/auth/me` put it in `settings`. */
export function zoneNamedBy(org: { settings?: { timezone?: unknown } | null } | null | undefined): string | null {
  return knownTimeZone(org?.settings?.timezone)
}

/** The org's zone when the browser knows it, Bulgarian time otherwise. */
export function orgZone(zone: unknown): string {
  return knownTimeZone(zone) ?? FALLBACK_ZONE
}

/** The day `days` after today in the org's zone (`at` is now). */
export function orgDay(zone: unknown, days = 0, at: Date = new Date()): string {
  const today = dayInZone(at, orgZone(zone))
  if (!days) return today
  const d = new Date(`${today}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** The day `months` after today in the org's zone; past a month's end it runs on as `Date#setMonth` does (31 Jan + 1: 3 Mar). */
export function orgDayPlusMonths(zone: unknown, months: number, at: Date = new Date()): string {
  const [y, m, d] = dayInZone(at, orgZone(zone)).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10)
}
