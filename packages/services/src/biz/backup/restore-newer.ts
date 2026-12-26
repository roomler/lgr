/**
 * FR-20 B47 (FR-20.126): the backup a master takes before every switch (`pre-update-backup.service.ts`) is no step
 * of any way back: a way back starts the version before on the data as the new version left it, and loses nothing.
 * The backup stays what it is, for a database that will not open, and is restored only when nothing was written
 * after it. Where the database still opens, a Replace from it counts what is newer than the backup in each of its
 * sections, and refuses when that is more than nothing: a day's sales written after it would be gone. A Merge, which
 * only inserts what is missing, is never refused for it.
 *
 * B47 mend: counted from the time the backup BEGAN (`manifest.startedAt`), before its first section was read, never
 * from `createdAt`, stamped after the last: a sale booked while the backup ran may be in no section, and a Replace
 * would delete it. A bundle is known as one taken before an update by its manifest (`reason`), not by its name.
 *
 * B47 mend 3 (F-C): and from a transaction's lifetime before that ({@link TRANSACTION_LIMIT_MS}). Mongoose stamps
 * `createdAt` when the document is built, before the commit: a sale whose transaction began before `startedAt` and
 * committed after its section was read carries a stamp older than the backup, and is in no section. Counting from
 * earlier only refuses more.
 */
import { mongoose } from 'db/connection'
import { PEOPLE_MODEL, bundleExclusion } from './backup-bundle.service.js'
import type { BackupBundleManifest } from './backup-bundle.types.js'

/** What the manifest of a backup taken before an update says (`backupBeforeUpdate`). */
export const PRE_UPDATE_REASON = 'pre-update'
/** What names such a backup's claim and file (`preUpdateStamp`): read only for a bundle older than `startedAt`. */
export const PRE_UPDATE = 'pre-update-'

/**
 * Whether the bundle was taken before an update: by its manifest's `reason`. A bundle from before the manifest said
 * it (no `startedAt` either) is read by its name, on the side that refuses: it is then refused, since it says not
 * when it began.
 */
export function isPreUpdateBundle(manifest: Pick<BackupBundleManifest, 'startedAt' | 'reason'>, filename: string): boolean {
  if (manifest.reason !== undefined || manifest.startedAt !== undefined) return manifest.reason === PRE_UPDATE_REASON
  return filename.includes(PRE_UPDATE)
}

/**
 * B47 mend 3 (F-C): MongoDB's `transactionLifetimeLimitSeconds` as no mongod of ours changes it (60 s, its default):
 * no transaction commits later than this after it began, so no stamp older than `startedAt` by more is uncommitted.
 */
export const TRANSACTION_LIMIT_MS = 60_000

/**
 * Where a model says when a document was written under other names than `createdAt` and `updatedAt`. Only models a
 * bundle has sections of (B47 mend 3: `FencedImportItem` is node state, never a section, and is not here).
 */
const WRITTEN_AT: Record<string, string[]> = {
  AuditLog: ['timestamp'],
  // B47 mend 6 (F8): no `updatedAt` (no `timestamps`); its only change, marking it read, stamps `readAt`.
  Notification: ['createdAt', 'readAt'],
}

/**
 * B47 mend 6 (F8): the sections a Replace deletes and writes again whose model cannot say when a document was
 * written (no `orgId`, or none of its fields): nothing newer can be counted there, so a Replace of a backup taken
 * before an update that holds one is refused, fail-closed. Left out: the people (only ever inserted), what a restore
 * never writes (node state, operational records) and a section with no model here (reported, never written).
 * At B47 mend 6 no section is one (`AuditLog` says it by `timestamp`, `Notification` by `createdAt` and `readAt`).
 */
export function uncountedSections(sections: Iterable<string>): string[] {
  const out: string[] = []
  for (const name of sections) {
    const model = mongoose.models[name]
    if (!model || name === PEOPLE_MODEL || bundleExclusion(name)) continue
    const fields = (WRITTEN_AT[name] ?? ['createdAt', 'updatedAt']).filter(f => model.schema.path(f))
    if (!model.schema.path('orgId') || !fields.length) out.push(name)
  }
  return out
}
/** The restore's own trail: its Inspect writes an audit entry after any backup, which is no document a Replace loses. */
const NOT_COUNTED: Record<string, Record<string, unknown>> = { AuditLog: { entityType: { $ne: 'restore' } } }

/**
 * Per section of the bundle, how many of the org's documents were written at or after `since`. Only the nonzero.
 * At, too: a document of the backup's first millisecond may be in no section. The caller moves `since` back by the
 * transaction limit ({@link refusedForNewer}).
 */
export async function newerThanTheBackup(orgId: string, sections: Iterable<string>, since: Date): Promise<Array<{ name: string; count: number }>> {
  const out: Array<{ name: string; count: number }> = []
  for (const name of sections) {
    const model = mongoose.models[name]
    if (!model?.schema.path('orgId')) continue
    const fields = (WRITTEN_AT[name] ?? ['createdAt', 'updatedAt']).filter(f => model.schema.path(f))
    if (!fields.length) continue
    const count = await model.countDocuments({ orgId, ...NOT_COUNTED[name], $or: fields.map(f => ({ [f]: { $gte: since } })) }).exec()
    if (count > 0) out.push({ name, count })
  }
  return out
}

/** Why a Replace from `filename` is refused, or null: only a backup taken before an update, and only with something newer. */
export async function refusedForNewer(
  orgId: string, filename: string, sections: Iterable<string>, manifest: Pick<BackupBundleManifest, 'startedAt' | 'reason'>,
): Promise<string | null> {
  if (!isPreUpdateBundle(manifest, filename)) return null
  const since = new Date(manifest.startedAt ?? '')
  if (Number.isNaN(since.getTime())) {
    return 'this backup was taken before an update and says not when it began, so what was written during and after it cannot be counted: ' +
      'it is not restored over the data (a Merge, which only adds what is missing, is)'
  }
  // Read twice: the restore passes the bundle's keys, an iterator.
  const names = [...sections]
  const uncounted = uncountedSections(names)
  if (uncounted.length) {
    return `this backup was taken before an update, and what was written after it cannot be counted in ${uncounted.join(', ')} ` +
      '(their records say not when they were written): it is not restored over the data (a Merge, which only adds what is missing, is)'
  }
  const newer = await newerThanTheBackup(orgId, names, new Date(since.getTime() - TRANSACTION_LIMIT_MS))
  if (!newer.length) return null
  const total = newer.reduce((n, s) => n + s.count, 0)
  const listed = newer.slice(0, 5).map(s => `${s.name} ${s.count}`).join(', ')
  return `this backup was taken before an update, begun at ${since.toISOString()}, and ${total} document(s) were written after it or in the minute before it (${listed}${newer.length > 5 ? ', …' : ''}): a Replace would lose them. ` +
    'It is restored only when nothing was written after it; the way back to the version before needs no restore'
}
