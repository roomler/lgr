import { RestoreRun, type IRestoreRun } from 'db/models'
import { mongoose } from 'db/connection'

/**
 * #1729: what a run's row keeps of its report: every text and list has a length, for a new row where it is written, and for an older
 * one where it is read.
 */
const LETTERS = 1000
const ENTRIES = 500

/** The report with every text and every list at a length a person still reads. */
export function asKept<T>(value: T): T {
  if (typeof value === 'string') return (value.length > LETTERS ? `${value.slice(0, LETTERS)}…` : value) as T
  if (Array.isArray(value)) return value.slice(0, ENTRIES).map(asKept) as T
  if (value && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asKept(v)])) as T
  return value
}

/** The largest row that is shown whole. */
const SHOWN_BYTES = 256 * 1024

/** The runs with these ids as they are shown, the newest first: of one whose report is too long only what tells which it was. */
export async function shownRuns(orgId: string, ids: mongoose.Types.ObjectId[]): Promise<IRestoreRun[]> {
  if (!ids.length) return []
  const short = Object.fromEntries(['_id', 'orgId', 'mode', 'status', 'source', 'actorEmail', 'actorUserId', 'startedAt', 'aliveAt', 'completedAt', 'durationMs', 'documentsInserted', 'documentsDeleted', 'safetyFilename', 'rolledBack'].map(k => [k, `$${k}`]))
  return RestoreRun.aggregate([
    { $match: { orgId: new mongoose.Types.ObjectId(orgId), _id: { $in: ids } } },
    { $replaceWith: { $cond: [{ $gt: [{ $bsonSize: '$$ROOT' }, SHOWN_BYTES] }, { ...short, collections: [], warnings: ['the report of this run is too long to be shown'] }, '$$ROOT'] } },
    { $sort: { startedAt: -1 } },
  ]).exec()
}
