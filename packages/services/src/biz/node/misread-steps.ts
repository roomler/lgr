/**
 * FR-20 B47 (FR-20.126): after a way back, the steps of the version gone back from that changed what data means.
 * The version that runs may read what they wrote in its own older meaning (a wrong total, and no error) until the
 * next update applies them again (`failedVersions`, `packages/migrations/src/runner.ts`). The status lists them, so a
 * person reads which data that is.
 *
 * A version gone back from is on the update state's failed list, which the supervisor hands the API as
 * `LGR_MIGRATIONS_FAILED_VERSIONS`; its steps are the migration records it wrote (`appVersion`). A record of a
 * version that did not fail is the version that runs' own, or one confirmed before it, and is read in its meaning.
 */
import { mongoose } from 'db/connection'

/** The migrations' own collection (`packages/migrations/src/runner.ts#COLLECTION`), read here without that package. */
const MIGRATIONS = '_migrations'

/** The most steps the status names. */
export const MISREAD_MAX = 30

export interface MisreadStep {
  id: string
  description: string | null
  /** The version gone back from, which applied it. */
  appVersion: string
}

/**
 * The versions gone back from, as the supervisor names them to the API, but the version that runs
 * (`LGR_SERVER_VERSION`). B47 mend: the first start after a return names the version returned to among them, so its
 * own steps are applied again; it reads them in its own meaning, and they are no step it misreads.
 *
 * `LGR_MIGRATIONS_LEFT_VERSION` (FR-20.140, row 16) names one that did not fail: a power cut during its handover may have
 * come after it served, and the version before started again. Its steps are listed, and none is applied again.
 */
export function versionsGoneBackFrom(env: Record<string, string | undefined> = process.env): string[] {
  const runs = (env.LGR_SERVER_VERSION ?? '').trim()
  const named = [...(env.LGR_MIGRATIONS_FAILED_VERSIONS ?? '').split(','), env.LGR_MIGRATIONS_LEFT_VERSION ?? '']
  return [...new Set(named.map(v => v.trim()))].filter(v => v && v !== runs)
}

/** The steps the versions gone back from applied, in the order they were applied. None when no version is gone back from. */
export async function stepsMisread(failed: string[] = versionsGoneBackFrom()): Promise<MisreadStep[]> {
  if (!failed.length) return []
  const db = mongoose.connection.db
  if (!db) return []
  const rows = await db.collection<{ _id: string; description?: string; appVersion?: string; appliedAt?: Date }>(MIGRATIONS)
    .find({ appVersion: { $in: failed } }, { projection: { _id: 1, description: 1, appVersion: 1 } })
    .sort({ appliedAt: 1, _id: 1 }).limit(MISREAD_MAX).toArray()
  return rows.map(r => ({ id: String(r._id), description: r.description ?? null, appVersion: String(r.appVersion) }))
}
