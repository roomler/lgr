import type { InjectionKey, Ref } from 'vue'
import { AMOUNT_IN_WORDS_LABELS } from 'config/amount-in-words'

/**
 * #1808: a stored record's unsaved edit, kept under Pending Changes and opened again after the record may have changed.
 * Pure: `usePendingChanges` holds the form's side of it, `KeptRecordAlert` says it, `unit/kept-record.test.ts` holds it.
 *
 * No server is asked to compare: a page from before a deploy, an importer, the till and LGR Desktop name no revision and
 * go on saving as they did. The page knows by itself what its form was filled from, and reads the record again before it
 * writes a kept edit over it.
 */

/** What a kept edit says of the record it was made on (`PendingChangeEntry.record`), beside what its own form keeps. */
export interface MadeOn { stamp?: string; updatedAt?: string; status?: string }

/** The keys a form is filled from, as a tree; a leaf is a plain value. */
export type Shape = { [key: string]: Shape } | null

/** The shape of what a form holds. A list's is every key its rows have, one that is `undefined` too: it may be set later. */
export function shapeOf(value: unknown): Shape {
  const shape: { [key: string]: Shape } = {}
  const rows = Array.isArray(value) ? value : [value]
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    for (const [key, held] of Object.entries(row)) shape[key] = shape[key] ?? shapeOf(held)
  }
  return Object.keys(shape).length ? shape : null
}

/** What a read of the record holds under the form's own keys: what a reservation, a print or a stock move adds is not among them. */
function pick(raw: unknown, shape: Shape): unknown {
  if (Array.isArray(raw)) return raw.map(row => pick(row, shape))
  if (raw === null || typeof raw !== 'object') return raw ?? null
  // A reference read with its name (`{ _id, companyName }`) is the id it stands for.
  if (!shape) return (raw as { _id?: unknown })._id ?? raw
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(shape).sort()) out[key] = pick((raw as Record<string, unknown>)[key], shape[key]!)
  return out
}

/**
 * The form's fields the record keeps under another name (#1815), each with the record's own name or names; `null`: the
 * page's own, which the record does not hold. Unnamed, a colleague's change of such a field is not seen, and a save undoes
 * it: `unit/kept-record-names.test.ts` fails on a form's field that is neither the record's nor named here.
 */
export type HeldAs = Readonly<Record<string, string | readonly string[] | null>>

/** A record's times change with every write, whatever was written. */
const TIMES = ['updatedAt', 'createdAt', '__v']

/** A short text two reads of a record share while nobody changed what its form shows (cyrb53). */
export function stampOf(raw: unknown, shape: Shape, heldAs: HeldAs = {}): string {
  const compared: { [key: string]: Shape } = { status: null, ...shape }
  // A group of the form's own (an entry's `header`) gives each of its names its own shape.
  for (const [field, names] of Object.entries(heldAs)) {
    for (const name of [names ?? []].flat()) compared[name] = compared[name] ?? shape?.[field]?.[name] ?? null
  }
  for (const key of TIMES) delete compared[key]
  const text = JSON.stringify(pick(raw, compared))
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return `${(b >>> 0).toString(36)}-${(a >>> 0).toString(36)}`
}

/**
 * Whether the record was changed after the edit was made on it; null: nothing tells. ⚠ Never by the time the entry was kept:
 * that is this computer's clock, and it said „changed" of a person's own save while it was behind the server's (#1815). An
 * entry from before #1808 has nothing else, so the person is shown both.
 */
export function changedSince(on: MadeOn | undefined, now: MadeOn): boolean | null {
  if (on?.updatedAt && on.updatedAt === now.updatedAt) return false
  return on?.stamp ? on.stamp !== now.stamp : null
}

/** One value that differs. `name`: the article of a line; `null`: that side has no such line. */
export interface RecordDifference { field: string; name?: string; mine: unknown; now: unknown }

type Row = Record<string, unknown>
const LINE_FIELDS = ['quantity', 'countedQuantity', 'unitPrice', 'expectedUnitPrice', 'unitCost', 'discount', 'debit', 'credit']

/** A form's lines, a supplier order's groups counted through. */
function linesOf(data: Row): Row[] {
  const groups = Array.isArray(data.supplierGroups) ? (data.supplierGroups as Row[]).flatMap(g => (g.lines as Row[]) ?? []) : []
  return [...(Array.isArray(data.lines) ? (data.lines as Row[]) : []), ...groups].filter(l => l.productId || l.accountId)
}

/** A document's note without the amount in words, which follows its figures and is nobody's own change. */
const ownWords = (value: unknown) => (typeof value === 'string'
  ? value.split('\n').filter(line => !AMOUNT_IN_WORDS_LABELS.test(line.trim())).join('\n').trim()
  : value)

/** Where what the person kept and what is stored now differ, both as the form holds them. */
export function recordDifferences(mine: Row, now: Row): RecordDifference[] {
  const out: RecordDifference[] = []
  for (const key of Object.keys(mine)) {
    if (key.startsWith('_') || TIMES.includes(key) || key === 'lines' || key === 'supplierGroups') continue
    const [own, stored] = key === 'notes' || key === 'reason' ? [ownWords(mine[key]), ownWords(now[key])] : [mine[key], now[key]]
    if (JSON.stringify(own ?? '') !== JSON.stringify(stored ?? '')) out.push({ field: key, mine: own, now: stored })
  }
  const left = linesOf(now)
  const idOf = (l: Row) => String(l.productId || l.accountId)
  const nameOf = (l: Row) => String(l.description || l.productName || '')
  for (const line of linesOf(mine)) {
    const at = left.findIndex(l => idOf(l) === idOf(line))
    const stored = at < 0 ? undefined : left.splice(at, 1)[0]
    for (const field of LINE_FIELDS) {
      if (line[field] === undefined) continue
      if (!stored && field !== 'quantity' && field !== 'countedQuantity') continue
      if (!stored || Number(line[field] || 0) !== Number(stored[field] || 0)) out.push({ field, name: nameOf(line), mine: Number(line[field] || 0), now: stored ? Number(stored[field] || 0) : null })
    }
  }
  for (const l of left) out.push({ field: 'quantity', name: nameOf(l), mine: null, now: Number(l.quantity ?? l.countedQuantity ?? 0) })
  return out
}

export type HowKept = 'changed' | 'issued' | 'unknown'

/** What a form tells its shell of the kept edit it shows (`EntityFormShell`, `KeptRecordAlert`). */
export interface KeptRecord {
  /**
   * `changed`: the record was changed since, and a save waits for the person's choice; `issued`: and it is no draft any
   * more; `unknown`: nothing tells whether it was. `unsaved`: the record takes no such edit any more, so what is shown is saved by nothing.
   */
  state: Readonly<Ref<null | HowKept | 'unsaved'>>
  differences: Readonly<Ref<RecordDifference[]>>
  /** Moves when an action waited for the choice: the notice comes into view. */
  asked: Readonly<Ref<number>>
  /** The person has seen both and goes on with their own. */
  goOnWithMine: () => void
}
export const KEPT_RECORD: InjectionKey<KeptRecord> = Symbol('keptRecord')
