/**
 * Which article of the org each PlusMinus code belongs to (`scripts/import-product-codes.ts`). Pure: no database.
 *
 * A pulled stock snapshot (`storeAvailability_*.json`) names its articles by `<GROUP>:<name>`, and only the `СТОКИ:`
 * entries carry a `code`. LGR's article carries PlusMinus's name, with the leading article number (`0005 …`) kept, so
 * an entry is matched to an article by NAME, the way `compare-stock-api.ts` matches them (`snapshot-match.ts`):
 *   1. the folded name (`collapseName`). Where LGR has twins under it (several articles, the same name but for the
 *      spacing or the case), an entry takes the one spelled exactly as it is, as `matchSnapshot` pairs them;
 *   2. for what is left on both sides, the looser key (`looseName`: no label before the first colon, no quote marks).
 *
 * A code is never guessed. One name with several articles that its spelling does not tell apart, and one article named
 * by several entries, are ambiguous: nothing is written for them, and the entries are counted. An entry without a code
 * still takes part, so a twin without a code makes its article ambiguous rather than letting the other twin's code in.
 */
import { PRODUCT_CODE_MAX } from '../../packages/config/src/constants.js'
import { collapseName, looseName, snapshotName } from './snapshot-match.js'

export interface SnapshotCodeEntry {
  /** The snapshot's key, `<GROUP>:<name>`. */
  key: string
  /** The article's name: the key without `СТОКИ:` (another label is part of the name). */
  name: string
  /** The code, trimmed; '' when the entry carries none. */
  code: string
  /** Why the code is refused: not text (its leading zeros may be gone), longer than an article keeps, or two codes. */
  invalid?: 'not_text' | 'too_long' | 'conflict'
}

/** The product fields the matcher reads. */
export interface CodeProduct {
  name?: string | null
  code?: string | null
}

export type AmbiguousReason = 'several_products' | 'several_entries'

export interface AmbiguousMatch<P> {
  reason: AmbiguousReason
  /** Which pass met it: the folded name, or the looser key. */
  pass: 'name' | 'loose'
  entries: SnapshotCodeEntry[]
  products: P[]
}

export interface CodeWrite<P> {
  product: P
  /** The code the article holds now, as read (null: none). A write's filter holds the article to it. */
  from: string | null
  to: string
}

export interface CodeMatchCounts {
  /** Distinct entries of the snapshot (a key in several objects is one entry). */
  entries: number
  /** Entries carrying a code. Each is exactly one of: refused, matched, ambiguous, unmatched. */
  withCode: number
  refused: number
  matched: number
  /** Of `matched`: the article holds that code already. */
  alreadyEqual: number
  /** Of `matched`: the article has no code. */
  toSet: number
  /** Of `matched`: the article holds a different code (written only with `overwrite`). */
  toChange: number
  ambiguous: number
  unmatched: number
}

export interface CodeMatchPlan<P> {
  counts: CodeMatchCounts
  /** What a run that writes writes: every `toSet`, and the `toChange` ones with `overwrite`. */
  writes: CodeWrite<P>[]
  /** A different code the article keeps (no `overwrite`). */
  kept: CodeWrite<P>[]
  /** The ambiguous matches that involve a code. */
  ambiguous: AmbiguousMatch<P>[]
  /** Coded entries whose name no article carries. */
  unmatched: SnapshotCodeEntry[]
  /** Coded entries whose code is refused. */
  refused: SnapshotCodeEntry[]
}

/**
 * The entries of a snapshot: every object's (warehouse's) rows, one entry per key. The same key in two objects is the
 * same article; were it to carry two different codes, it would carry none it can be trusted with (`conflict`). A
 * code given in one object and absent in another is the code.
 */
export function snapshotCodeEntries(snapshot: unknown): SnapshotCodeEntry[] {
  const byKey = new Map<string, SnapshotCodeEntry>()
  const objects = snapshot && typeof snapshot === 'object' ? Object.values(snapshot as Record<string, unknown>) : []
  for (const rows of objects) {
    if (!rows || typeof rows !== 'object') continue
    for (const [key, row] of Object.entries(rows as Record<string, any>)) {
      const entry = readEntry(key, row)
      const seen = byKey.get(key)
      if (!seen) { byKey.set(key, entry); continue }
      if (!entry.code && !entry.invalid) continue
      if (!seen.code && !seen.invalid) { byKey.set(key, entry); continue }
      if (seen.code !== entry.code || seen.invalid !== entry.invalid) byKey.set(key, { ...seen, invalid: 'conflict' })
    }
  }
  return [...byKey.values()]
}

function readEntry(key: string, row: any): SnapshotCodeEntry {
  const name = snapshotName(key)
  const raw = row && typeof row === 'object' ? row.code : undefined
  if (raw === undefined || raw === null) return { key, name, code: '' }
  // A number has already lost what made it a code (0012 is 12): it is refused, not written.
  if (typeof raw !== 'string') return { key, name, code: String(raw), invalid: 'not_text' }
  const code = raw.trim()
  if (code.length > PRODUCT_CODE_MAX) return { key, name, code, invalid: 'too_long' }
  return { key, name, code }
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    const k = keyOf(item)
    if (!k) continue
    const list = out.get(k)
    if (list) list.push(item)
    else out.set(k, [item])
  }
  return out
}

/** The plan for an org: which article gets which code. `overwrite` also replaces a different code an article holds. */
export function matchProductCodes<P extends CodeProduct>(
  entries: SnapshotCodeEntry[],
  products: P[],
  opts: { overwrite?: boolean } = {},
): CodeMatchPlan<P> {
  const nameOf = (p: P) => String(p.name ?? '')
  const pairs: Array<[SnapshotCodeEntry, P]> = []
  const ambiguous: AmbiguousMatch<P>[] = []
  const unmatched: SnapshotCodeEntry[] = []
  const coded = (es: SnapshotCodeEntry[]) => es.filter((e) => e.code && !e.invalid)
  const ambiguousMatch = (reason: AmbiguousReason, pass: AmbiguousMatch<P>['pass'], es: SnapshotCodeEntry[], ps: P[]) => {
    // A group without a code to write changes nothing: it is not reported.
    if (coded(es).length) ambiguous.push({ reason, pass, entries: es, products: ps })
  }

  // 1. The folded name. A name that folds to nothing names nothing.
  const productsByName = groupBy(products, (p) => collapseName(nameOf(p)))
  const left: SnapshotCodeEntry[] = []
  const named = new Set<P>()
  for (const e of entries) if (!collapseName(e.name)) unmatched.push(e)
  for (const [key, es] of groupBy(entries, (e) => collapseName(e.name))) {
    const ps = productsByName.get(key)
    if (!ps) { left.push(...es); continue }
    for (const p of ps) named.add(p)
    if (ps.length === 1) {
      if (es.length === 1) pairs.push([es[0]!, ps[0]!])
      else ambiguousMatch('several_entries', 'name', es, ps)
      continue
    }
    // LGR twins: an entry takes the article spelled exactly as it is, when only it is, and only that entry names it.
    const exact = (e: SnapshotCodeEntry) => ps.filter((p) => nameOf(p).trim() === e.name.trim())
    const claims = new Map<P, number>()
    for (const e of es) for (const p of exact(e)) claims.set(p, (claims.get(p) ?? 0) + 1)
    const unresolved: SnapshotCodeEntry[] = []
    for (const e of es) {
      const hits = exact(e)
      if (hits.length === 1 && claims.get(hits[0]!) === 1) pairs.push([e, hits[0]!])
      else unresolved.push(e)
    }
    if (unresolved.length) ambiguousMatch('several_products', 'name', unresolved, ps)
  }

  // 2. The looser key, between what is left on both sides.
  const productsByLoose = groupBy(products.filter((p) => !named.has(p)), (p) => looseName(nameOf(p)))
  for (const [key, es] of groupBy(left, (e) => looseName(e.name))) {
    const ps = productsByLoose.get(key)
    if (!ps) { unmatched.push(...es); continue }
    if (ps.length === 1 && es.length === 1) pairs.push([es[0]!, ps[0]!])
    else ambiguousMatch(ps.length > 1 ? 'several_products' : 'several_entries', 'loose', es, ps)
  }
  // A name no key can be made of (only a label, or nothing): nothing carries it.
  for (const e of left) if (!looseName(e.name)) unmatched.push(e)

  const counts: CodeMatchCounts = {
    entries: entries.length, withCode: 0, refused: 0, matched: 0, alreadyEqual: 0, toSet: 0, toChange: 0, ambiguous: 0, unmatched: 0,
  }
  const refused = entries.filter((e) => e.code && e.invalid)
  for (const e of entries) if (e.code) counts.withCode++
  counts.refused = refused.length

  const writes: CodeWrite<P>[] = []
  const kept: CodeWrite<P>[] = []
  for (const [e, p] of pairs) {
    if (!e.code || e.invalid) continue
    counts.matched++
    const from = typeof p.code === 'string' ? p.code : null
    if (from === e.code) counts.alreadyEqual++
    else if (!from) { counts.toSet++; writes.push({ product: p, from, to: e.code }) }
    else {
      counts.toChange++
      if (opts.overwrite) writes.push({ product: p, from, to: e.code })
      else kept.push({ product: p, from, to: e.code })
    }
  }
  for (const a of ambiguous) counts.ambiguous += coded(a.entries).length
  const unmatchedCoded = coded(unmatched)
  counts.unmatched = unmatchedCoded.length

  return { counts, writes, kept, ambiguous, unmatched: unmatchedCoded, refused }
}
