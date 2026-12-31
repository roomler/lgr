/**
 * A calendar day in a time zone, as the UTC instants it starts and ends at.
 *
 * The API runs in a container whose clock is UTC, and `new Date('2026-10-21')` is 00:00 UTC — in
 * Sofia that is 02:00 or 03:00 on the 21st, and as the END of a period it drops the whole day
 * (FR-21 B-7: the SUPTO export lost the last day of every POS table). A Bulgarian business day
 * starts at Bulgarian midnight; these give its instants.
 *
 * Import-pure. Same `Intl` approach as `fiscal/zoned-time.ts` (which services cannot import:
 * fiscal depends on services), with its midnight-as-"24" guard and two correction passes for DST.
 */

/** Bulgarian local time: the zone Наредба Н-18 and the fiscal devices keep. */
export const BULGARIAN_TIME_ZONE = 'Europe/Sofia'

const DAY_MS = 86_400_000
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

export function isDateOnly(value: unknown): value is string {
  return typeof value === 'string' && DATE_ONLY.test(value)
}

function wallClock(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(at))
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value || 0)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
}

/** The instant `timeZone` reaches 00:00 on `date` (`YYYY-MM-DD`). */
export function localDayStart(date: string, timeZone: string = BULGARIAN_TIME_ZONE): Date {
  const m = DATE_ONLY.exec(date)
  if (!m) throw new Error(`Not a calendar date: ${date}`)
  const target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  let t = target
  for (let pass = 0; pass < 2; pass++) t += target - wallClock(t, timeZone)
  return new Date(t)
}

/**
 * The instant `timeZone`'s clock shows `date` (`YYYY-MM-DD`) at `hh:mm:ss.ms`: a wall-clock time written down by a
 * program in Bulgaria, such as the accountant's PlusMinus stamps, read back as the moment it was. The same two
 * correction passes as `localDayStart`; the one ambiguous autumn hour reads as its first occurrence.
 */
export function localInstant(date: string, hour: number, minute: number, second: number, ms = 0, timeZone: string = BULGARIAN_TIME_ZONE): Date {
  const m = DATE_ONLY.exec(date)
  if (!m) throw new Error(`Not a calendar date: ${date}`)
  const target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, minute, second)
  let t = target
  for (let pass = 0; pass < 2; pass++) t += target - wallClock(t, timeZone)
  return new Date(t + ms)
}

/**
 * The calendar day (`YYYY-MM-DD`) an instant falls on in `timeZone`. Right for both ways a document
 * keeps its date: a date-only value stored as 00:00 UTC is 02:00/03:00 of the same day in Sofia, and
 * a till sale's moment of sale is the day the shop rang it — which, from 00:00 to 02:00/03:00 Sofia
 * time, the UTC date (`toISOString`) names as the day before.
 */
export function localDayOf(at: Date | string | number, timeZone: string = BULGARIAN_TIME_ZONE): string {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return ''
  const p = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)
  const get = (t: string) => p.find(x => x.type === t)?.value || ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/**
 * A list's `to` bound: a calendar date (`YYYY-MM-DD`) runs to its 23:59:59.999 UTC, the end of the day a date-only
 * value names, so the last day is whole whatever time a document of it carries (#1355). `new Date('2026-12-15')`
 * is that day's FIRST instant, and dropped every document of the 15th stamped after 00:00. Anything else (a full
 * timestamp) bounds where it says.
 */
export function endOfDate(value: string): Date {
  return isDateOnly(value) ? new Date(`${value}T23:59:59.999Z`) : new Date(value)
}

/**
 * `at`'s calendar day in `timeZone` as the date-only value a document keeps: 00:00 UTC of that day, as the forms
 * send it (`2026-12-15`). Every document but a till one keeps its `issueDate` so, and a list filtered to a day reads
 * it so (`document-list.ts#listFilter`): the moment itself (13:47 UTC) fell past the day's end bound (#1355).
 */
export function calendarDate(at: Date | string | number, timeZone: string = BULGARIAN_TIME_ZONE): Date {
  return new Date(`${localDayOf(at, timeZone)}T00:00:00.000Z`)
}

/**
 * The calendar day a document's stored date names, whichever way the document keeps it (#1910): a calendar date (`YYYY-MM-DD`, or
 * exactly 00:00 UTC of it: `calendarDate`) is its own day in every zone; a moment (a till's sale, a movement an invoice booked) is
 * the day of `timeZone`'s clock. '' for no date. `localDayOf` alone names the day before a calendar date west of UTC.
 */
export function documentDay(value: Date | string | number | null | undefined, timeZone: string): string {
  if (value === null || value === undefined || value === '') return ''
  const at = new Date(value)
  return at.getTime() % DAY_MS === 0 ? at.toISOString().slice(0, 10) : localDayOf(at, timeZone)
}

/** A filter of a stored date by days: `documentDayWindow`. `$ne` and `$not` only west of UTC. */
export interface DocumentDayWindow { $gte?: Date; $lte?: Date; $ne?: Date; $not?: { $gt: Date; $lt: Date } }

/**
 * A filter `from` a day `to` a day over a date a document keeps either way (`documentDay`), both days whole, either end optional:
 * exactly the documents whose `documentDay` in `timeZone` lies within them (#1919). Null when neither end is given.
 *
 * At and east of UTC that is the days as the zone's clock has them (`localDayWindow`): 00:00 UTC of a day lies inside it. West of
 * UTC it lies in the evening before (#1457), so the window opens at the first day's stored date, leaves out the moments between it
 * and that day's own midnight, and leaves out the stored date of the day after the last. One range on the field either way, so an
 * index that ends in it bounds the read. A value that is a full timestamp bounds where it says.
 */
export function documentDayWindow(from: unknown, to: unknown, timeZone: string): DocumentDayWindow | null {
  const w: DocumentDayWindow = {}
  if (isDateOnly(from)) {
    const stored = new Date(`${from}T00:00:00.000Z`)
    const start = localDayStart(from, timeZone)
    w.$gte = start < stored ? start : stored
    if (start > stored) w.$not = { $gt: stored, $lt: start }
  } else if (from) w.$gte = new Date(from as string)
  if (isDateOnly(to)) {
    w.$lte = localDayEnd(to, timeZone)
    const next = new Date(Date.parse(`${to}T00:00:00.000Z`) + DAY_MS)
    if (next <= w.$lte) w.$ne = next
  } else if (to) w.$lte = new Date(to as string)
  return Object.keys(w).length ? w : null
}

/** `documentDay` inside a Mongo pipeline or `$expr`: the day (or the month, by `format`) the date at `path` names in `timeZone`. */
export function documentDayExpr(path: string, timeZone: string, format = '%Y-%m-%d') {
  const isStoredDay = { $eq: [{ $mod: [{ $toLong: path }, DAY_MS] }, 0] }
  return { $dateToString: { date: path, format, timezone: { $cond: [isStoredDay, 'UTC', timeZone] } } }
}

/** The last millisecond of `date` (`YYYY-MM-DD`) in `timeZone`. */
export function localDayEnd(date: string, timeZone: string = BULGARIAN_TIME_ZONE): Date {
  const m = DATE_ONLY.exec(date)
  if (!m) throw new Error(`Not a calendar date: ${date}`)
  const next = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1)).toISOString().slice(0, 10)
  return new Date(localDayStart(next, timeZone).getTime() - 1)
}

/**
 * The zone named, when it is one this runtime knows (`Europe/Sofia`, `UTC`), else null: a zone a browser or a setting
 * sends is checked before `Intl` meets it, which throws on one it does not know.
 */
export function knownTimeZone(zone: unknown): string | null {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return null
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone })
    return zone
  } catch {
    return null
  }
}

/**
 * The zone an org's day is counted in, from what it stores (`settings.timezone`): that zone when this runtime knows it,
 * Bulgarian time otherwise, never UTC (#1402). `org-day.ts#orgTimeZone` reads the org for it; a caller holding the org
 * passes its zone here, so the digest, the backups and the browser all count the same day as the numbers do.
 */
export function zoneOrBulgarian(zone: unknown): string {
  return knownTimeZone(zone) ?? BULGARIAN_TIME_ZONE
}

/** A moment as a shop's clock shows it: `14:05`, and `25.12. 00:03` where it is not on the day of `now` there. */
export function shopClock(at: Date, timeZone: string, now: Date = new Date()): string {
  const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)
  const [, month, day] = localDayOf(at, timeZone).split('-')
  return localDayOf(at, timeZone) === localDayOf(now, timeZone) ? time : `${day}.${month}. ${time}`
}

/**
 * A from/to filter of calendar dates as the instants it covers in `timeZone`: from 00:00 of `from`
 * to the last millisecond of `to`, either end optional. A value that is not a calendar date bounds
 * nothing; null when neither end does.
 */
export function localDayWindow(from: unknown, to: unknown, timeZone: string = BULGARIAN_TIME_ZONE): { $gte?: Date; $lte?: Date } | null {
  const w: { $gte?: Date; $lte?: Date } = {}
  if (isDateOnly(from)) w.$gte = localDayStart(from, timeZone)
  if (isDateOnly(to)) w.$lte = localDayEnd(to, timeZone)
  return Object.keys(w).length ? w : null
}
