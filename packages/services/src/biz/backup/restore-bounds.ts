/**
 * FR-13.26 P2 (owner, 2026-12-13) — the bounds of a role-holder's restore.
 *
 * Restoring is the owner-granted `backup.restore` since 2026-12-13, beside the operators' allow-list
 * (`backup.controller#requireRestorer`). An operator's restore is unbounded, as before: a bundle's rows are written as
 * they stand (or remapped onto this org), its people are inserted, any section with a model is written. A role-holder's
 * is BOUNDED (`RestoreOptions.bounded`): it writes this org's own business data and nothing else. Inside the org it
 * leaves who may do what, every credential and the audit trail as they are (`BOUNDED_RESTORE_KEEPS`).
 *
 * ⚠ Why a bound and not trust in the bundle: an uploaded bundle is the uploader's text. It re-seals (every section's
 * count and checksum are in its own manifest), so integrity says nothing about WHOSE rows it holds. Without the bound, a
 * crafted one wrote another org's contacts, raised another org's numbering (a `Sequence` row of that org), added an
 * `Org`, or created a person (an `Identity` with a password of the uploader's choosing).
 */

import { mongoose } from 'db/connection'
import { BackupRun, Identity, RestoreRun } from 'db/models'
import { PEOPLE_MODEL, bundleExclusion, tenantCollections } from './backup-bundle.service.js'
import type { BackupBundleManifest } from './backup-bundle.types.js'

/** Whether a bundle section is an org's data (or its people), the only sections a bounded restore reads or writes. */
export function isOrgSection(name: string): boolean {
  return name === PEOPLE_MODEL || tenantCollections().includes(name)
}

/**
 * Inside the org, what a bounded restore leaves exactly as it is live, and why: whatever decides who may do what, holds
 * a credential, or records who did what. Its section is skipped, never refused (every bundle carries these), and the
 * report names it (`keptWarning`). An operator's restore writes them, as before.
 *
 * ⚠ Why: a re-sealed bundle could otherwise rewrite the owner's membership onto the restorer's person (and with it the
 * power to grant `backup.restore`), write a role holding owner-granted capabilities, admit someone by an invite, or
 * plant an enrolment key a desktop signs in with. Restoring is for the org's data, not for who may touch it.
 */
export const BOUNDED_RESTORE_KEEPS: Readonly<Record<string, string>> = {
  User: 'access: the memberships, each one\'s role and the person who signs in as it',
  Role: 'access: what each role may do, owner-granted capabilities included',
  Invite: 'access: admits a person to the org with a role, by a code of its own',
  OrgApp: 'access: which apps the org uses',
  Code: 'a credential: a one-time activation code',
  OAuthHandoff: 'a credential: a one-time sign-in handoff',
  Desktop: 'a credential: an enrolled desktop signs in with its key',
  DesktopEnrollmentCode: 'a credential: enrols a desktop into the org',
  DesktopEnrollmentKey: 'a credential: enrols desktops into the org',
  DesktopEnrollmentKeyUse: 'a credential\'s use: what an enrolment key enrolled',
  AuditLog: 'the record of who did what, this restore included',
}

/**
 * The org's business data: what a bounded restore writes. With `BOUNDED_RESTORE_KEEPS` it names every tenant collection
 * once, and `unit/restore-bounds-classes.test.ts` fails on one named in neither: a model added later takes a side before
 * it ships, and until it does a bounded restore keeps it (`keptByBoundedRestore`). When in doubt, it is kept.
 *
 * `PersonalDataKey` is data: its restore only adds keys this server's KEK opens, as retired keys (FR-25 §3.12,
 * `personal-data/restore.ts`), and without them the payroll of a bundle older than the org's last key change would not
 * open. `Sequence` takes its own path too (FR-13.35, `reconcileSequences`).
 */
export const BOUNDED_RESTORE_DATA: ReadonlySet<string> = new Set([
  'AbsenceEntry', 'Account', 'AccountingAnalytic', 'ArchiveUnit', 'BankAccount', 'BankReconciliation', 'CashOrder',
  'Contact', 'CostLayer', 'DocFile', 'EmailLog', 'Employee', 'EmploymentContract', 'ExchangeRate', 'File', 'FiscalDevice',
  'FiscalPeriod', 'FiscalPosition', 'FiscalYear', 'FixedAsset', 'GroupCostOverride', 'InternalOrder', 'InventoryCount',
  'Invoice', 'Journal', 'JournalEntry', 'LeaveBalance', 'Notification', 'OperationType', 'Order', 'OrgLogo',
  'POSPaymentMethod', 'POSSession', 'POSTransaction', 'PaymentOrder', 'PaymentTerm', 'PayrollElement', 'PayrollRun',
  'Payslip', 'PersonalDataKey', 'PostingJob', 'PostingRule', 'PriceList', 'PriceUpdateRun', 'Product', 'ProductCategory', 'ProductGroupMap',
  'ProductSupplier', 'Reservation', 'Sequence', 'StockLevel', 'StockLocation', 'StockLot', 'StockMovement',
  'SupplierProductAlias', 'Tag', 'TaxReturn', 'Timesheet', 'VatRegisterEntry', 'Warehouse', 'Workstation',
])

/** Whether a bounded restore leaves this section as it is live: anything not declared the org's business data. */
export function keptByBoundedRestore(name: string): boolean {
  return !BOUNDED_RESTORE_DATA.has(name)
}

/** The sections of this bundle with rows that a bounded restore leaves as they are: its people, and what it keeps. */
export function keptSections(byCollection: Map<string, any[]>): string[] {
  return [...byCollection.entries()]
    .filter(([name, docs]) => docs.length && (name === PEOPLE_MODEL || (isOrgSection(name) && keptByBoundedRestore(name))))
    .map(([name]) => name)
    .sort()
}

/** The one warning naming what a bounded restore kept (said by the inspection before, and by the report after). */
export function keptWarning(byCollection: Map<string, any[]>): string[] {
  const kept = keptSections(byCollection)
  return kept.length
    ? [`people, roles, sign-in data and the audit log were kept as they are; a system administrator restores those: ${kept.join(', ')}`]
    : []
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
 * Adds the people section's line to the report, and the one warning naming everything it keeps (`keptWarning`).
 */
export async function boundedPeople(byCollection: Map<string, any[]>, warnings: string[], results: any[]): Promise<void> {
  warnings.push(...keptWarning(byCollection))
  const docs = byCollection.get(PEOPLE_MODEL) || []
  if (!docs.length) return
  const ids = docs.map(d => String(d?._id ?? '')).filter(id => mongoose.Types.ObjectId.isValid(id))
  const present = ids.length ? await Identity.countDocuments({ _id: { $in: ids } }).exec() : 0
  results.push({ name: PEOPLE_MODEL, inBundle: docs.length, inLive: present, missing: docs.length - present, differing: 0, inserted: 0, deleted: 0, skipped: docs.length })
}

/**
 * A section a bounded restore keeps as it is live (`keptByBoundedRestore`): its line in the report, every row skipped,
 * and true. Never in the restore's `touched`, so a rollback has nothing to undo there. False for a section it writes,
 * and for one every restore skips (excluded, or with no model here), which the restore reports itself.
 */
export async function keptSection(name: string, docs: any[], orgId: string, results: any[]): Promise<boolean> {
  const model = mongoose.models[name]
  if (!keptByBoundedRestore(name) || bundleExclusion(name) || !model) return false
  const inLive = await model.countDocuments({ orgId }).exec()
  results.push({ name, inBundle: docs.length, inLive, missing: 0, differing: 0, inserted: 0, deleted: 0, skipped: docs.length })
  return true
}

/**
 * #1411: whether this server made the bundle with these bytes: its SHA-256 is one this install recorded when it wrote a
 * bundle (a backup run's, or a restore's safety bundle). That record is the bundle's signature: an uploaded file, or one
 * put in the backup directory by other means, that this server did not write is NOT trusted, whatever its own manifest
 * says (`verifyBundle` proves only that the file agrees with itself, and anyone can write one that does).
 */
async function madeHere(sha256: string): Promise<boolean> {
  if (!sha256) return false
  if (await BackupRun.exists({ sha256 }).exec()) return true
  return !!(await RestoreRun.exists({ safetySha256: sha256 }).exec())
}

const UNTRUSTED_PEOPLE =
  `${PEOPLE_MODEL}: this server did not make this bundle, so the people it adds are restored without a password, provider ` +
  `links or a proven address: each signs in again by a reset link or a provider that proves their address`

/**
 * #1411: a person from a bundle this server did not make, as a restore inserts them: no password, no provider link, and
 * the address unproven. Else whoever wrote the bundle would put a person in at someone's address, proven, with a
 * password they know: a pre-account takeover (the owner of the address finds an account that is already "theirs").
 * The person proves the address before they sign in (a reset, a provider), which ends anything set before it.
 */
export function withoutCredentials(doc: any): any {
  const { password: _p, passwordSetBy: _s, passwordSetByOrgId: _o, passwordChangedAt: _c, emailVerifiedAt: _v, ...rest } = doc ?? {}
  return { ...rest, emailVerified: false, oauthProviders: [] }
}

/** #1411: whether a restore may insert the people of the bundle with these bytes as they are ({@link madeHere}); when not, `warnings` says so. */
export async function peopleTrusted(sha256: string, warnings: string[]): Promise<boolean> {
  if (await madeHere(sha256)) return true
  warnings.push(UNTRUSTED_PEOPLE)
  return false
}
