/**
 * FR-33.2: how a typed search text matches, in one place for the server and the screens.
 *
 * - **Words.** A search text is its whitespace-separated words, and a text matches when it holds every one of them.
 *   A word of one or two characters must start a word of the text (`wordStartPattern`, owner 2026-12-07).
 * - **Case.** Both sides are lowercased with the Bulgarian locale, as the lowered mirrors are (`loweredFieldsPlugin`).
 * - **Look-alikes.** A Latin and a Cyrillic letter that look the same are one letter (`x`/`х`, `m`/`м`, `a`/`а`, …).
 *   Product names mix both alphabets freely: „М8х20" may be typed with a Latin M or a Cyrillic х, in the query or in
 *   the name, and the two are indistinguishable on screen.
 *
 * The server's product search (`services/biz/search.utils.ts`) turns a word into a pattern of letter classes
 * (`homoglyphPattern`); a screen that filters rows it already holds (the stock count's lines) folds both sides to one
 * letter (`searchTextMatcher`). Both read `HOMOGLYPH_PAIRS`, and `unit/search-text.test.ts` holds them to the same
 * answers on a fixed word list.
 *
 * Import-pure: the API and the web app import it.
 */

/** The locale both sides are lowercased with, as the lowered mirrors are. */
export const SEARCH_LOCALE = 'bg'

/**
 * Lowercase Latin ↔ Cyrillic pairs that render identically (or nearly) once lowercased from
 * their look-alike capitals (A/А, B/В, C/С, E/Е, H/Н, K/К, M/М, O/О, P/Р, T/Т, X/Х, Y/У).
 */
export const HOMOGLYPH_PAIRS: ReadonlyArray<readonly [latin: string, cyrillic: string]> = [
  ['a', 'а'], ['b', 'в'], ['c', 'с'], ['e', 'е'], ['h', 'н'], ['k', 'к'],
  ['m', 'м'], ['o', 'о'], ['p', 'р'], ['t', 'т'], ['x', 'х'], ['y', 'у'],
]

/** Each look-alike letter, either alphabet, to its regex class (`[aа]`). */
const HOMOGLYPH_CLASS: Record<string, string> = {}
/** Each look-alike letter, either alphabet, to its Latin one. */
const HOMOGLYPH_FOLD: Record<string, string> = {}
for (const [lat, cyr] of HOMOGLYPH_PAIRS) {
  HOMOGLYPH_CLASS[lat] = `[${lat}${cyr}]`
  HOMOGLYPH_CLASS[cyr] = `[${lat}${cyr}]`
  HOMOGLYPH_FOLD[cyr] = lat
}

/** The keywords of a search text: whitespace-separated, none empty. */
export function searchKeywords(search: string): string[] {
  return search.trim().split(/\s+/).filter(Boolean)
}

/**
 * Owner, 2026-12-07: a word of one or two characters is a word of the text, or the start of one, and never two
 * characters inside another word. Matched anywhere, such a word was in nearly every article: the `L` of „L БОЛТ М12" is
 * in every SKU of an org whose codes begin `REGALPZ-`, so the search found exactly what „БОЛТ М12" finds and read as an
 * OR (`AL`, `PZ` and, in another shop, `SF` likewise). A longer word still matches anywhere („нарезен" finds
 * „самонарезен", „12х80" finds „М12Х80").
 *
 * A word starts at the start of the text, after anything that is neither a letter nor a digit (a space, „-", „/", „.",
 * the joined search field's separator), and where letters and digits meet: „М12Х80" is М·12·Х·80, so „12", „80", „х"
 * and „м1" find it, and the „l" of „regalpz" or of „bl" is no word's start.
 */
export const SHORT_WORD_LENGTH = 2

/** The letters a word is made of, as the body of a regex class: Latin, Latin-1 and Cyrillic, lowercased. */
const LETTERS = 'a-zà-ÿа-џ'
const LETTER = new RegExp(`^[${LETTERS}]`)
const DIGIT = /^[0-9]/

/**
 * What must stand before a lowercased keyword for it to start a word there, as a regex, or '' when it may stand
 * anywhere: a word longer than `SHORT_WORD_LENGTH`, or one that starts with neither a letter nor a digit. Both sides
 * read it: the server puts it before the keyword's pattern, the screens before the folded keyword.
 */
export function wordStartPattern(keywordLower: string): string {
  if ([...keywordLower].length > SHORT_WORD_LENGTH) return ''
  return anyWordStartPattern(keywordLower)
}

/**
 * The character that ends a word before a lowercased keyword, as a regex class (`[^0-9]` before digits, any non-letter
 * before letters), or null for a keyword that starts with neither: it may stand anywhere.
 */
export function wordBoundaryClass(keywordLower: string): string | null {
  if (DIGIT.test(keywordLower)) return '[^0-9]'
  if (LETTER.test(keywordLower)) return `[^${LETTERS}]`
  return null
}

/**
 * `wordStartPattern` for a keyword of ANY length: what a field read only where its words start needs before it. The
 * product's tariff code is one (owner, 2026-12-08): „7318" finds 73181552 and „1000" does not find 82051000, and a code
 * written in groups („7318 15 95") is found by each group's start.
 */
export function anyWordStartPattern(keywordLower: string): string {
  const cls = wordBoundaryClass(keywordLower)
  return cls ? `(?:^|${cls})` : ''
}

/** A keyword as a regex that matches it literally. */
export function escapeSearchRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Expand look-alike letters of an already-escaped, lowercased keyword into character classes. */
export function homoglyphPattern(escapedLower: string): string {
  let out = ''
  for (const ch of escapedLower) out += HOMOGLYPH_CLASS[ch] ?? ch
  return out
}

/** A text lowercased, with each look-alike letter read as its Latin one: two texts that look alike fold alike. */
export function foldSearchText(text: string): string {
  let out = ''
  for (const ch of text.toLocaleLowerCase(SEARCH_LOCALE)) out += HOMOGLYPH_FOLD[ch] ?? ch
  return out
}

/**
 * A test of a text against a search: true when the text holds every word, in any case, look-alikes as one letter, a
 * short word only where a word starts (`wordStartPattern`). The search is folded once, so a screen can test thousands
 * of rows with it. An empty search is `null`: nothing to test.
 */
export function searchTextMatcher(search: string | null | undefined): ((text: string) => boolean) | null {
  const words = searchKeywords(search || '').map(foldSearchText)
  if (!words.length) return null
  const tests = words.map((w) => {
    const start = wordStartPattern(w)
    if (!start) return (folded: string) => folded.includes(w)
    const pattern = new RegExp(start + escapeSearchRegex(w))
    return (folded: string) => pattern.test(folded)
  })
  return (text: string) => {
    const folded = foldSearchText(text)
    return tests.every((test) => test(folded))
  }
}
