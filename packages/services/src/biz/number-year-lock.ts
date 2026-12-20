import { numberPartsOf } from 'db/plugins/invoice-number-parts'
import { orgTimeZone, yearOfDay } from './org-day.js'

/**
 * #1402: an edit may not move a numbered document's date out of its number's year. The number was drawn from that
 * year's series (`org-day.ts#numberYear`), and a date in another year would leave the two disagreeing: in the books,
 * in the VAT period and in the series a person checks. A change within the year stays allowed; a draft, which holds no
 * number of its series yet, is not asked (the caller decides what is numbered).
 *
 * Only a number that names its year is held (a yearly series): a continuous series (`INV-2000130766`, ten digits)
 * names none, so its date and number cannot disagree about a year. And only an edit that MOVES the date is refused:
 * a save that keeps the date's year (the form sends the date on every save) passes, also for a document whose date and
 * number already disagree from before the rule (#1405 RV3 F1), and so does one that brings the date back into its
 * number's year.
 *
 * Applied to a document's edit (`document/update-document.service.ts`) and a cash or payment order's
 * (`cash-order.controller.ts`, `payment-order.controller.ts`), and since #1406 to the date edit of every other numbered
 * series: a sent supplier order and a confirmed customer order (`order.controller.ts`, `internal-order.controller.ts`;
 * a draft holds a draft number only), a journal entry made by hand (`journal.controller.ts`; only a draft is edited), a
 * stock movement, draft or booked (`movement.controller.ts`), and an inventory count in progress
 * (`inventory-count.controller.ts`; a completed one is not edited).
 */
export const DATE_LEAVES_NUMBER_YEAR = 'date_leaves_number_year'

/** A year a number's head names: `INV-2026` of `INV-2026-00012`, `CO-2026` of `CO-2026-00001`. */
const HEAD_YEAR = /-((?:19|20)\d{2})$/

/** The digits of a continuous series: ten (ЗДДС art. 114), never a yearly series' counter. */
const CONTINUOUS_DIGITS = 10

/**
 * The year a drawn number names (`<prefix>-<YYYY>-<digits>`), or null for one that names none: a continuous series,
 * also behind a prefix that happens to end in a year (`X-2024-0000000012`: ten digits are continuous, #1405 RV3 F4).
 */
export function yearOfNumber(number: unknown): number | null {
  if (typeof number !== 'string') return null
  const tail = number.slice(number.lastIndexOf('-') + 1)
  if (tail.length >= CONTINUOUS_DIGITS) return null
  const named = HEAD_YEAR.exec(numberPartsOf(number).numberHead)
  return named ? Number(named[1]) : null
}

/**
 * The refusal of a date that leaves its number's year, or null when it stays in it (or no new date is given, or it is
 * no date: the model's own check answers that). `number` is the document's drawn number, `stored` the date it holds,
 * `next` the date the edit sends.
 */
export async function dateLeavesNumberYear(orgId: string, number: unknown, stored: unknown, next: unknown): Promise<{ code: string; message: string; numberYear: number } | null> {
  if (next === undefined || next === null || next === '') return null
  const from = yearOfNumber(number)
  if (from === null) return null
  const zone = await orgTimeZone(orgId)
  const to = yearOfDay(next, zone)
  if (to === null || to === from) return null
  // The date's year is not moved (an untouched save, or one within the year it already holds): nothing new to refuse.
  if (to === yearOfDay(stored, zone)) return null
  return {
    code: DATE_LEAVES_NUMBER_YEAR,
    numberYear: from,
    message: `This document's number belongs to ${from}: its date must stay in ${from}. Issue a new document for ${to}.`,
  }
}
