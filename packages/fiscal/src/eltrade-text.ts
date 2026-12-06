/**
 * The text an Eltrade takes, and its limits from the protocol (v1.1.7). Split from `eltrade.ts`, which re-exports
 * what its callers read.
 */

/** A sale's name: two lines of this many characters (31h, `[<L1>][<Lf><L2>]`). */
export const ITEM_TEXT_MAX = 30
/** A line of free text, in a fiscal receipt (36h) or a service one (2Ah). */
export const FREE_TEXT_MAX = 46

/** Printable text: control characters would be read as field separators by the device. */
export function sanitizeDeviceText(text: string): string {
  return String(text ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ')
}

/** Split a product name over the two 30-character lines a sale may carry. */
export function splitItemText(name: string): [string, string | undefined] {
  const clean = sanitizeDeviceText(name).replace(/\s+/g, ' ').trim()
  if (clean.length <= ITEM_TEXT_MAX) return [clean, undefined]
  let cut = clean.lastIndexOf(' ', ITEM_TEXT_MAX)
  if (cut < ITEM_TEXT_MAX / 2) cut = ITEM_TEXT_MAX
  const first = clean.slice(0, cut).trim()
  const second = clean.slice(cut).trim().slice(0, ITEM_TEXT_MAX)
  return [first, second || undefined]
}

/** A quantity as a sale sends it: three decimals at most, none it does not need. */
export function formatQuantity(q: number): string {
  return String(Number(q.toFixed(3)))
}
