/**
 * Where a balance starts (#1459): the imported opening it starts from, and the moment the lines after it start.
 *
 * An imported opening RESTATES what the year before ended with (FR-25 R1), so a balance adds up the last one and the
 * lines since, never both years. It keeps a calendar date, 00:00 UTC of its day, and east of UTC that is after the
 * day's own 00:00: a moment of the same day before it (a till sale's entry of 00:20 on 1 January in Sofia, 22:20 UTC
 * on the 31st) is that day's turnover, which the day-bounded reports count (#1452), so the lines since the opening
 * start at 00:00 of its day in the org's zone, never at its instant. West of UTC its instant is the earlier one.
 */
import type { RepositoryRegistry } from 'dal'
import { getRepos } from '../../context.js'
import { localDayStart } from '../local-day.js'

export interface OpeningStart {
  /** The opening entry. In a store keeping a share of split books, its home's (FR-25 R7). */
  openingId: string
  /** Its date, 00:00 UTC of its day. */
  date: Date
  /** That day, `YYYY-MM-DD`. */
  day: string
  /** Where the lines after it start: the earlier of 00:00 of its day in the org's zone and its own instant. */
  from: Date
}

/** The imported opening a balance at `at` starts from (with no `at`, the last there is), or null. */
export async function openingStart(orgId: string, at: Date | undefined, zone: string, repos?: RepositoryRegistry): Promise<OpeningStart | null> {
  const opening = await (repos ?? getRepos()).journalEntries.importedOpening(orgId, at)
  if (!opening) return null
  const day = opening.date.toISOString().slice(0, 10)
  const dayStart = localDayStart(day, zone)
  return { openingId: opening.id, date: opening.date, day, from: dayStart < opening.date ? dayStart : opening.date }
}

/** The repository's form of it (`JournalLineTotalsQuery.startsAt`). */
export const startsAt = (start: OpeningStart | null) => (start ? { openingId: start.openingId, from: start.from } : null)
