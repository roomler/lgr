import { numberPartsOf } from 'db/plugins/invoice-number-parts'
import { orgTimeZone, yearOfDay } from './org-day.js'

/**
 * #1402: an edit may not move a numbered document's date out of its number's year. The number was drawn from that
 * year's series (`org-day.ts#numberYear`), and a date in another year would leave the two disagreeing: in the books,
 * in the VAT period and in the series a person checks. A change within the year stays allowed; a draft, which holds no
 * number of its series yet, is not asked (the caller decides what is numbered).
 *
 * Applied to a document's edit (`document/update-document.service.ts`) and a cash or payment order's
 * (`cash-order.controller.ts`, `payment-order.controller.ts`).
 */
export const DATE_LEAVES_NUMBER_YEAR = 'date_leaves_number_year'

/** A year a number's head names: `INV-2026` of `INV-2026-00012`, `CO-2026` of `CO-2026-00001`. */
const HEAD_YEAR = /-((?:19|20)\d{2})$/

/**
 * The year a drawn number belongs to: the one it names (`<prefix>-<YYYY>-<digits>`), or, for a number that names none
 * (a continuous series), the year of the date it holds now, in the org's zone, which is the date it was drawn for.
 */
export function yearOfNumber(number: unknown, storedDay: unknown, zone: string): number | null {
  const named = HEAD_YEAR.exec(numberPartsOf(number).numberHead)
  return named ? Number(named[1]) : yearOfDay(storedDay, zone)
}

/**
 * The refusal of a date that leaves its number's year, or null when it stays in it (or no new date is given, or it is
 * no date: the model's own check answers that). `number` is the document's drawn number, `stored` the date it holds,
 * `next` the date the edit sends.
 */
export async function dateLeavesNumberYear(orgId: string, number: unknown, stored: unknown, next: unknown): Promise<{ code: string; message: string; numberYear: number } | null> {
  if (next === undefined || next === null || next === '') return null
  const zone = await orgTimeZone(orgId)
  const to = yearOfDay(next, zone)
  const from = yearOfNumber(number, stored, zone)
  if (to === null || from === null || to === from) return null
  return {
    code: DATE_LEAVES_NUMBER_YEAR,
    numberYear: from,
    message: `This document's number belongs to ${from}: its date must stay in ${from}. Issue a new document for ${to}.`,
  }
}
