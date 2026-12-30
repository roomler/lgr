/**
 * FR-20, B42: what the server's status page says of the old copy an organization left on this server when it moved
 * away, and of its removal asked for here (`GET /server/old-copy`). Whether the card is there, a request's line by its
 * phase, the last try to tell lgrai.app, what a removal took, a refused request by its code, and whether the name
 * typed to ask is the copy's. The view places what these return and decides nothing of its own.
 */
import type { useI18n } from 'vue-i18n'
import { sizeWords } from './fenced-exports'

type Translate = ReturnType<typeof useI18n>['t']

/** The last try to tell lgrai.app of a removal: the status it answered, null when nothing answered, and its code. */
export interface OldCopyReportTry {
  triedAt?: string | null
  status?: number | null
  code?: string | null
}

/** What a removal took from one collection. */
export interface OldCopyCollection {
  name: string
  count: number
}

/** A request to remove the old copy, as the route answers it. A refusal's `words` are the server's own sentence. */
export interface OldCopyRequest {
  requestId: string
  phase: string
  requestedAt?: string | null
  by?: string | null
  refusal?: { code?: string | null; words?: string | null } | null
  removedAt?: string | null
  documents?: OldCopyCollection[] | null
  heardAt?: string | null
  reportTry?: OldCopyReportTry | null
}

/**
 * The old copy as the route answers it. `state` is `lives_here` where the organization lives on this server, `moving`
 * while a move or a restore holds its home, `fenced` where this server fenced it when lgrai.app's copy was promoted,
 * `nothing_here` where this server's database holds nothing of it, and `removable` where it still holds the copy.
 * `open` is the request under way, `last` the newest finished one.
 */
export interface OldCopy {
  state: string
  name?: string | null
  open?: OldCopyRequest | null
  last?: OldCopyRequest | null
  /** #1690: the export of what the organization did here after lgrai.app took it over. */
  sent?: { state: 'no_room' | 'no_room_there' | 'sending' | 'sent' | 'refused'; size: number; leftOut?: { files: number; bytes: number } | null } | null
}

/** The refusals the page says in its own words. Any other says the server's message. */
const REFUSED = new Set(['name_differs', 'lives_here', 'moving', 'fenced', 'nothing_here', 'already_requested'])

/** What became of what the organization did here after lgrai.app took it over: a line, and for the files that stayed theirs and how to bring one over. */
export function oldCopySent(sent: OldCopy['sent'], t: Translate, format: Parameters<typeof sizeWords>[1]): string[] {
  if (!sent) return []
  const lines = [t(`serverStatus.oldCopy.sent.${sent.state}`, { size: sizeWords(sent.size, format) })]
  // Only a sent export says that every document went (#1766).
  if (sent.leftOut) lines.push(t(sent.state === 'sent' ? 'serverStatus.oldCopy.sent.leftOut' : 'serverStatus.oldCopy.sent.leftOutYet', { n: format(sent.leftOut.files), size: sizeWords(sent.leftOut.bytes, format) }), t('serverStatus.oldCopy.sent.how'))
  return lines
}

/** Whether the card is there: once the read answered, unless the organization lives here and no removal was asked for. */
export function oldCopyShown(copy: OldCopy | null | undefined): boolean {
  if (!copy) return false
  return copy.state !== 'lives_here' || !!copy.open || !!copy.last
}

/**
 * A request's line by its phase. A removal is said apart by whether lgrai.app has heard of it yet, and a refusal says
 * the server's own words. A request carries no time of its refusal, so a refused one says when it was asked for.
 */
export function oldCopyLine(req: OldCopyRequest, t: Translate, when: (v: string) => string): string {
  const time = (v?: string | null) => (v ? when(v) : '')
  const by = req.by || t('serverStatus.oldCopy.byUnknown')
  switch (req.phase) {
    case 'requested':
      return t('serverStatus.oldCopy.phase.requested', { when: time(req.requestedAt), by })
    case 'confirmed':
      return t('serverStatus.oldCopy.phase.confirmed')
    case 'removing':
      return t('serverStatus.oldCopy.phase.removing')
    case 'removed':
      if (req.heardAt) return t('serverStatus.oldCopy.phase.removedHeard', { when: time(req.removedAt), by, heard: time(req.heardAt) })
      return t('serverStatus.oldCopy.phase.removedNotHeard', { when: time(req.removedAt) })
    case 'refused':
      return t('serverStatus.oldCopy.phase.refused', { when: time(req.requestedAt), why: req.refusal?.words || req.refusal?.code || '' })
    default:
      return req.phase
  }
}

/** The last try to tell lgrai.app, null before the first: the status it answered with its code, or no answer. */
export function oldCopyLastTry(tried: OldCopyReportTry | null | undefined, t: Translate, when: (v: string) => string): string | null {
  if (!tried) return null
  const status = tried.status === null || tried.status === undefined ? t('serverStatus.oldCopy.noAnswer') : String(tried.status)
  const answer = tried.code ? `${status} (${tried.code})` : status
  return t('serverStatus.oldCopy.lastTry', { when: tried.triedAt ? when(tried.triedAt) : '', answer })
}

/** What a removal took: the documents of every collection it lists, summed, and how many collections. */
export function oldCopyDocuments(documents: OldCopyCollection[] | null | undefined, t: Translate): string {
  const list = documents ?? []
  const count = list.reduce((sum, d) => sum + (Number(d.count) || 0), 0)
  return t('serverStatus.oldCopy.documents', { count, collections: list.length })
}

/** The words of a refused request, from the body the server answered it with. */
export function oldCopyRefusal(body: { code?: string | null; message?: string | null } | null | undefined, t: Translate): string {
  if (body?.code && REFUSED.has(body.code)) return t(`serverStatus.oldCopy.refused.${body.code}`)
  return body?.message || t('serverStatus.kept.failed')
}

/** Whether the name typed to ask is the organization's name in the copy, spaces around it aside. */
export function oldCopyNameMatches(typed: string | null | undefined, name: string | null | undefined): boolean {
  return !!name && (typed ?? '').trim() === name
}
