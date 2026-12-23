/**
 * A contact's company number (the ЕИК) is one field, `taxNumber` (#1588; owner, 2026-12-23). Until then `taxId` held it
 * too: the importers filled both, the form's look-up filled `taxNumber`, and the prints read `taxId`.
 *
 * What a row in the old shape (an older backup) holds as its number. The one there is; of two spellings of one number,
 * its digits; of two numbers, the one the VAT number names, else the only one that has a company's or a person's number
 * of digits, else `taxNumber`, the box labelled with the ЕИК.
 *
 * Migration `0038-contact-tax-number` carries its own copy, as a released step never changes with the code.
 */
export interface OldContactNumbers {
  taxId?: unknown
  taxNumber?: unknown
  vatNumber?: unknown
}

const text = (v: unknown) => String(v ?? '').trim()
const bare = (v: unknown) => text(v).toUpperCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/^BG(?=\d+$)/, '')
/** 9 and 13 digits: a company and its branch. 10: a person. */
const whole = (n: string) => /^(\d{9,10}|\d{13})$/.test(n)

export function contactTaxNumber(c: OldContactNumbers): string {
  const id = text(c.taxId)
  const number = text(c.taxNumber)
  if (!id || !number || id === number) return number || id
  const [a, b] = [bare(id), bare(number)]
  if (a === b) return whole(b) ? b : number
  const vat = bare(c.vatNumber)
  if (vat && vat === b) return number
  if (vat && vat === a) return whole(a) ? a : id
  return whole(a) && !whole(b) ? a : number
}

/** A contact's row as this release stores it: `taxNumber` alone. A row without the old fields is returned as it is. */
export function withOneTaxNumber<T extends Record<string, any>>(row: T): T {
  if (!('taxId' in row) && !('taxIdLower' in row)) return row
  const { taxId: _id, taxIdLower: _lower, ...rest } = row
  const taxNumber = contactTaxNumber(row)
  return { ...rest, ...(taxNumber ? { taxNumber } : {}) } as unknown as T
}
