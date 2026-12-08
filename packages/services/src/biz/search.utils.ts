/**
 * Build a MongoDB-compatible search filter for multi-field, multi-keyword search.
 *
 * Strategy:
 * - If `lowered: { fieldsLowerMap }` is supplied, lowercase the keyword (locale-aware) and
 *   match against the lowered mirror fields with a plain regex (no `i` flag — Cyrillic case
 *   folding via the regex `i` flag is unreliable in MongoDB).
 * - Otherwise → use $regex with $options:'i' across the requested fields (ASCII-friendly).
 *
 * Multi-keyword: space-separated = AND (all keywords must match at least one field).
 */
import { anyWordStartPattern, escapeSearchRegex, homoglyphPattern, searchKeywords, wordBoundaryClass, wordStartPattern } from 'config/search-text'
import { SEARCH_FIELD_START_MARK } from 'db/plugins/search-field'

export interface BuildSearchFilterOptions {
  /**
   * When set, search runs against the lowered mirror fields. Map source field → mirror field.
   * Example: { name: 'nameLower', sku: 'skuLower' }. Pass the source `fields` array as well —
   * any source field absent from this map falls back to a regular case-insensitive regex.
   */
  lowered?: Record<string, string>
  /** Locale used for `String.prototype.toLocaleLowerCase`. Defaults to 'bg' for Cyrillic safety. */
  locale?: string
  /**
   * Treat Latin/Cyrillic look-alike letters as the same letter (`x`/`х`, `m`/`м`, `a`/`а`, …).
   * Product names mix both alphabets freely — „М8х20" may be typed with a Latin M or a
   * Cyrillic х, in the query or in the name — and the two are indistinguishable on screen.
   */
  homoglyphs?: boolean
  /**
   * FR-28.10: per keyword, in the order `searchKeywords` gives them, the ids of documents the keyword matches
   * through something that is not one of `fields` (an article's recorded supplier code lives on another collection).
   * They join that keyword's OR, so the search stays an AND of keywords each of which finds SOMETHING.
   */
  alsoIds?: string[][]
  /**
   * A word of one or two characters matches only where a word of the text starts (`config/search-text#wordStartPattern`,
   * owner 2026-12-07): the product searches, where `L` stood in every SKU of a `REGALPZ-` catalogue.
   */
  wordStarts?: boolean
  /**
   * Source fields a keyword of ANY length matches only where a word of the field starts (`anyWordStartPattern`): the
   * product's tariff code (owner, 2026-12-08), read from its start, or from a group's start when written in groups.
   */
  fromStart?: string[]
}

/**
 * The keywords of a search text, and the Latin/Cyrillic look-alike classes: FR-33.2 moved them to `config/search-text`,
 * which the screens that filter rows they hold read too, so a word matches the same rows on the server and on screen.
 */
export { searchKeywords }

export function buildSearchFilter(
  search: string,
  fields: string[],
  options?: BuildSearchFilterOptions,
): Record<string, any> {
  const keywords = searchKeywords(search)
  if (!keywords.length || !fields.length) return {}

  const lowered = options?.lowered
  const locale = options?.locale ?? 'bg'

  // With homoglyphs on, the keyword is lowercased on BOTH paths: the classes are lowercase, and
  // the non-lowered path's `i` flag folds the field side.
  const glyphs = options?.homoglyphs
    ? (k: string) => homoglyphPattern(escapeRegex(k.toLocaleLowerCase(locale)))
    : null
  // A short word starts a word of the text; the `i` flag of the non-lowered path folds the letters on either side.
  const start = (k: string) => (options?.wordStarts ? wordStartPattern(k.toLocaleLowerCase(locale)) : '')
  const bare = keywords.map(k => (glyphs ? glyphs(k) : escapeRegex(k)))
  const bareLower = lowered ? keywords.map(k => (glyphs ? glyphs(k) : escapeRegex(k.toLocaleLowerCase(locale)))) : bare
  const escaped = keywords.map((k, i) => start(k) + bare[i])
  const escapedLower = lowered ? keywords.map((k, i) => start(k) + bareLower[i]) : escaped
  // A field read only where its words start takes that before every keyword, whatever its length.
  const fromStart = new Set(options?.fromStart ?? [])
  const wordStart = (k: string) => anyWordStartPattern(k.toLocaleLowerCase(locale))

  const orClause = (idx: number) => {
    const clauses: Record<string, any>[] = fields.map(f => {
      const target = lowered?.[f]
      const first = fromStart.has(f)
      if (target) return { [target]: { $regex: first ? wordStart(keywords[idx]!) + bareLower[idx] : escapedLower[idx] } }
      return { [f]: { $regex: first ? wordStart(keywords[idx]!) + bare[idx] : escaped[idx], $options: 'i' } }
    })
    const also = options?.alsoIds?.[idx]
    if (also?.length) clauses.push({ _id: { $in: also } })
    return clauses
  }

  if (escaped.length === 1) {
    return { $or: orClause(0) }
  }

  return {
    $and: escaped.map((_, idx) => ({ $or: orClause(idx) })),
  }
}

/**
 * THE product search: every surface that finds products by typed text (inventory list, line-item
 * pickers, the POS terminal and the cash-sale terminal via `/trade/pos/catalog`) goes through
 * this, so a query finds the same products everywhere. Runs on the `*Lower` mirrors (Cyrillic
 * case folding) with Latin/Cyrillic look-alikes treated as equal.
 *
 * ⚠ Not the category (owner, 2026-12-08): typed text never matches an article by its category, which is chosen in the
 * screen's category filter instead (`category` on the product lists and pickers, `productCategory` on the movements
 * list). „болт" used to bring every article of a category named „Болтове", whatever the article's name; migration 0028
 * took the category out of the joined field. The `categoryLower` mirror is still kept by the lowered-fields plugin.
 */
export const PRODUCT_SEARCH_FIELDS = ['name', 'sku', 'barcode', 'description', 'code', 'tariffCode']
export const PRODUCT_SEARCH_LOWERED: Record<string, string> = {
  name: 'nameLower',
  sku: 'skuLower',
  barcode: 'barcodeLower',
  description: 'descriptionLower',
  // The previous system's article code (2026-12-07, the joined field's optional part) and the customs tariff number
  // (2026-12-08, owner: its `fromStart` part).
  code: 'codeLower',
  tariffCode: 'tariffCodeLower',
}

/**
 * The fields a keyword matches only where a word of them starts, whatever its length (owner, 2026-12-08): the tariff
 * code is read from its start („7318" finds 73181552, „1000" does not find 82051000), or from a group's start when it is
 * written in groups („15" finds „7318 15 95"). In the joined field it is the part after `SEARCH_FIELD_START_MARK`.
 */
export const PRODUCT_SEARCH_FROM_START = ['tariffCode']
const FROM_START = new Set(PRODUCT_SEARCH_FROM_START)
/** The mark as a pattern escape (`\x1e`): no control character is written into a query or its log. */
const MARK = `\\x${SEARCH_FIELD_START_MARK.charCodeAt(0).toString(16).padStart(2, '0')}`

export function buildProductSearchFilter(search: string, opts: { alsoIds?: string[][]; complete?: boolean } = {}): Record<string, any> {
  if (!productSearchFieldOn()) return legacyProductSearchFilter(search, opts)
  const keywords = searchKeywords(search)
  if (!keywords.length) return {}
  const clauses = keywords.map((k, idx) => {
    const lower = k.toLocaleLowerCase('bg')
    const bare = homoglyphPattern(escapeRegex(lower))
    // A word of one or two characters starts a word of the article's text (owner, 2026-12-07): the joined field's
    // separator, like any character that is neither letter nor digit, ends the part before it.
    const pattern = wordStartPattern(lower) + bare
    // The tariff code comes last, after its own mark, and is read only where a word of it starts (owner, 2026-12-08):
    // the keyword stands before the mark, as anywhere else, or right after it, or after a word's end past it. A field
    // without the mark (no tariff code, or a value written before the mark existed) is read whole by the first branch.
    const cls = wordBoundaryClass(lower)
    const joined = `^[^${MARK}]*?${pattern}|${MARK}${cls ? `(?:[^${MARK}]*?${cls})?` : `[^${MARK}]*?`}${bare}`
    const or: Record<string, any>[] = [{ [PRODUCT_SEARCH_FIELD]: { $regex: joined } }]
    // An article the field is not on yet (a raw driver write, a row from before the backfill) is read by its mirrors.
    // Only while the org has one (`complete`, `productSearchFieldComplete`): that branch reads documents, not keys.
    if (!opts.complete) {
      or.push({
        [PRODUCT_SEARCH_FIELD]: null,
        $or: Object.entries(PRODUCT_SEARCH_LOWERED).map(([source, mirror]) => ({ [mirror]: { $regex: FROM_START.has(source) ? anyWordStartPattern(lower) + bare : pattern } })),
      })
    }
    if (or.length === 1 && !opts.alsoIds?.[idx]?.length) return or[0]!
    const also = opts.alsoIds?.[idx]
    if (also?.length) or.push({ _id: { $in: also } })
    return { $or: or }
  })
  return clauses.length === 1 ? clauses[0]! : { $and: clauses }
}

/**
 * FR-30.11: the product search reads one field, `searchLower` (the mirrors joined by a character nobody types,
 * `db/plugins/search-field.ts`), with an index on `{ orgId, searchLower }`. A pattern is tested on the index's keys, so
 * a search reads only its matches, and a search without a match reads no article. The five-field search read every
 * article of the org, twice (the page and its count).
 *
 * The switch back (§5's rollback): `PRODUCT_SEARCH_FIELD=off` runs the five-field search, as before. The field is
 * harmless when it is not read.
 */
export const PRODUCT_SEARCH_FIELD = 'searchLower'
export const PRODUCT_SEARCH_INDEX = { orgId: 1, searchLower: 1, isActive: 1, _id: 1 } as const

export function productSearchFieldOn(): boolean {
  return process.env.PRODUCT_SEARCH_FIELD !== 'off'
}

/**
 * The per-field search (the five fields, the code since 2026-12-07 and the tariff code since 2026-12-08, read where its
 * words start): what FR-30.11's equivalence test holds the joined field to, and the switch back.
 */
export function legacyProductSearchFilter(search: string, opts: { alsoIds?: string[][] } = {}): Record<string, any> {
  return buildSearchFilter(search, PRODUCT_SEARCH_FIELDS, {
    lowered: PRODUCT_SEARCH_LOWERED, homoglyphs: true, wordStarts: true, alsoIds: opts.alsoIds, fromStart: PRODUCT_SEARCH_FROM_START,
  })
}

/** Escape regex special characters in a string. */
const escapeRegex = escapeSearchRegex
