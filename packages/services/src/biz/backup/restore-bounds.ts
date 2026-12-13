/**
 * FR-13.26 P2 (owner, 2026-12-13) — the bounds of a role-holder's restore.
 *
 * Restoring is the owner-granted `backup.restore` since 2026-12-13, beside the operators' allow-list
 * (`backup.controller#requireRestorer`). An operator's restore is unbounded, as before: a bundle's rows are written as
 * they stand (or remapped onto this org), its people are inserted, any section with a model is written. A role-holder's
 * is BOUNDED (`RestoreOptions.bounded`): it writes this org's own data and nothing else.
 *
 * ⚠ Why a bound and not trust in the bundle: an uploaded bundle is the uploader's text. It re-seals (every section's
 * count and checksum are in its own manifest), so integrity says nothing about WHOSE rows it holds. Without the bound, a
 * crafted one wrote another org's contacts, raised another org's numbering (a `Sequence` row of that org), added an
 * `Org`, or created a person (an `Identity` with a password of the uploader's choosing).
 */

import { mongoose } from 'db/connection'
import { Identity } from 'db/models'
import { PEOPLE_MODEL, bundleExclusion, tenantCollections } from './backup-bundle.service.js'
import type { BackupBundleManifest } from './backup-bundle.types.js'

/** Whether a bundle section is an org's data (or its people), the only sections a bounded restore reads or writes. */
export function isOrgSection(name: string): boolean {
  return name === PEOPLE_MODEL || tenantCollections().includes(name)
}

/**
 * What a bounded restore refuses, before a single write: the reason, or null.
 *
 *  - a bundle of another org (FR-13.32), remap or not: a role-holder restores this org's own backups;
 *  - a section naming a collection that is not an org's data (`Org`, a platform collection): `tenantCollections()` is
 *    what a bundle of this org holds;
 *  - a row whose `orgId` is not this org's, in any section: written as it stands (no remap), it would land in another org.
 *
 * The people are global and are skipped rather than refused (`boundedPeople`): every bundle carries them. A section this
 * deployment no longer restores (`bundleExclusion`) or has no model for is skipped as for everyone.
 */
export function boundsRefusal(orgId: string, manifest: BackupBundleManifest, byCollection: Map<string, any[]>): string | null {
  if (String(manifest.orgId) !== String(orgId)) {
    return `this bundle belongs to organisation ${manifest.orgId}, not this one; only a system administrator restores another organisation's backup here`
  }
  for (const [name, docs] of byCollection) {
    if (name === PEOPLE_MODEL || bundleExclusion(name) || !mongoose.models[name]) continue
    if (!isOrgSection(name)) {
      return `this bundle has a section "${name}", which is not this organisation's data; only a system administrator restores it`
    }
    const foreign = docs.filter(d => typeof d?.orgId !== 'string' || d.orgId !== String(orgId)).length
    if (foreign) return `${foreign} ${name} rows in this bundle do not belong to this organisation; only a system administrator restores them`
  }
  return null
}

/** `boundsRefusal` as a refusal of the apply: thrown before the safety bundle and before a single write. */
export function assertBounded(orgId: string, manifest: BackupBundleManifest, byCollection: Map<string, any[]>): void {
  const why = boundsRefusal(orgId, manifest, byCollection)
  if (why) throw new Error(why)
}

/** `boundsRefusal` for an inspection, which writes nothing and says up front what an apply would refuse. */
export function boundsWarnings(orgId: string, manifest: BackupBundleManifest, byCollection: Map<string, any[]>): string[] {
  const why = boundsRefusal(orgId, manifest, byCollection)
  return why ? [why] : []
}

/**
 * A bounded restore writes no person: one is shared by every org they work in, and signs in with what the row holds.
 * Adds the people section's line to the report, and a warning naming how many are not on this server.
 */
export async function boundedPeople(docs: any[], warnings: string[], results: any[]): Promise<void> {
  const ids = docs.map(d => String(d?._id ?? '')).filter(id => mongoose.Types.ObjectId.isValid(id))
  const present = ids.length ? await Identity.countDocuments({ _id: { $in: ids } }).exec() : 0
  const missing = docs.length - present
  if (missing > 0) {
    warnings.push(`${PEOPLE_MODEL}: ${missing} people in this bundle are not on this server and were not restored (only a system administrator restores a person); their memberships have no one to sign in`)
  }
  results.push({ name: PEOPLE_MODEL, inBundle: docs.length, inLive: present, missing, differing: 0, inserted: 0, deleted: 0, skipped: docs.length })
}
