/** What a replaced server did after the cutoff, as the Servers page reads it (FR-20.84): `GET /moves/fenced-exports`. */
export interface FencedLegal {
  id: string
  number?: string
  type?: string
  issueDate?: string
  total?: number
  currency?: string
  onGlobal: 'absent' | 'deleted_here' | 'same' | 'same_id' | 'collision'
  collidesWith?: { number: string }
  imported?: { outcome: 'imported' | 'skipped' | 'failed'; reason?: string; detail?: string }
  /** #1694: left or not booked by the import, or its number is another document's too. */
  needsPerson?: boolean
}
export interface FencedTally { broughtIn: number; here: number; person: number; notBooked: number; nobody: number }
export interface FencedOther { coll: string; outcome: string; reason: string; n: number; names: string[] }
export interface FencedExportRow {
  id: string
  nodeId: string
  nodeName: string | null
  import: { state: 'requested' | 'running' | 'done'; requestedAt: string | null; doneAt: string | null; tally: FencedTally | null; error: string | null } | null
  state: 'receiving' | 'received' | 'refused'
  /** #1690: refused by its size alone, with nothing of it taken. */
  tooLarge?: boolean
  size: number
  received: number
  receivedAt: string | null
  /** #1681: it holds every document of the org; a deletion may be missing from it. */
  everything?: boolean
  error: string | null
  summary: { documents: number; deleted: number; files: number; missingFiles: number; leftOut?: { files: number; bytes: number } | null; byColl?: Record<string, number>; legalTruncated: boolean } | null
  legal: FencedLegal[]
  others?: FencedOther[]
  collisions: number
}

type Translate = (key: string, params?: Record<string, unknown>) => string
type Has = (key: string) => boolean

/** A size a person reads: gigabytes from one up, megabytes below, and never 0 of what is there. */
export function sizeWords(bytes: number, format: (n: number, opts?: { maxDecimals: number }) => string): string {
  const mb = bytes / 1024 ** 2
  return mb >= 1024 ? `${format(mb / 1024, { maxDecimals: 1 })} GB` : `${format(Math.max(1, Math.round(mb)))} MB`
}

/** The import's result in two lines: the four numbers, and what needs nobody, only when there is some. */
export function tallyLines(tally: FencedTally | null | undefined, t: Translate, count: (n: number) => string): string[] {
  if (!tally) return []
  const n = (k: keyof FencedTally) => count(tally[k])
  const numbers = t('servers.fenced.import.counts', { broughtIn: n('broughtIn'), here: n('here'), person: n('person'), notBooked: n('notBooked') })
  return tally.nobody ? [numbers, t('servers.fenced.import.nobody', { nobody: n('nobody') })] : [numbers]
}

/** Why, in the reader's language; a reason of a later lgrai.app as it comes. */
export const reasonWords = (reason: string | undefined, t: Translate, te: Has) => (reason ? (te(`servers.fenced.reason.${reason}`) ? t(`servers.fenced.reason.${reason}`) : reason) : '')

/** A kind of document by its name; one without a name of its own by the collection's. */
export const kindWords = (coll: string, t: Translate, te: Has) => (te(`servers.fenced.kind.${coll}`) ? t(`servers.fenced.kind.${coll}`) : t('servers.fenced.kindOther', { kind: coll }))

/** What a sale's outcome says. One whose booking stopped half-way IS in the books, and its chip must not read "Not booked". */
export function outcomeOf(l: FencedLegal): { key: string; color: string } | null {
  const i = l.imported
  if (!i) return null
  if (i.reason === 'booked_in_part') return { key: 'partly', color: 'warning' }
  if (i.outcome === 'imported') return i.reason === 'already_here' ? { key: 'here', color: 'default' } : { key: 'imported', color: 'success' }
  return i.outcome === 'failed' ? { key: 'failed', color: 'error' } : { key: 'skipped', color: 'warning' }
}
/** A reason worth a line under the outcome: not of a sale that is simply here. */
export const saysWhy = (l: FencedLegal) => !!l.imported?.reason && l.imported.reason !== 'already_here'
