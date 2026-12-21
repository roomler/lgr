/**
 * Which fiscal period (or fiscal year) a moment belongs to.
 *
 * Both store their LAST DAY as `endDate`, at 00:00 of that day in the server's timezone:
 * `generateMonthlyPeriods` and `computeFiscalYearRange` build them that way, and so does a date
 * picked in the UI. A timestamp later on that day is still inside the range, so `endDate` is
 * compared with the start of the timestamp's DAY, never with the timestamp itself.
 *
 * Until 2026-10-31 every lookup used `endDate >= date`. On the last day of each month that
 * matched no period for anything booked after midnight: `ensureFiscalPeriod` threw, and no
 * automatic journal entry was created that day (invoice, payment, stock valuation, POS close).
 */
function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

/** Mongo filter for the fiscal period or year that contains `date`. */
export function fiscalRangeFilter(date: Date) {
  return { startDate: { $lte: date }, endDate: { $gte: startOfDay(date) } }
}

/**
 * The calendar day (`YYYY-MM-DD`) a fiscal period's or year's stored date names (#1459): 00:00 of it on the server's
 * clock, as `generateMonthlyPeriods` builds it, or 00:00 UTC, as a form sends it. The two are one instant on a server
 * in UTC; elsewhere 00:00 UTC is read as the UTC day it is.
 */
export function fiscalDayOf(date: Date): string {
  const d = new Date(date)
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) return d.toISOString().slice(0, 10)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
