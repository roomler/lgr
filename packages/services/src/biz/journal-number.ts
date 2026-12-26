import { JournalEntry } from 'db/models'
import { ensureSequenceAtLeast, getNextNumber } from './sequence.service.js'
import { numberYear } from './org-day.js'

/**
 * A journal entry's number: `JE-<year>-NNNNN`, from the org's `JE` counter, of the year of the entry's date in the
 * org's zone (`numberYear`, #1402).
 *
 * Until #1402 two allocators gave these numbers: the postings (`auto-journal.service.ts`) drew from the counter, and
 * an entry made by hand (`journal.controller.ts`) took the latest of the clock's year + 1, which no counter saw. So
 * each could hand out a number the other had just used, and the unique index (`orgId` + `entryNumber`) refused the
 * second: a 500 on the form, a posting left to retry. Both draw here now.
 *
 * The counter is first pulled past the highest number an entry of that year already holds, as `nextCountNumber`
 * does: the entries numbered by hand before, a restored one, an imported one. One read, the latest, from the index.
 */
export const JOURNAL_SERIES = 'JE'

export async function nextJournalEntryNumber(orgId: string, day?: unknown): Promise<string> {
  const year = await numberYear(orgId, day)
  const prefix = `${JOURNAL_SERIES}-${year}-`
  // Five digits until the 100 000th of a year: within one width the index's text order is the numbers' own.
  const latest: any = await JournalEntry
    .findOne({ orgId, entryNumber: { $regex: `^${prefix}[0-9]{5}$` } }, { entryNumber: 1, _id: 0 })
    .sort({ entryNumber: -1 })
    .lean()
    .exec()
  const held = latest ? parseInt(String(latest.entryNumber).slice(prefix.length), 10) || 0 : 0
  await ensureSequenceAtLeast(orgId, JOURNAL_SERIES, year, held)
  return getNextNumber(orgId, JOURNAL_SERIES, 5, year)
}
