import { createHash } from 'node:crypto'

/**
 * A document's identity, independent of key order.
 *
 * ⚠ `JSON.stringify` of two equal documents can differ if the keys were inserted in a
 * different order, which happens across a schema change, a `$set` that added a field, or
 * simply a different mongoose version. Using raw stringify would report half the org as
 * `differing` and make the Inspect diff worthless. Sorting the keys is what makes "differs"
 * mean differs.
 */
function canonical(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
}

/** The hash of a bundle's row, as `JSON.parse` gives it. The reading process makes it (`bundle-reader.ts`). */
export const hashRow = (row: any): string => createHash('sha256').update(canonical(row)).digest('hex').slice(0, 16)

/**
 * Hash a live document the way the BUNDLE sees it.
 *
 * ⚠ The `JSON.parse(JSON.stringify(...))` is not defensive copying: it is the only way the
 * two sides are comparable. A bundle line is whatever `JSON.stringify` made of a lean
 * document (`backup-bundle.service.ts`): an `ObjectId` became a hex string, a `Date` became an
 * ISO string. A live lean document still holds the real BSON objects, and `Object.keys()` on
 * an `ObjectId` yields its internal buffer, so hashing the two directly compares a hex string
 * against a byte array and reports every single document as `differing`. Round-tripping the
 * live side through JSON puts both in the bundle's own representation.
 */
export const hashDoc = (doc: any): string => hashRow(JSON.parse(JSON.stringify(doc)))
