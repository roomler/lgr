/**
 * FR-20, B41: what the server's status page says of the runs that bring the issued sales lgrai.app's copy kept into
 * this server's books (`GET /server/kept` answers them as `cloud`, newest first). A run's state in one line with its
 * time, a stop in the page's own words, a row left for a person, and a refused request by its code. The view places
 * what these return and decides nothing of its own.
 */
import type { useI18n } from 'vue-i18n'

type Translate = ReturnType<typeof useI18n>['t']
type Has = ReturnType<typeof useI18n>['te']

/** A row a run left for a person, in the shape of a kept file's rows. */
export interface KeptCloudLeftRow {
  coll?: string
  docKey?: string
  number?: string | null
  reason?: string | null
  detail?: string | null
}

export interface KeptTally { broughtIn: number; here: number; person: number; notBooked: number; nobody: number }

/** A run's numbers in one line. ⚠ A sale booked in part is in the books and a person's, never "not booked". */
export const keptCounts = (y: KeptTally, t: (key: string, params: Record<string, unknown>) => string): string =>
  t('serverStatus.kept.counts', { imported: y.broughtIn + y.here, skipped: y.person, failed: y.notBooked })

/** A run as the listing answers it. `ended` is a stop for good before it finished; its `code` and `error` say why. */
export interface KeptCloudRun {
  runId: string
  state: string
  requestedAt?: string | null
  doneAt?: string | null
  endedAt?: string | null
  counts?: Record<string, number> | null
  /** The counts by whose each document is, as the server sums them (`tallyOf`). */
  tally?: KeptTally | null
  error?: string | null
  code?: string | null
  left?: KeptCloudLeftRow[] | null
}

/** A run in the page's words: its state with its time, and a failed attempt of a run that goes on by itself. */
export interface KeptCloudSaid {
  state: string
  error: string | null
}

/** A left row's words, and the server's own detail under them when the words are the cloud run's own. */
export interface KeptCloudLeftSaid {
  words: string
  caption: string | null
}

/** The refusals the page says in its own words. Any other says the server's message. */
const REFUSED = new Set(['org_home_elsewhere', 'not_full', 'already_running'])

/**
 * A run's state with its time. A stop says why: an lgrai.app too old to know the request in the page's words, any
 * other stop with the server's error. A failed attempt is said apart only while the run goes on by itself.
 */
export function keptCloudRun(run: KeptCloudRun, t: Translate, when: (v: string) => string): KeptCloudSaid {
  const time = (v?: string | null) => (v ? when(v) : '')
  if (run.state === 'ended') {
    const why = run.code === 'cloud_too_old' ? t('serverStatus.kept.cloud.tooOld') : run.error || run.code || ''
    return { state: t('serverStatus.kept.cloud.ended', { when: time(run.endedAt), why }), error: null }
  }
  if (run.state === 'done') return { state: t('serverStatus.kept.done', { when: time(run.doneAt) }), error: null }
  const error = run.error ? t('serverStatus.kept.error', { error: run.error }) : null
  if (run.state === 'running') return { state: t('serverStatus.kept.running'), error }
  return { state: t('serverStatus.kept.cloud.requested', { when: time(run.requestedAt) }), error }
}

/**
 * A left row's words: the cloud run's own line for its reason (with the server's detail under it, as the server wrote
 * it), else the kept file's line, else the server's detail, else the code. The cloud run has its own line where the
 * kept file's names the wrong side, or where the kept file has none.
 */
export function keptCloudLeft(row: KeptCloudLeftRow, t: Translate, te: Has): KeptCloudLeftSaid {
  const reason = row.reason ?? ''
  const own = `serverStatus.kept.cloud.reason.${reason}`
  if (reason && te(own)) return { words: t(own), caption: row.detail || null }
  const shared = `serverStatus.kept.reason.${reason}`
  if (reason && te(shared)) return { words: t(shared), caption: null }
  return { words: row.detail || reason, caption: null }
}

/** The words of a refused request, from the body the server answered it with. */
export function keptCloudRefusal(body: { code?: string | null; message?: string | null } | null | undefined, t: Translate): string {
  if (body?.code && REFUSED.has(body.code)) return t(`serverStatus.kept.cloud.refused.${body.code}`)
  return body?.message || t('serverStatus.kept.failed')
}
