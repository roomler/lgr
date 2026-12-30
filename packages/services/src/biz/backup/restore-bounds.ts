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
import { BackupRun, Identity, Invite, RestoreRun, Role, User } from 'db/models'
import { isWithheldInviteCode, newInviteCode } from '../../dao/invite.dao.js'
import { PEOPLE_MODEL, bundleExclusion, tenantCollections } from './backup-bundle.service.js'
import type { BackupBundleManifest } from './backup-bundle.types.js'
import type { BundleRows } from './bundle-rows.js'
import { breather } from './restore-alive.js'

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
  'Contact', 'CostLayer', 'Delivery', 'DeliveryCertificate', 'DocFile', 'EmailLog', 'Employee', 'EmploymentContract', 'ExchangeRate', 'File', 'FiscalDevice',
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
export function keptSections(rows: BundleRows): string[] {
  return rows.names()
    .filter(name => rows.count(name) && (name === PEOPLE_MODEL || (isOrgSection(name) && keptByBoundedRestore(name))))
    .sort()
}

/** The one warning naming what a bounded restore kept (said by the inspection before, and by the report after). */
export function keptWarning(rows: BundleRows): string[] {
  const kept = keptSections(rows)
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
export async function boundsRefusal(orgId: string, manifest: BackupBundleManifest, rows: BundleRows): Promise<string | null> {
  if (String(manifest.orgId) !== String(orgId)) {
    return `this bundle belongs to organisation ${manifest.orgId}, not this one; only a system administrator restores another organisation's backup here`
  }
  return ownRowsRefusal(String(orgId), rows, 'only a system administrator restores')
}

/**
 * Every section of the bundle is an org's data, and every row of it names `orgId`: else the reason, ending in `who`.
 * The people are skipped (global, every bundle carries them), and so is a section this deployment does not restore.
 */
async function ownRowsRefusal(orgId: string, rows: BundleRows, who: string): Promise<string | null> {
  const breathe = breather()
  for (const name of rows.names()) {
    if (name === PEOPLE_MODEL || bundleExclusion(name) || !mongoose.models[name]) continue
    if (!isOrgSection(name)) {
      return `this bundle has a section "${name}", which is not this organisation's data; ${who} it`
    }
    let foreign = 0
    for await (const docs of rows.batches(name)) {
      await breathe()
      foreign += docs.filter(d => typeof d?.orgId !== 'string' || d.orgId !== String(orgId)).length
    }
    if (foreign) return `${foreign} ${name} rows in this bundle do not belong to this organisation; ${who} them`
  }
  return null
}

/** `boundsRefusal` as a refusal of the apply: thrown before the safety bundle and before a single write. */
export async function assertBounded(orgId: string, manifest: BackupBundleManifest, rows: BundleRows): Promise<void> {
  const why = await boundsRefusal(orgId, manifest, rows)
  if (why) throw new Error(why)
}

/** `boundsRefusal` for an inspection, which writes nothing and says up front what an apply would refuse. */
export async function boundsWarnings(orgId: string, manifest: BackupBundleManifest, rows: BundleRows): Promise<string[]> {
  const why = await boundsRefusal(orgId, manifest, rows)
  return why ? [why] : []
}

/**
 * A bounded restore writes no person: one is shared by every org they work in, and signs in with what the row holds.
 * Adds the people section's line to the report, and the one warning naming everything it keeps (`keptWarning`).
 */
export async function boundedPeople(rows: BundleRows, warnings: string[], results: any[]): Promise<void> {
  warnings.push(...keptWarning(rows))
  const docs = await rows.whole(PEOPLE_MODEL)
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
export async function keptSection(name: string, inBundle: number, orgId: string, results: any[]): Promise<boolean> {
  const model = mongoose.models[name]
  if (!keptByBoundedRestore(name) || bundleExclusion(name) || !model) return false
  const inLive = await model.countDocuments({ orgId }).exec()
  results.push({ name, inBundle, inLive, missing: 0, differing: 0, inserted: 0, deleted: 0, skipped: inBundle })
  return true
}

/**
 * #1411: whether this server made the bundle with these bytes: its SHA-256 is one this install recorded when it wrote a
 * bundle (a backup run's, or a restore's safety bundle). That record is the bundle's signature: an uploaded file, or one
 * put in the backup directory by other means, that this server did not write is NOT trusted, whatever its own manifest
 * says (`verifyBundle` proves only that the file agrees with itself, and anyone can write one that does).
 */
export async function madeHere(sha256: string): Promise<boolean> {
  if (!sha256) return false
  if (await BackupRun.exists({ sha256 }).exec()) return true
  return !!(await RestoreRun.exists({ safetySha256: sha256 }).exec())
}

const UNTRUSTED_PEOPLE =
  `${PEOPLE_MODEL}: this server did not make this bundle, so the people it adds are restored without a password, provider ` +
  `links or a proven address: each signs in again by a reset link or a provider that proves their address`

/**
 * #1411 (mend 2): the sections of a bundle this server did not make that an operator's (unbounded) restore leaves as they
 * are live: each holds a credential, which the bundle's writer would know (a desktop's key, an enrolment code or key).
 * Reported, never written. (A one-time activation code and a sign-in handoff are in no bundle at all since mend 3:
 * `backup-bundle.service.ts#OPERATIONAL_COLLECTIONS`; an older bundle's are skipped as operational records.)
 *
 * #1411 (mend 3): and its INVITATIONS. An invitation admits a person to the org with a role, so it is a credential: one
 * this server did not write (its code, its pinned address, its role, a `join` record saying who accepted it and was
 * adopted) is the bundle writer's word, and comes in with none of it. The `join.*` records go with their rows. The org
 * invites people again. Its ROLES come in as they are: a role reaches only this org, and a membership the bundle carries
 * is linked only as {@link untrustedMembership} allows, so a role the writer planted holds nobody it did not already.
 *
 * The rest of `BOUNDED_RESTORE_KEEPS` (the memberships, roles, apps, the audit trail) is the org's own, and a disaster
 * recovery needs it: the memberships come without their credentials ({@link untrustedMembership}).
 */
export const UNTRUSTED_RESTORE_SKIPS: ReadonlySet<string> = new Set([
  'Desktop', 'DesktopEnrollmentCode', 'DesktopEnrollmentKey', 'DesktopEnrollmentKeyUse', 'Invite',
])

/**
 * #1411 (mend 2): which person a membership (`User` row) of a bundle this server did not make may stay linked to: one
 * THIS restore inserted (`inserted`: they came in with no credential at all, {@link withoutCredentials}), or the person
 * this org's live membership of the same id names already (`live`, membership id to person id: the row changes nobody).
 */
export interface UntrustedLinks {
  /** The ids of the people this restore inserted, filled as it inserts them (`applyRestore`'s own list). */
  inserted: readonly unknown[]
  live: ReadonlyMap<string, string>
  /** #1411 (mend 4): what the bundle lets in ({@link untrustedAdmits}), for the inspection's and the report's row. */
  admits: UntrustedAdmits
}

/** #1411 (mend 4): the people and the roles an operator's restore of a bundle this server did not make adds. */
export interface UntrustedAdmits {
  people: number
  /** The people's addresses: only a system administrator (the operator) is shown them. */
  addresses: string[]
  roles: Array<{ id: string; name: string }>
  /**
   * #1411 (mend 5, N6): the org's LIVE roles the bundle holds otherwise (another name, other capabilities): a replace
   * writes them as the bundle has them, and every member holding one may then do what the bundle's writer chose.
   */
  changedRoles: Array<{ id: string; name: string }>
}

/** A role as it decides what its members may do: every field but the bookkeeping (`adminChanges` counts, #1835), in the bundle's own representation. */
function roleShape(role: any): string {
  const { createdAt: _c, updatedAt: _u, __v: _v, adminChanges: _a, ...rest } = JSON.parse(JSON.stringify(role ?? {}))
  const canonical = (value: any): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  }
  return canonical(rest)
}

/**
 * #1411 (mend 4, finding 3): whom and what a bundle this server did not make lets in, read before a single write, so that
 * the operator sees what they admit: the people it adds (a person of the bundle this server does not hold, and whose
 * address no person here has: `restorePeople` inserts exactly those) and the roles it adds to the org (a role of the
 * bundle the org does not hold). Each person comes in with no credential (`withoutCredentials`), and each role reaches
 * only this org; the operator still decides whether these people belong in it.
 */
export async function untrustedAdmits(rows: BundleRows, orgId: string): Promise<UntrustedAdmits> {
  const valid = (docs: any[]) => docs.map(d => String(d?._id ?? '')).filter(id => mongoose.Types.ObjectId.isValid(id))
  const people = await rows.whole(PEOPLE_MODEL)
  const held = new Set((await Identity.find({ _id: { $in: valid(people) } }, { _id: 1 }).lean().exec()).map(p => String(p._id)))
  const absent = people.filter(d => !held.has(String(d?._id ?? '')))
  const emails = [...new Set(absent.map(d => String(d?.email ?? '').trim().toLowerCase()).filter(Boolean))]
  const taken = new Set((emails.length ? await Identity.find({ email: { $in: emails } }, { email: 1 }).lean().exec() : []).map(p => p.email))
  const addresses = emails.filter(e => !taken.has(e)).sort()
  const roles = await rows.whole('Role')
  const live = new Map((await Role.find({ orgId, _id: { $in: valid(roles) } }).lean().exec()).map(r => [String(r._id), r]))
  const named = (r: any) => ({ id: String(r?._id ?? ''), name: String(r?.name ?? '') })
  return {
    people: addresses.length,
    addresses,
    roles: roles.filter(r => !live.has(String(r?._id ?? ''))).map(named),
    changedRoles: roles.filter(r => live.has(String(r?._id ?? '')) && roleShape(r) !== roleShape(live.get(String(r._id)))).map(named),
  }
}

/** #1411 (mend 4): the warning that says what {@link untrustedAdmits} found, by count and role name (no address). */
export function admitsWarning(a: UntrustedAdmits): string | null {
  const changed = a.changedRoles ?? []
  if (!a.people && !a.roles.length && !changed.length) return null
  const list = (rs: Array<{ id: string; name: string }>) => rs.map(r => r.name || r.id).join(', ')
  const roles = a.roles.length ? `${a.roles.length} roles (${list(a.roles)})` : 'no role'
  // #1411 (mend 5, N6): a live role the bundle holds otherwise changes what its members may do on a replace.
  const rewrites = changed.length
    ? `, and a replace rewrites ${changed.length} of its roles (${list(changed)}) as the bundle has them, for every member who holds one`
    : ''
  return `${PEOPLE_MODEL}: this server did not make this bundle, and restoring it adds ${a.people} people (their addresses ` +
    `are listed in this report for a system administrator) and ${roles} to this organisation${rewrites}: restore it only if they belong here`
}

/**
 * #1411 (mend 5, N6): a membership row of the bundle is linked to its person only when THIS restore inserted that person.
 * A row whose id is one of the org's live memberships is never written at all ({@link liveMembershipsKept}), so its
 * person is never the bundle's to name; before mend 5 such a row was linked when it named the live row's person, and a
 * replace then wrote the bundle's role and status onto it.
 */
const mayLink = (doc: any, links: UntrustedLinks) =>
  doc?.identityId != null && links.inserted.some(id => String(id) === String(doc.identityId))

/**
 * #1411 (mend 5, N6): the rows of the bundle's `User` section whose id is NOT a live membership of this org. The rest are
 * never written, and `backup-restore.service.ts#applyRestore` writes an untrusted `User` section as a merge in a replace
 * too: a replace would delete the org's live memberships and write the bundle's in their place.
 */
export function liveMembershipsKept(docs: any[], links: UntrustedLinks): { absent: any[]; kept: number } {
  const absent = docs.filter(d => !links.live.has(String(d?._id ?? '')))
  return { absent, kept: docs.length - absent.length }
}

/**
 * #1411 (mend 2): a membership from a bundle this server did not make, as an operator's restore writes it: no password
 * and no provider link of its own, and linked to its person only as {@link UntrustedLinks} allows. A row naming any other
 * person, a live one, is written with no person: else whoever wrote the bundle plants a membership of their own on
 * someone's person and signs in as them through it (the org-slug OAuth path, then `/auth/switch` into every org of
 * theirs), or makes this org the person's only one and so its administrator the keeper of their password.
 * #1411 (mend 5, N6): and only for a membership the org does not hold live: a live one is left exactly as it is, by a
 * merge and by a replace alike (`backup-restore.service.ts` writes an untrusted `User` section as a merge).
 */
export function untrustedMembership(doc: any, links: UntrustedLinks): any {
  const { password: _p, oauthProviders: _o, identityId, ...rest } = doc ?? {}
  return { ...rest, oauthProviders: [], ...(mayLink(doc, links) ? { identityId } : {}) }
}

/** #1411 (mend 2): how many of these membership rows {@link untrustedMembership} writes without the person they name (mend 5: of the rows not live here). */
export function unlinkedByUntrusted(docs: any[], links: UntrustedLinks): number {
  return docs.filter(d => d?.identityId != null && !mayLink(d, links)).length
}

/**
 * #1411 (mend 2): what an operator's restore refuses of a bundle this server did not make, before a single write: a
 * section that is not an org's data, or a row of another org than the bundle's own (`manifest.orgId`; a remap then
 * moves it onto this org). Written as it stands, such a row would land in an organisation the operator never chose.
 */
export async function untrustedRefusal(manifest: BackupBundleManifest, rows: BundleRows): Promise<string | null> {
  return ownRowsRefusal(String(manifest.orgId), rows, 'this server did not make this bundle, so it restores none of')
}

const UNTRUSTED_ACCESS =
  'this server did not make this bundle, so its memberships come without passwords or provider links, each linked only to a ' +
  'person this restore adds (a membership naming a person already here comes with no person: invite them again), a ' +
  'membership live in this organisation is left exactly as it is (a replace too), and its ' +
  'invitations, desktop keys and enrolment codes are not restored: invite people again'

/**
 * #1411: whether this server made the bundle with these bytes ({@link madeHere}). When it did not, `warnings` says what
 * an operator's restore of it does differently (people and memberships without credentials, credential sections not
 * written), for the sections it carries. The inspection asks it too, and says the same before the apply.
 */
export async function bundleTrusted(sha256: string, rows: BundleRows, warnings: string[]): Promise<boolean> {
  if (await madeHere(sha256)) return true
  if (rows.count(PEOPLE_MODEL)) warnings.push(UNTRUSTED_PEOPLE)
  const access = ['User', ...UNTRUSTED_RESTORE_SKIPS].some(name => rows.count(name))
  if (access) warnings.push(UNTRUSTED_ACCESS)
  return false
}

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

/**
 * #1411 (mend 2): an operator's (unbounded) restore of a bundle, read before a single write: null when this server made it
 * ({@link bundleTrusted}), else what its memberships may stay linked to ({@link UntrustedLinks}: `inserted` is the
 * restore's own list of the people it inserts, read as it fills). A section that is not an org's data, or a row of
 * another org than the bundle's own, is refused here ({@link untrustedRefusal}); an inspection (`refuse: false`) says it.
 */
export async function untrustedPlan(
  sha256: string,
  manifest: BackupBundleManifest,
  rows: BundleRows,
  warnings: string[],
  opts: { orgId: string; inserted: readonly unknown[]; refuse: boolean },
): Promise<UntrustedLinks | null> {
  if (await bundleTrusted(sha256, rows, warnings)) return null
  const why = await untrustedRefusal(manifest, rows)
  if (why && opts.refuse) throw new Error(why)
  if (why) warnings.push(why)
  const members = await User.find({ orgId: opts.orgId }, { identityId: 1 }).lean().exec()
  const admits = await untrustedAdmits(rows, opts.orgId)
  const said = admitsWarning(admits)
  if (said) warnings.push(said)
  return { inserted: opts.inserted, live: new Map(members.map(u => [String(u._id), String(u.identityId ?? '')])), admits }
}

/** How a restore writes this bundle: a role-holder's (FR-13.26 P2), and what an untrusted one may link to (#1411). */
export interface WrittenHow { bounded: boolean; untrusted: UntrustedLinks | null }

/** Whether the restore writes none of a section: a bounded restore's kept one, or an untrusted bundle's credential (#1411 mend 2). Reported here. */
export async function sectionKept(name: string, inBundle: number, how: WrittenHow, orgId: string, results: any[]): Promise<boolean> {
  if (!how.bounded && !(how.untrusted && UNTRUSTED_RESTORE_SKIPS.has(name))) return false
  return keptSection(name, inBundle, orgId, results)
}

/** The memberships of an untrusted bundle that were not written as they stand, counted over a section's batches. */
export interface MembershipTally { kept: number; unlinked: number }

/** A batch of a section as the restore writes it: a membership of an untrusted bundle without its credentials ({@link untrustedMembership}). */
export function rowsToWrite(name: string, docs: any[], how: WrittenHow, liveCodes: ReadonlyMap<string, string>, tally: MembershipTally): any[] {
  if (name === 'Invite') return restoredInvites(docs, liveCodes)   // #1411 (mend 4), any restore
  if (!how.untrusted || name !== 'User') return docs
  // #1411 (mend 5, N6): a live membership is never the bundle's to change (role, status, person, anything).
  const { absent, kept } = liveMembershipsKept(docs, how.untrusted)
  tally.kept += kept
  tally.unlinked += unlinkedByUntrusted(absent, how.untrusted)
  return absent.map(d => untrustedMembership(d, how.untrusted!))
}

/** What {@link rowsToWrite} did with the memberships, for the report. */
export function membershipWarnings({ kept, unlinked }: MembershipTally): string[] {
  return [
    ...(kept ? [`User: ${kept} memberships of this bundle are live in this organisation and were left exactly as they are`] : []),
    ...(unlinked ? [`User: ${unlinked} memberships of this bundle name a person who is already on this server, and were restored with no person: invite them again`] : []),
  ]
}

/**
 * #1411 (mend 4, review 3's probe F): the invitations a restore writes, trusted or not. A bundle holds no invitation's
 * code, only a stand-in (`backup-bundle.service.ts#withheldInviteCode`), and the stand-in is in every copy of the bundle:
 * restored as the row's code, whoever holds the file (a former administrator, a leaked copy) accepted the invitation by
 * it. So each restored invitation gets a FRESH random code (`invite.dao.ts#newInviteCode`), unless the org still holds
 * that very invitation, whose live code it keeps (a replace rewrites the row; a merge never writes a present one).
 *
 * A fresh code rather than a revoked row: the row keeps everything the org's record and its readers need (who was
 * invited, by whom, with which role, its uses, a server's join under it, read by `_id` and `proposalId`, never by code),
 * and a live invitation stays usable by the only person who can see its new code, the org's administrator (the list
 * shows it, and sends it again). A revoked row would end every join a server still waits to take under it. The code
 * mailed before is gone with the old row: its holder asks for the invitation again, as after any lost invitation.
 */
export function restoredInvites(docs: any[], liveCodes: ReadonlyMap<string, string>): any[] {
  return docs.map(d => ({ ...d, code: liveCodes.get(String(d?._id ?? '')) ?? newInviteCode() }))
}

/** The codes of the invitations the org holds, for {@link restoredInvites}. ⚠ Read before a replace deletes them. */
export async function liveInviteCodes(orgId: string): Promise<Map<string, string>> {
  const live = await Invite.find({ orgId }, { code: 1 }).lean().exec()
  return new Map(live.filter(r => r.code && !isWithheldInviteCode(r.code)).map(r => [String(r._id), r.code]))
}
