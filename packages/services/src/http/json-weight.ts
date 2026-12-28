/**
 * What a JSON text will take in memory once it is parsed, counted over its bytes before anything parses it.
 *
 * The size of a text does not say it: an empty object is 2 letters and takes 84 bytes, and an object whose key is a
 * number below 1,000 gets a row of places up to it. This is one pass over the bytes, without a copy, and it stops as
 * soon as the limit is passed.
 *
 * The numbers are measured on Bun 1.4.4 (`JSON.parse`, the process's peak, 2026-12-28) and rounded up. ⚠ They are the
 * engine's: measure again when Bun is raised (`tests/src/unit/json-weight.test.ts` holds the rows).
 */

/** An object or an array, empty or not (measured 84 to 90). */
const CONTAINER = 90
/** A value in an array or an object: its place, with what a growing array leaves behind (measured 13). */
const VALUE = 16
/** A text beside its letters (measured 21 for an empty one, its place included). */
const STRING = 48
/** A key that no earlier object had at this place among its keys: the engine keeps a shape for each (measured 142 to 187). */
const SHAPE = 190
/** A key below 1,000 takes the places up to it, 8 bytes each (measured 8,360 for 999); from 1,000 on, a table (315). */
const PLACE = 8.4
const PLACES_BELOW = 1000
const FIRST_PLACE = 180
const TABLE = 330

/** No document of ours is nested a quarter as deep; what walks a parsed body does it a level at a time. */
export const JSON_DEPTH_MAX = 100

export interface JsonWeight {
  /** Bytes in memory, the text itself included. */
  weight: number
  /** Objects and arrays in it: what a route makes of each costs far more than the parsed one. */
  objects: number
  /** Why it is refused, or null: more than the limit, or nested too deep. */
  over: 'weight' | 'depth' | null
}

const QUOTE = 34, BACKSLASH = 92, OPEN = 123, CLOSE = 125, OPEN_LIST = 91, CLOSE_LIST = 93, COMMA = 44
/** Three digits, each written as an escape of six letters. */
const LONGEST_SMALL_KEY = 18
/** Different in each process, so that nobody can choose keys that look like ones already seen. */
const SEED = crypto.getRandomValues(new Int32Array(1))[0]!

/** What a key that is a number costs, or 0 for one that is not: `from` and `to` are the bytes between its quotes. */
function digitKey(b: Uint8Array, from: number, to: number, escaped: boolean): number {
  const n = to - from
  if (n === 0) return 0
  if (escaped) {
    if (n > LONGEST_SMALL_KEY) return 0
    let key: unknown
    try { key = JSON.parse(`"${new TextDecoder().decode(b.subarray(from, to))}"`) } catch { return 0 }
    if (typeof key !== 'string') return 0
    const plain = new TextEncoder().encode(key)
    return digitKey(plain, 0, plain.length, false)
  }
  if (n > 10 || (n > 1 && b[from] === 48)) return 0
  let value = 0
  for (let i = from; i < to; i++) {
    const d = b[i]! - 48
    if (d < 0 || d > 9) return 0
    value = value * 10 + d
  }
  return value < PLACES_BELOW ? FIRST_PLACE + value * PLACE : TABLE
}

export function weighJson(b: Uint8Array, limit: number): JsonWeight {
  const n = b.length
  const isObject = new Uint8Array(JSON_DEPTH_MAX + 1)
  const shape = new Int32Array(JSON_DEPTH_MAX + 1)
  const seen = new Set<number>()
  let weight = n, objects = 0, depth = 0, key = false, wide = false
  for (let i = 0; i < n; i++) {
    const c = b[i]!
    if (c === QUOTE) {
      const from = i + 1
      let escaped = false, letters = 0
      let h = key ? shape[depth]! ^ SEED : 0
      for (i = from; i < n; i++) {
        const s = b[i]!
        if (s === QUOTE) break
        if (s === BACKSLASH) {
          escaped = true
          if (b[i + 1] === 117) wide = true
          i++
        }
        letters |= s
        if (key) { h = Math.imul(h ^ s, 0x5bd1e995); h ^= h >>> 13 }
      }
      const length = i - from
      if (letters > 127) wide = true
      if (key) {
        key = false
        const digits = digitKey(b, from, i, escaped)
        if (digits) weight += digits
        else {
          h = Math.imul(h ^ length, 0x5bd1e995) ^ (h >>> 15)
          shape[depth] = h
          if (!seen.has(h)) { seen.add(h); weight += SHAPE + length }
        }
      } else weight += STRING + (letters > 127 || escaped ? 2 * length : length)
    } else if (c === COMMA) {
      weight += VALUE
      key = isObject[depth] === 1
    } else if (c === OPEN || c === OPEN_LIST) {
      weight += CONTAINER + VALUE
      objects++
      if (++depth > JSON_DEPTH_MAX) return { weight, objects, over: 'depth' }
      key = c === OPEN
      isObject[depth] = key ? 1 : 0
      shape[depth] = 0
    } else if (c === CLOSE || c === CLOSE_LIST) {
      if (depth > 0) depth--
      key = false
    }
    if (weight > limit) return { weight, objects, over: 'weight' }
  }
  // The text as `JSON.parse` takes it: a byte a letter, or two where any letter needs them.
  weight += wide ? 2 * n : n
  return { weight, objects, over: weight > limit ? 'weight' : null }
}

/**
 * The same for a BSON document (a mirror's page and its rows): only what its bytes do not already bound, which is a
 * key that is a number. Its lists have such keys by design, and those are the list's own places.
 */
export function bsonKeysTooHeavy(b: Uint8Array, limit: number): boolean {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let weight = 0
  /** The bytes of a value of this type at `i`, or -1 for one this does not know: the decoder then says what is wrong. */
  const sizeAt = (type: number, i: number): number => {
    switch (type) {
      case 0x01: case 0x09: case 0x11: case 0x12: return 8
      case 0x02: case 0x0d: case 0x0e: return 4 + view.getInt32(i, true)
      case 0x05: return 5 + view.getInt32(i, true)
      case 0x06: case 0x0a: case 0x7f: case 0xff: return 0
      case 0x07: return 12
      case 0x08: return 1
      case 0x0b: { const a = b.indexOf(0, i); return a < 0 ? -1 : b.indexOf(0, a + 1) + 1 - i }
      case 0x0c: return 16 + view.getInt32(i, true)
      case 0x0f: return view.getInt32(i, true)
      case 0x10: return 4
      case 0x13: return 16
      default: return -1
    }
  }
  const ends: number[] = [], lists: boolean[] = []
  let i = 4
  ends.push(b.length); lists.push(false)
  try {
    while (ends.length && i < b.length) {
      const type = b[i++]!
      if (type === 0) { i = ends.pop()!; lists.pop(); continue }
      const from = i
      i = b.indexOf(0, i)
      if (i < 0) return false
      if (!lists[lists.length - 1]) weight += digitKey(b, from, i, false)
      weight += VALUE
      if (weight > limit) return true
      i++
      if (type === 0x03 || type === 0x04) {
        weight += CONTAINER
        if (ends.length >= 2 * JSON_DEPTH_MAX) return true
        ends.push(i + view.getInt32(i, true)); lists.push(type === 0x04)
        i += 4
        continue
      }
      const size = sizeAt(type, i)
      if (size < 0) return false
      i += size
    }
  } catch {
    return false // cut short: the decoder says so
  }
  return false
}
