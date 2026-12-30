/**
 * FR-33.21 (#1833): what a barcode scanner types on a form's lines, told from what a person types.
 *
 * A scanner is a keyboard: it types its code a few milliseconds a key (2 to 15) and ends with Enter, or with nothing.
 * With the cursor left in a line's quantity, where every pick leaves it, the next code was that line's quantity.
 *
 * A run of keys is a scan by its pace AND by what it holds. The pace alone is not enough: „1200" and Enter at 40 ms a
 * key is a fast person. So:
 *
 * - **In a number field** a figure of up to seven digits, one with a decimal point or comma, and one with a minus are
 *   a person's, at any pace. Eight digits and more, or four characters and more that are no figure, are a scan.
 * - **In a field that takes text** (the article's search, a list's) eight digits and more are a scan. A code with
 *   letters is one only with Enter behind it: with none it may be a word, and the search shows it as for a person.
 *
 * No DOM in here: `unit/scan-burst.test.ts`.
 */

/**
 * The longest pause between two keys of one scan, and between its last key and its Enter. Longer in a number field: what
 * a scan is there says its text, and a code cut in two by a slow scanner would leave its first figures as the quantity.
 */
export const SCAN_KEY_GAP_MS: Record<ScanField, number> = { number: 80, text: 50 }
/** In a text field, a run this soon after typed keys goes on with them: „Болт 12345678" is one text, and a person's. */
export const TYPED_ON_MS = 1000
/** The shortest code: an EAN-8. A person never types eight figures at a scanner's pace. */
export const SCAN_MIN_CHARS = 8
/** In a number field, the shortest run that is no figure at all. */
const SCAN_MIN_LETTERS = 4
/** No key for this long ends a scan that has no Enter. */
export const SCAN_IDLE_MS = 120

/** What the field takes: a figure, or text it searches with. */
export type ScanField = 'number' | 'text'
/** What came behind the last key, within the pace. */
export type ScanEnd = 'enter' | 'tab' | 'idle'

const DIGITS = /^\d+$/
const FIGURE = /^[-+]?\d*(?:[.,]\d*)?$/

export function isScannedCode(typed: string, field: ScanField, end: ScanEnd): boolean {
  if (DIGITS.test(typed)) return typed.length >= SCAN_MIN_CHARS
  if (field === 'number') return !FIGURE.test(typed) && typed.length >= SCAN_MIN_LETTERS && !/^\d+e[-+]?\d+$/i.test(typed)
  return end === 'enter' && typed.length >= SCAN_MIN_CHARS && !/\s/.test(typed) && /\d/.test(typed)
}
