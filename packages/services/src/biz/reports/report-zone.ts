/**
 * #1452: the zone a report's period is on, and the instants its days span there.
 *
 * A period's `from` / `to` are calendar days on the org's calendar (`resolvePeriod`, in its zone). A handler bounds a
 * date field with the instants those days span in that zone, from 00:00 of `from` to the last millisecond of `to`
 * (`periodBounds`), and names the day of a row in it too (`dayIn`, `$dateToString` with `timezone`). Both ways a
 * document keeps its date fall on their own day so:
 * - a moment (a till's sale and its storno, a movement an invoice booked, a `createdAt`) on the day the shop's clock
 *   showed;
 * - a calendar date (the `issueDate` of every document but a till one: 00:00 UTC of its day, `calendarDate`) on that
 *   day, in a zone at or east of UTC (every org's: Sofia, Berlin, UTC), whose window of a day opens at or before
 *   00:00 UTC of it and closes after.
 *
 * ⚠ Never the server's clock (`new Date(`${day}T00:00:00.000`)`, which every handler read until #1452): it runs in UTC,
 * so a till's sales from 00:00 to 02:00 Sofia time (03:00 in summer) fell on the day before, and once the period was
 * the org's day, a "today" report would have missed the sales of its first two hours.
 */
import { documentDayWindow, type DocumentDayWindow, isDateOnly, knownTimeZone, localDayEnd, localDayOf, localDayStart } from '../local-day.js'
import { orgTimeZone } from '../org-day.js'
import type { ReportHandlerContext } from '../report-registry.types.js'

/** The org's zone for a run: the one the route resolved the period in, else the org's own (`orgTimeZone`). */
export async function reportZone(ctx: Pick<ReportHandlerContext, 'orgId' | 'timeZone'>): Promise<string> {
  return knownTimeZone(ctx.timeZone) ?? (await orgTimeZone(ctx.orgId))
}

/** The instants a period of calendar days spans in `zone`; an end that is no calendar day bounds nothing. */
export function periodBounds(period: { from?: unknown; to?: unknown } | undefined, zone: string): { from?: Date; to?: Date } {
  return {
    ...(isDateOnly(period?.from) ? { from: localDayStart(period.from, zone) } : {}),
    ...(isDateOnly(period?.to) ? { to: localDayEnd(period.to, zone) } : {}),
  }
}

/**
 * A period as the filter of a date a document keeps either way, or null when neither end bounds anything: the same window as the
 * lists and their exports (`documentDayWindow`), so a list's total and the report's agree, west of UTC too (#1919). The handlers
 * that read `periodBounds` still take a stored day there for the day before (#1457).
 */
export function periodRange(period: { from?: unknown; to?: unknown } | undefined, zone: string): DocumentDayWindow | null {
  return documentDayWindow(isDateOnly(period?.from) ? period.from : undefined, isDateOnly(period?.to) ? period.to : undefined, zone)
}

/** The calendar day (`YYYY-MM-DD`) a stored date falls on in `zone`; '' for none. */
export function dayIn(value: Date | string | number | null | undefined, zone: string): string {
  return value === null || value === undefined || value === '' ? '' : localDayOf(value, zone)
}
