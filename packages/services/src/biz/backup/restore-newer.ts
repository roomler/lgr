/**
 * FR-20 B47 (FR-20.126): the backup a master takes before every switch (`pre-update-backup.service.ts`) is no step
 * of any way back: a way back starts the version before on the data as the new version left it, and loses nothing.
 * The backup stays what it is, for a database that will not open, and is restored only when nothing was written
 * after it. Where the database still opens, a Replace from it counts what is newer than the backup in each of its
 * sections, and refuses when that is more than nothing: a day's sales written after it would be gone. A Merge, which
 * only inserts what is missing, is never refused for it.
 */
import { mongoose } from 'db/connection'

/** What names a backup taken before an update: its claim and its file (`preUpdateStamp`). */
export const PRE_UPDATE = 'pre-update-'

export function isPreUpdateBundle(filename: string): boolean {
  return filename.includes(PRE_UPDATE)
}

/** The restore's own trail: its Inspect writes an audit entry after any backup, which is no document a Replace loses. */
const NOT_COUNTED = new Set(['AuditLog'])

/** Per section of the bundle, how many of the org's documents were written after `since`. Only the nonzero. */
export async function newerThanTheBackup(orgId: string, sections: Iterable<string>, since: Date): Promise<Array<{ name: string; count: number }>> {
  const out: Array<{ name: string; count: number }> = []
  for (const name of sections) {
    if (NOT_COUNTED.has(name)) continue
    const model = mongoose.models[name]
    if (!model?.schema.path('orgId')) continue
    const count = await model.countDocuments({ orgId, $or: [{ createdAt: { $gt: since } }, { updatedAt: { $gt: since } }] }).exec()
    if (count > 0) out.push({ name, count })
  }
  return out
}

/** Why a Replace from `filename` is refused, or null: only a backup taken before an update, and only with something newer. */
export async function refusedForNewer(orgId: string, filename: string, sections: Iterable<string>, createdAt: string | undefined): Promise<string | null> {
  if (!isPreUpdateBundle(filename)) return null
  const since = new Date(createdAt ?? '')
  if (Number.isNaN(since.getTime())) return `this backup was taken before an update and says not when, so what was written after it cannot be counted: it is not restored over the data`
  const newer = await newerThanTheBackup(orgId, sections, since)
  if (!newer.length) return null
  const total = newer.reduce((n, s) => n + s.count, 0)
  const listed = newer.slice(0, 5).map(s => `${s.name} ${s.count}`).join(', ')
  return `this backup was taken before an update, at ${since.toISOString()}, and ${total} document(s) were written after it (${listed}${newer.length > 5 ? ', …' : ''}): a Replace would lose them. ` +
    'It is restored only when nothing was written after it; the way back to the version before needs no restore'
}
