/**
 * FR-33.21 (#1833): what a barcode scanner types on a form's lines, told from what a person types.
 *
 * A scanner is a keyboard: it types its code a few milliseconds a key (2 to 15) and ends with Enter, or with nothing.
 * With the cursor left in a line's quantity, where every pick leaves it, the next code was that line's quantity.
 *
 * A run of keys is a scan by its pace AND by what it holds. The pace alone is not enough: „1200" and Enter at 40 ms a
 * key is a fast person. So:
 *
 * - **In a number field** eight characters and more are a scan when they hold a digit and no space, decimal sign or
 *   apostrophe, and are not a figure with its minus, its exponent or its currency behind it. So „1200", „1 234,50", „3,,50"
 *   and „12.50лв" are a person's at any pace.
 * - **In a field that takes text** (the article's search, a list's) eight digits and more are a scan. A code with
 *   letters is one only with Enter behind it: with none it may be a word, and the search shows it as for a person.
 * - **A code with letters**, in either, is one only at a scanner's own pace (`SCAN_PACE_MS`): a word typed at 60 ms a key
 *   is a word.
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
/** The slowest a scanner types, a key, on the average of a run: half of what the fastest person needs. */
export const SCAN_PACE_MS = 30
/**
 * A scanner may stop for a moment inside a code. Two runs with no longer a pause between them, each at its pace, are read
 * as one code: no person ends a figure and pulls the trigger in that time.
 */
export const SCAN_PAUSE_MS = 200
/** No key for this long ends a scan that has no Enter. */
export const SCAN_IDLE_MS = 120

/** What the field takes: a figure, or text it searches with. */
export type ScanField = 'number' | 'text'
/** What came behind the last key, within the pace. */
export type ScanEnd = 'enter' | 'tab' | 'idle'

const DIGITS = /^\d+$/
const FIGURE = /^[-+]?\d+(?:e[-+]?\d+)?$/i
const WITH_CURRENCY = /^[-+]?(?:[€$]?\d+|\d+(?:[€$]|лв|лева|bgn|lv|eur|евро|ден|mkd))$/i

/** `pace`: the average time between its keys, of a run of its own or of two with a pause between. */
export function isScannedCode(typed: string, field: ScanField, end: ScanEnd, pace = 0): boolean {
  if (typed.length < SCAN_MIN_CHARS) return false
  if (DIGITS.test(typed)) return true
  if (pace > SCAN_PACE_MS || /\s/.test(typed) || !/\d/.test(typed)) return false
  if (field === 'number') return !/[.,'’]/.test(typed) && !FIGURE.test(typed) && !WITH_CURRENCY.test(typed)
  return end === 'enter'
}

/** A run of keys: what was typed, and when its first and its last key were struck. */
export interface KeyRun {
  typed: string
  first: number
  last: number
}

/** The average time between the keys of these runs, the pauses between the runs left out. One key alone has no pace: 0. */
export function paceOf(...runs: KeyRun[]): number {
  const gaps = runs.reduce((n, r) => n + r.typed.length - 1, 0)
  return gaps ? runs.reduce((ms, r) => ms + r.last - r.first, 0) / gaps : 0
}
