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
/** How far an import is: documents with an outcome, and the files, while they are unpacked (#1690). */
export interface FencedProgress { done: number; of: number; files: { done: number; of: number } | null }
/** A file that did not fit the export; `here`: lgrai.app holds it all the same. The server's own list has no `here`. */
export interface LeftOutFile { path: string; size: number; coll: string; name?: string; here?: boolean }
export interface FencedExportRow {
  id: string
  nodeId: string
  nodeName: string | null
  import: { state: 'requested' | 'running' | 'done'; requestedAt: string | null; doneAt: string | null; tally: FencedTally | null; error: string | null; progress: FencedProgress | null } | null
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

/** The card's first words. ⚠ "Everything arrived" only when every file did too (#1690). */
export function introOf(ex: Pick<FencedExportRow, 'tooLarge' | 'import' | 'summary'>): string {
  if (ex.tooLarge) return 'servers.fenced.tooLarge'
  return `servers.fenced.intro${ex.import?.state === 'done' ? 'Imported' : ''}${ex.summary?.leftOut ? 'LeftOut' : ''}`
}

/** How far a running import is, a line each. */
export function progressLines(p: FencedProgress | null | undefined, t: Translate, count: (n: number) => string): string[] {
  if (!p) return []
  const say = (key: string, at: { done: number; of: number }) => t(`servers.fenced.import.${key}`, { done: count(at.done), of: count(at.of) })
  return [say('progress', p), ...(p.files ? [say('files', p.files)] : [])]
}

/**
 * The files that did not fit, as a CSV that Excel opens in the reader's language: it parts columns by `;` where a comma is the decimal
 * mark. A name that begins as a formula is text.
 */
export function leftOutCsv(files: readonly LeftOutFile[], t: Translate, te: Has, locale: string): string {
  const parted = locale.startsWith('en') ? ',' : ';'
  const cell = (v: string | number) => `"${String(v).replace(/^(?=[=+\-@\t\r])/, "'").replaceAll('"', '""')}"`
  const here = files.some(f => f.here !== undefined)
  const head = ['name', 'kind', 'size', 'path', ...(here ? ['here'] : [])].map(k => t(`servers.fenced.leftOutColumns.${k}`))
  const rows = files.map(f => [f.name ?? '', kindWords(f.coll, t, te), f.size, f.path, ...(here ? [t(f.here ? 'common.yes' : 'common.no')] : [])])
  return `\uFEFF${[head, ...rows].map(r => r.map(cell).join(parted)).join('\r\n')}\r\n`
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
