import { createHash, randomBytes } from 'crypto'
import { RoleRefusal, assertAssignable, assignRole, defaultRoleOf, giveStartingRole, mayAssign, startingRoleFields, startingRoleOf, type StartingRole } from '../access/role.service.js'
import { config } from 'config'
import { AuthToken, Identity, Invite, Org, Role, User, type IIdentity, type IInvite, type IOrg, type IUser } from 'db/models'
import { homeNewOrg, homeScope, isHomeHere, unhomeNewOrg } from 'db/home/home'
import { logger } from '../../logger/logger.js'
import { inviteDao, isWithheldInviteCode } from '../../dao/invite.dao.js'
import { mailInvite } from '../invite-email.service.js'
import { sendEmail, withoutLink } from '../email.service.js'
import { allocateOperatorCode } from '../sequence.service.js'
import { defaultOrgSettings, provisionNewOrg } from '../auth.service.js'
import { IdentityError, provenByMail } from './identity.service.js'
import { inTransaction } from '../transaction.js'
import { acceptNodeInvite, assertNotMember, isOwnWaitingJoin, settleJoin, spendProof, type NodeJoinAnswer } from './member-join.service.js'
import { mailAddressConfirmation, mailMemberConfirmation, redeemMemberConfirmation, type ConfirmationMailed } from './member-confirmation.service.js'
import { normalizeEmail } from './email.js'
import { forgetIdentity, forgetMembership, verifyPassword } from './session.service.js'
import { revokeRefreshTokensOf } from './refresh-token.service.js'
import { isLinkedMaster } from '../node/link.js'
import { recordAuditEntry } from '../audit-log.service.js'
import { addNowRetryAfterSeconds, recordAddNowMail } from '../login-throttle.service.js'

/**
 * The person's own account (multi-org sign-in, Phase 4): their password and their name, and the
 * orgs they join or found themselves.
 *
 * Rule 3 runs through all of it: **joining or founding another org needs a credential the person
 * owns.** A password an admin set, or one the migration carried over, may be known to someone else;
 * carrying it into a new org would extend that someone's reach. So those paths refuse with
 * `own_password_required` until the person changes the password (or resets it by email). A person
 * who signs in with a provider only (no password, a confirmed link) owns their credential already.
 */

/**
 * #1411 (mend 3): whether accepting an invitation pinned to an address (`targetEmail`) first asks this person for a code
 * mailed to it: their address is one nothing proved (`emailVerified` is not true), whoever set their password and
 * whatever `passwordSetBy` says. An account at an address proves nothing of its mailbox: "Add user" makes one at any
 * address, its password can then be set by an admin (`PUT /user/:id`) or changed by whoever signed in with it, and an
 * address can be changed to another's. A member's invitation (B40) asks its own code, always.
 */
export function confirmsAddressFirst(
  identity: Pick<IIdentity, 'emailVerified'>,
  invite: Pick<IInvite, 'targetEmail' | 'existingMember'>,
): boolean {
  return !!invite.targetEmail && invite.existingMember !== true && identity.emailVerified !== true
}

/** Rule 3: the person's password is their own choice, or they sign in by a confirmed provider only. */
export function hasOwnCredential(identity: Pick<IIdentity, 'password' | 'passwordSetBy' | 'oauthProviders'>): boolean {
  if (identity.password) return identity.passwordSetBy === 'self'
  return (identity.oauthProviders ?? []).some(l => l.verified)
}

/**
 * B29: whether the person has a password on lgrai.app, for `GET /auth/onprem`. A local password or PIN is proven by
 * it only then (`onprem-credentials.service#setOnpremCredential`), so the account page asks for it only then: a person
 * who signs in only with a provider has none to give. The hash itself is never read.
 */
export async function hasGlobalPassword(identityId: string): Promise<boolean> {
  return !!(await Identity.exists({ _id: identityId, password: { $exists: true, $nin: [null, ''] } }).exec())
}

/**
 * Set a password the person chose (a change or a reset): it becomes theirs (`passwordSetBy: self`),
 * every session they hold ends (`tokenVersion`) and so does every refresh family (2026-12; a change
 * gives its own browser a new one), and the legacy per-org copy follows on every membership so a
 * rollback still signs them in.
 *
 * ⚠ #1430 mend 3 (F-1): only on the person as the caller read them (`held`: the address a reset link went to, the
 * password a change proved), in ONE conditional update, in one transaction with everything that follows it. A write by
 * id alone lands on whatever the account has become during the password's hash: review 3's R4, a reset link of the OLD
 * address used while the person's own move of the address confirmed, set the old mailbox reader's password on the
 * moved account. Answers whether it set anything; when it did not, nothing at all was written (no family revoked).
 */
async function setOwnPassword(identityId: unknown, hash: string, held: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<boolean> {
  const now = new Date()
  const set = await inTransaction(async session => {
    const r = await Identity.updateOne(
      { ...held, _id: identityId },
      {
        $set: { password: hash, passwordSetBy: 'self', passwordChangedAt: now, ...extra },
        $unset: { passwordSetByOrgId: 1 },
        $inc: { tokenVersion: 1 },
      },
      { session },
    ).exec()
    if (!r.matchedCount) return false
    await revokeRefreshTokensOf(identityId, 'password', session)
    // FR-20.5: only the memberships of orgs whose home is here; a master updates its own copies from
    // the identity feed. Without the scope the write guard would refuse the whole fan-out.
    await User.updateMany({ identityId, ...(await homeScope()) }, { $set: { password: hash } }, { session }).exec()
    // #1430 (mend 1, F3): a change of the person's own address asked before ends with the password (review 1's P2: it
    // survived a change and a reset, and a session they ended confirmed it).
    await AuthToken.updateMany({ identityId, purpose: 'email_change', usedAt: null }, { $set: { usedAt: now } }, { session }).exec()
    return true
  })
  if (set) forgetIdentity(identityId)
  return set
}

// ── Change ──────────────────────────────────────────────────────────────────────────────────

/** Change the password, proving the current one. Returns the person as they are now (new `tokenVersion`). */
export async function changePassword(identityId: unknown, current: string, next: string): Promise<IIdentity> {
  // FR-20.42: on a linked master the password is lgrai.app's (and a local one is set there too).
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  const identity = await Identity.findById(identityId).select('+password').exec()
  if (!identity) throw new IdentityError('wrong_password')
  if (!identity.password) throw new IdentityError('no_password')
  if (!(await verifyPassword(current, identity.password))) throw new IdentityError('wrong_password')
  // #1430 mend 3 (F-1): set only while the password proved here is still the account's. A reset, a move of the address
  // or another change that landed during the hash replaced it, and ended this session with it.
  if (!(await setOwnPassword(identityId, await Bun.password.hash(next), { password: identity.password }))) {
    throw new IdentityError('session_ended')
  }
  return (await Identity.findById(identityId).exec())!
}

// ── The name ────────────────────────────────────────────────────────────────────────────────

export interface OwnName {
  firstName: string
  middleName?: string
  lastName: string
}

const NAME_FIELDS = ['firstName', 'middleName', 'lastName'] as const

/**
 * The person changes their own name: on the identity, and on every membership of an org whose home
 * is here, as an admin's edit mirrors it. It is no credential, so their sessions stay (no
 * `tokenVersion` bump), and each org whose membership was renamed has the change in its trail.
 * Trimmed; the first and last name are required, and a blank middle name clears it. Null when there
 * is no such person.
 */
export async function changeOwnName(identityId: unknown, input: OwnName): Promise<IIdentity | null> {
  // FR-20.42: on a linked master the name is lgrai.app's, and reaches this server from there.
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  const name = { firstName: input.firstName.trim(), middleName: (input.middleName ?? '').trim(), lastName: input.lastName.trim() }
  if (!name.firstName || !name.lastName) throw new IdentityError('name_required')

  type Named = Partial<Record<(typeof NAME_FIELDS)[number], string | null>>
  const changedIn = (row: Named) => NAME_FIELDS.filter(f => (row[f] || '') !== name[f])
  const set = { firstName: name.firstName, lastName: name.lastName, ...(name.middleName ? { middleName: name.middleName } : {}) }
  const update = name.middleName ? { $set: set } : { $set: set, $unset: { middleName: 1 } }

  // #1835: the person and their memberships at one moment, so that an admin's save beside it leaves both with one name.
  // Through the model, so `updatedAt` moves and the identity feed carries the name to the masters.
  // FR-20.5: only the memberships of orgs whose home is here; a master takes its copies from the
  // identity feed. Unscoped, the write guard would refuse the fan-out after the identity changed.
  const scope = { identityId, ...(await homeScope()) }
  const renamed = await inTransaction(async session => {
    const identity = await Identity.findById(identityId).session(session).exec()
    if (!identity) return null
    if (changedIn(identity).length) await Identity.updateOne({ _id: identityId }, update, { session }).exec()
    const members = await User.find(scope, { orgId: 1, operatorCode: 1, firstName: 1, middleName: 1, lastName: 1 }).session(session).lean().exec()
    const others = members.filter(m => changedIn(m).length)
    if (others.length) await User.updateMany({ ...scope, _id: { $in: others.map(m => m._id) } }, update, { session }).exec()
    return others
  })
  if (!renamed) return null
  for (const m of renamed) {
    await recordAuditEntry({
      orgId: String(m.orgId),
      userId: String(m._id),
      ...(m.operatorCode ? { operatorCode: m.operatorCode } : {}),
      action: 'update',
      module: 'admin',
      entityType: 'user',
      entityId: String(m._id),
      entityName: `${name.firstName} ${name.lastName}`,
      changes: Object.fromEntries(changedIn(m).map(f => [f, { from: m[f] || null, to: name[f] || null }])),
    })
  }
  return (await Identity.findById(identityId).exec())!
}

// ── Forgot and reset ────────────────────────────────────────────────────────────────────────

const RESET_TTL_MS = 60 * 60_000
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** The link a reset email carries. The token rides in the FRAGMENT: never sent to a server or logged. */
export function resetUrl(token: string): string {
  return `${config.email.appUrl}/auth/reset-password#token=${encodeURIComponent(token)}`
}

/**
 * Mail a reset link to the person with this address, if there is one. The caller answers the same
 * whatever happens here, so it cannot be used to learn who has an account; that is also why this
 * resolves to nothing and never throws for an unknown address.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  // FR-20.42: on a linked master a reset is lgrai.app's; the route says so before it gets here.
  if (isLinkedMaster()) return
  const identity = await Identity.findOne({ email: normalizeEmail(email) }).exec()
  if (!identity) return

  const token = randomBytes(32).toString('base64url')
  await AuthToken.create({
    purpose: 'password_reset',
    identityId: identity._id,
    tokenHash: hashToken(token),
    // B40 (mend 4): the address it goes to. The link proves the address only while the person still has it.
    email: identity.email,
    expiresAt: new Date(Date.now() + RESET_TTL_MS),
  })

  const locale = await localeOf(identity)
  const text = RESET_EMAIL[locale] ?? RESET_EMAIL.en
  const url = resetUrl(token)
  const html = `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<p>${esc(text.intro.replace('{email}', identity.email))}</p>
<p style="margin: 32px 0;">
  <a href="${url}" style="background:#1976d2;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">${esc(text.button)}</a>
</p>
<p style="color:#666;font-size:13px;">${esc(text.ignore)}</p>
</div>`
  // #1411 (mend 3): the mail log keeps the text without the link: a reset link is never stored readable.
  const result = await sendEmail({ to: identity.email, subject: text.subject, html, logBody: withoutLink(html, url) }).catch(err => {
    logger.warn({ err, identityId: identity._id }, 'Failed to send a password reset email')
    return null
  })
  // With no SendGrid key (local dev) the link would exist nowhere a developer can reach. Never in
  // production: there a missing key is a misconfiguration, and a log is no place for a credential.
  if (result && !result.ok && result.reason === 'not_configured' && process.env.NODE_ENV !== 'production') {
    logger.warn({ to: identity.email, resetUrl: url }, 'Email not configured — reset link for local use')
  }
}

/**
 * #1411 (mend 5, finding G): the address an administrator's "Send a reset link" goes to: the person's own, which the
 * link proves when it comes back. Null for a membership with no person (before the migration).
 */
export async function personAddressOf(identityId: unknown): Promise<string | null> {
  if (!identityId) return null
  const person = await Identity.findById(identityId, { email: 1 }).lean().exec()
  return person?.email ?? null
}

/**
 * Use a reset link: the password becomes the person's own, and the address is proven (they read
 * the mail), so a person still waiting for activation is live, with the memberships that waited
 * with them. Every other session and every other open link of theirs ends.
 *
 * B40 (mend 4): the mail proves only the address it went to (`email` on the token), so the address is proven, and the
 * person and their memberships made live, only while the person's address is still that one, in one conditional
 * update. A change of the address ends the open links too (`endAddressTokens`). ⚠ #1430 mend 3 (F-1): the PASSWORD too
 * is set only while the address is still the link's, in that same update: a link used while the address moved (its
 * token already spent, hashing) sets nothing and answers `reset_invalid`. A link made before addresses were recorded
 * (none can still be open: a link lasts an hour) sets nothing either.
 */
export async function resetPassword(token: string, next: string): Promise<void> {
  if (isLinkedMaster()) throw new IdentityError('edit_on_lgrai')
  const now = new Date()
  const row = await AuthToken.findOneAndUpdate(
    { tokenHash: hashToken(token), purpose: 'password_reset', usedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
    { new: true },
  ).exec()
  if (!row) throw new IdentityError('reset_invalid')

  const hash = await Bun.password.hash(next)
  // #1411: the FIRST proof of the address (`emailVerified` false) ends everything set on the account before it, as an
  // activation link's does (`provenByMail`): the password is the reader's, and an administrator's or a registrant's
  // on-prem credentials, unconfirmed provider links and open links end with theirs. The memberships waiting with the
  // person go live in the same transaction. A person proven before resets as they always did, below.
  const first = await inTransaction(async session => {
    if (!(await provenByMail(row.identityId, row.email, hash, session, { now, unproven: true }))) return false
    await User.updateMany(
      { identityId: row.identityId, isActive: false, deactivatedAt: null, ...(await homeScope()) },
      { $set: { isActive: true } },
      { session },
    ).exec()
    return true
  })
  if (first) {
    forgetIdentity(row.identityId)
    return
  }

  // A person proven before: the password and the proof in ONE update, on the address the link went to.
  if (!row.email) throw new IdentityError('reset_invalid')
  const proof = { isActive: true, emailVerified: true, emailVerifiedAt: now }
  if (!(await setOwnPassword(row.identityId, hash, { email: row.email }, proof))) throw new IdentityError('reset_invalid')
  await User.updateMany({ identityId: row.identityId, isActive: false, deactivatedAt: null, ...(await homeScope()) }, { $set: { isActive: true } }).exec()
  await AuthToken.updateMany({ identityId: row.identityId, purpose: 'password_reset', usedAt: null }, { $set: { usedAt: now } }).exec()
}

// ── Joining and founding ────────────────────────────────────────────────────────────────────

/**
 * Accept an invitation as the signed-in person: a new membership in the invite's org, with the
 * invite's role. The invite is consumed BEFORE the membership is created (`incrementUseCount` is
 * the atomic check that the last use is ours, the S-17 pattern) and given back if creating fails.
 * An invitation that a linked server proposed for an org living there makes no membership here: it
 * records the join (`member-join.service#acceptNodeInvite`), and the server makes the membership.
 * B40 (mend 4): a member's invitation (`existingMember`) records nothing here: a one-time code goes to the invited
 * address (`member-confirmation.service#mailMemberConfirmation`), and the join is recorded when it comes back
 * ({@link confirmJoinByInvite}).
 *
 * #1628: the invitation's role is read before anything is written or mailed (`startingRoleOf`), and the membership is
 * made with it. `start`: read already, by a confirmation that did so before its code was spent.
 */
export async function joinOrgByInvite(identityId: unknown, code: string, start?: StartingRole | null): Promise<{ member: IUser; org: IOrg; identity: IIdentity } | NodeJoinAnswer | ConfirmationMailed> {
  const identity = await Identity.findById(identityId).select('+password').exec()
  const invite = await inviteDao.findByCode(code)
  if (!identity || !invite) throw new IdentityError('invite_invalid')
  if (!inviteDao.validate(invite).valid) {
    // B29: the person whose join of a server's invitation waits accepts again: the same answer, nothing written.
    // A join that no server took is settled first, and then it waits no longer.
    const join = await settleJoin(invite)
    const org = isOwnWaitingJoin({ origin: invite.origin, join }, identity._id) ? await Org.findById(invite.orgId).exec() : null
    if (org) return { joined: 'pending', org }
    throw new IdentityError('invite_invalid')
  }
  if (invite.targetEmail && normalizeEmail(invite.targetEmail) !== identity.email) throw new IdentityError('invite_for_other_email')
  // #1411 (mend 3): an invitation pinned to an address is for whoever reads that mailbox, and an account at an address
  // nothing proved may be someone else's (`confirmsAddressFirst`). So its acceptance mails a code to the address, and the
  // invitation is accepted only when the code comes back with the password the reader chooses
  // (`confirmJoinByInvite`): their own credential, set there, so rule 3 is not asked of them here. Nobody is refused a
  // sign-in for it (the coordinator's ruling: 81 of production's people have an unproven address and an admin's or a
  // migrated password); only accepting such an invitation asks for the code.
  const proveFirst = confirmsAddressFirst(identity, invite)
  if (!proveFirst && !hasOwnCredential(identity)) throw new IdentityError('own_password_required')

  const org = await Org.findById(invite.orgId).exec()
  if (!org) throw new IdentityError('invite_invalid')
  // B40 (mend 5): a member's invitation names a membership the org's SERVER holds, and gives it only by that server's
  // adoption. With the org's home here (moved back to lgrai.app) there is no such server: it is void, and never falls
  // through to a plain join below, which would make a membership here with no code asked.
  if (invite.existingMember === true && (invite.origin !== 'node' || (await isHomeHere(org._id)))) throw new IdentityError('invite_invalid')
  // FR-20.5: never a membership in an org whose home is elsewhere; joining it is carried to its master.
  if (!(await isHomeHere(org._id))) {
    // FR-20.42 (B29): an invitation the org's server proposed is accepted here as a join, which that server takes.
    if (invite.origin === 'node') {
      if (invite.existingMember === true) return mailMemberConfirmation(identity, invite, org)
      return proveFirst ? mailAddressConfirmation(identity, invite, org) : acceptNodeInvite(identity, invite, org)
    }
    throw new IdentityError('org_home_elsewhere')
  }
  await assertNotMember(identity, org._id)
  if (start === undefined) start = await startingRoleOf(org._id, { roleId: invite.assignRoleId })
  if (proveFirst) return mailAddressConfirmation(identity, invite, org)

  const claimed = await inviteDao.incrementUseCount(String(invite._id))
  if (!claimed) throw new IdentityError('invite_invalid')
  try {
    // FR-27.3: the invite's role, else the org's default role, else the built-in Member.
    return { member: await createMembership(identity, org, startingRoleFields(start, invite.inviterId)), org, identity }
  } catch (err: any) {
    await inviteDao.releaseUse(String(invite._id)).catch(() => undefined)
    // B40 (mend 5): two acceptances at once by one person, or a row of the org at the person's address made meanwhile:
    // a membership is there already, which is a refusal the person is told, never a raw duplicate key.
    if (err?.code === 11000) throw new IdentityError('already_member')
    throw err
  }
}

/** S-09: a password has at least 12 characters (the route's body says so too). */
export const PASSWORD_MIN = 12

/**
 * B40 (mend 4): the code mailed to the invited address at the acceptance of a member's invitation comes back, from the
 * signed-in person. The acceptance's checks hold again (the invitation names the person's address), then the code is
 * redeemed (`member-confirmation.service#redeemMemberConfirmation`: one try counted, the code, its bounds), and only
 * then is the join recorded, with the proof (`acceptNodeInvite`). Asked again once it is recorded, it answers the same
 * and writes nothing.
 *
 * B40 (mend 6): the confirmation is RESET-GRADE. Proving the mailbox here takes the account over: the person sets a
 * new password in this same step (`newPassword`, checked before a try of the code is spent), and the record of the
 * join, in its transaction, makes it the only credential of the account (`acceptNodeInvite`'s `reset`: every other
 * password, provider link, session, refresh family, on-prem credential and open token ends). So no credential set
 * before the confirmation, by anyone, in any order, survives it; mend 5's "a password of your own" check is no longer
 * asked here, as the confirmation sets one. A person who signs in only with a provider sets a password here too, and
 * links the provider again at their next provider sign-in (their address is proven now). Answers the person as the
 * reset left them when it recorded the join (`identity`: the route gives this browser a fresh session on it, in the
 * membership its session was in, `member`, while that is still theirs and active).
 */
export async function confirmJoinByInvite(
  identityId: unknown,
  code: string,
  given: unknown,
  newPassword: unknown,
  /** The membership the confirming session is in, if any: its fresh session is for it, while it is still theirs. */
  sessionMemberId?: string,
): Promise<(NodeJoinAnswer & { identity?: IIdentity; member?: IUser | null }) | JoinedHere> {
  const identity = await Identity.findById(identityId).select('+password').exec()
  const invite = await inviteDao.findByCode(code)
  if (!identity || !invite) throw new IdentityError('invite_invalid')
  // #1411 (mend 3): the code of an invitation pinned to an address the person had not proven (`confirmsAddressFirst`).
  if (invite.existingMember !== true) return confirmAddressByInvite(identity, invite, code, given, newPassword, sessionMemberId)
  if (invite.origin !== 'node') throw new IdentityError('invite_invalid')
  const org = await Org.findById(invite.orgId).exec()
  if (!org) throw new IdentityError('invite_invalid')
  if (isOwnWaitingJoin(invite, identity._id)) return { joined: 'pending', org }
  // B40 (mend 5): as at the acceptance, void once the org's home is lgrai.app; refused before a try of the code is spent.
  if (await isHomeHere(org._id)) throw new IdentityError('invite_invalid')
  if (!invite.targetEmail || normalizeEmail(invite.targetEmail) !== identity.email) throw new IdentityError('invite_for_other_email')
  if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN || newPassword.length > 256) {
    throw new IdentityError('confirmation_password')
  }
  const passwordHash = await Bun.password.hash(newPassword)
  const proof = await redeemMemberConfirmation(identity, invite, given)
  const joined = await acceptNodeInvite(identity, invite, org, proof.at, proof, { passwordHash })
  const member = sessionMemberId ? await User.findOne({ _id: sessionMemberId, identityId: identity._id, isActive: true }).exec() : null
  return { ...joined, identity: (await Identity.findById(identity._id).exec()) ?? undefined, member }
}

/** #1411 (mend 3): an invitation of an org whose home is here, accepted once the code came back: the membership it made. */
export interface JoinedHere {
  joined: 'here'
  org: IOrg
  member: IUser
  identity: IIdentity
}

/**
 * #1411 (mend 3): the code mailed when a person whose address nothing proved accepted an invitation pinned to it
 * (`confirmsAddressFirst`) comes back, with the password they choose. The code proves the mailbox, as an activation link
 * or a reset does, so it is RESET-GRADE (`identity.service.ts#provenByMail`, in one transaction): the password becomes the
 * one chosen here (`passwordSetBy: self`), the address is proven, and every credential set before it ends (sessions,
 * refresh families, on-prem credentials, unconfirmed provider links, open links and codes). Whoever made the account at
 * this address, or set its password, or changed its address to this one, is left nothing. Then, and only then, the
 * invitation is accepted as the proven person's (`joinOrgByInvite`: a membership here, or a join the org's server takes).
 *
 * The password is checked before a try of the code is spent, and the code is redeemed as a member's is (one try counted,
 * five at most, the newest only, bound to the invitation, the person and the address: `redeemMemberConfirmation`).
 */
async function confirmAddressByInvite(
  identity: IIdentity,
  invite: IInvite,
  code: string,
  given: unknown,
  newPassword: unknown,
  sessionMemberId?: string,
): Promise<(NodeJoinAnswer & { identity?: IIdentity; member?: IUser | null }) | JoinedHere> {
  if (!invite.targetEmail) throw new IdentityError('invite_invalid')
  if (normalizeEmail(invite.targetEmail) !== identity.email) throw new IdentityError('invite_for_other_email')
  if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN || newPassword.length > 256) {
    throw new IdentityError('confirmation_password')
  }
  // #1628: a membership made here gets the invitation's role: read before a try of the code is counted and the password set.
  const start = (await isHomeHere(invite.orgId)) ? await startingRoleOf(invite.orgId, { roleId: invite.assignRoleId }) : undefined
  const passwordHash = await Bun.password.hash(newPassword)
  const proof = await redeemMemberConfirmation(identity, invite, given)
  // #1412: the code is used in the proof's own transaction, and only with it: a proof that gives way leaves it open.
  const notProven = new Error('not proven')
  const proven = await inTransaction(async session => {
    if (!(await spendProof(proof, session, proof.at))) return false
    if (!(await provenByMail(identity._id, proof.targetEmail, passwordHash, session, { now: proof.at }))) throw notProven
    return true
  }).catch((e: unknown) => {
    if (e === notProven) return false
    throw e
  })
  if (!proven) throw new IdentityError('confirmation_spent')
  forgetIdentity(identity._id)
  const joined = await joinOrgByInvite(identity._id, code, start)
  const fresh = (await Identity.findById(identity._id).exec())!
  if ('joined' in joined) {
    // The address is proven now: no code is asked again. A server's invitation is a join, which its server takes.
    if (joined.joined !== 'pending') throw new IdentityError('confirmation_spent')
    const member = sessionMemberId ? await User.findOne({ _id: sessionMemberId, identityId: identity._id, isActive: true }).exec() : null
    return { joined: 'pending', org: joined.org, identity: fresh, member }
  }
  return { joined: 'here', org: joined.org, member: joined.member, identity: fresh }
}

/** An open invitation pinned to the person's own address, as {@link ownInvitation} finds it. */
export interface OwnInvitation {
  invite: IInvite
  org: IOrg
}

/**
 * #1411 (mend 4): the invitation this id names, if it is an open one pinned to the person's own address: not a member's
 * (B40's goes by its own mail) and not a bundle's stand-in. Null for anything else, which the route answers as it
 * answers the owner, so it tells nothing of invitations that are not the person's. Mend 5 (N1): asked BEFORE the mail's
 * limit is read or counted, so a stranger's posts never spend the owner's allowance.
 */
export async function ownInvitation(identityId: unknown, inviteId: string): Promise<OwnInvitation | null> {
  if (isLinkedMaster() || !/^[0-9a-f]{24}$/i.test(inviteId)) return null
  const identity = await Identity.findById(identityId, { email: 1 }).lean().exec()
  if (!identity) return null
  const invite = await Invite.findOne({ _id: inviteId, targetEmail: identity.email, status: 'active', existingMember: { $ne: true } })
    .collation({ locale: 'en', strength: 2 })
    .exec()
  if (!invite || !inviteDao.validate(invite).valid || isWithheldInviteCode(invite.code)) return null
  const org = await Org.findById(invite.orgId).exec()
  return org ? { invite, org } : null
}

/**
 * #1411 (mend 4): mail the person's own invitation ({@link ownInvitation}) to their address again: the org picker lists
 * one that asks the address confirmed first with nothing naming its org or role (mend 5, N3:
 * `auth.controller.ts#invitationsFor`), so the mail names both. Answers whether a mail went out (mend 5, N1: only such a
 * mail is counted against the limit).
 */
export async function mailOwnInvitation({ invite, org }: OwnInvitation): Promise<boolean> {
  const inviter = invite.inviterId ? await User.findOne({ _id: invite.inviterId, orgId: invite.orgId }, { firstName: 1, lastName: 1 }).lean().exec() : null
  const inviterName = `${inviter?.firstName ?? ''} ${inviter?.lastName ?? ''}`.trim() || org.name
  const role: any = invite.assignRoleId ? await Role.findOne({ _id: invite.assignRoleId, orgId: invite.orgId }, { name: 1 }).lean().exec() : null
  const outcome = await mailInvite(
    invite,
    { _id: org._id, name: org.name, settings: { locale: org.settings?.locale, timezone: org.settings?.timezone } },
    inviterName,
    { roleName: role?.name },
  )
  return !!outcome?.sent
}

/** Who adds a person (`addExistingMember`): the session's membership (`id`), its person (`iid`) and its role's grant. */
export type AddingActor = Parameters<typeof assignRole>[0] & { iid?: string }

/**
 * Owner, 2026-12-13: add a person who already has an LGR account to this org, without an invitation, as whoever may
 * invite (`invites.manage`, the route's). The join's steps (`joinOrgByInvite`), with the actor in the invitation's
 * place: the org's home here (FR-20.5), a role within the actor's reach (FR-27.8, as an invitation), not already an
 * active member, then the membership (`createMembership`) and its role (`giveStartingRole`, the history entry naming
 * the actor). A membership of the person here that was switched off is switched on again with the chosen role, as the
 * Users page switches one on, never a second one.
 *
 * ⚠ Privacy: only someone the actor already works with, an ACTIVE member of another org where the actor is active too.
 * No account, or an account the actor shares no such org with, is ONE answer (`invite_instead`), so the route never
 * tells whether an address has an account, and no stranger's name reaches another org without their acceptance. The
 * role is decided before the person is looked up, so its refusal says nothing of them either.
 *
 * No seat limit: an accepted invitation applies none (`subscription.maxUsers` is read by no path that adds a person).
 * Rule 3 (a credential the person owns) is not asked: the person does not act here, the actor does, and the staff an
 * owner adds were given their passwords by an administrator.
 *
 * #1411 (mend 4, finding 6): a person whose address nothing proved (`emailVerified` not true) gets no NEW membership
 * here: the same answer, `invite_instead`, and the dialog offers the invitation with the same address and role. An
 * account at an address proves nothing of its mailbox (`confirmsAddressFirst`): attached at once, the org's data would
 * reach whoever holds the account, and nobody is there at the add to type a mailed code. The invitation asks that code
 * at its acceptance, and proves the address. A membership of theirs here that was switched off is switched on as the
 * Users page switches one on (`adminActivated`'s rules): nothing new is attached.
 */
export async function addExistingMember(
  actor: AddingActor,
  orgId: string,
  input: { email: string; roleId?: string },
): Promise<AddedMember | InvitedToConfirm> {
  const org = await Org.findById(orgId).exec()
  if (!org || !(await isHomeHere(org._id))) throw new IdentityError('org_home_elsewhere')
  const roleId = input.roleId || (await roleWhenNoneNamed(actor, orgId))
  await assertAssignable(actor, orgId, roleId)

  const address = normalizeEmail(input.email)
  const identity = address ? await Identity.findOne({ email: address }).exec() : null
  const here = identity ? await User.findOne({ identityId: identity._id, orgId: org._id }).exec() : null
  // Already in this org: a person the actor sees in its users list, so saying so tells nothing new.
  if (here?.isActive) throw new IdentityError('already_member')
  if (!here && address && (await User.exists({ orgId: org._id, email: address }).collation({ locale: 'en', strength: 2 }).exec())) {
    throw new IdentityError('already_member')
  }
  if (!identity || !(await worksWith(actor.iid, identity._id, org._id))) throw new IdentityError('invite_instead')
  // #1411 (mend 5, N2): the refusal stays (nothing proved the address is this account's), but the same click mails the
  // invitation that proves it: one step, not two.
  if (!here && identity.emailVerified !== true) return inviteToConfirm(actor, org, address, roleId)

  const start = await startingRoleOf(org._id, { roleId })
  let member: IUser
  if (here) {
    // As the Users page switches a membership on (`PUT /user/:id`, isActive): the deactivation date goes. The role is
    // given as a change of role, with its history entry and its audit row.
    await assignRole(actor, orgId, String(here._id), roleId)
    await User.updateOne({ _id: here._id, orgId: org._id }, { $set: { isActive: true, deactivatedAt: null } }).exec()
    forgetMembership(here._id)
    member = (await User.findOne({ _id: here._id, orgId: org._id }).exec())!
  } else {
    let made: IUser | undefined
    try {
      made = await createMembership(identity, org)
      await giveStartingRole(org._id, made._id, start, actor.id)
    } catch (err: any) {
      const madeId = made?._id
      if (madeId) {
        await User.deleteOne({ _id: madeId, orgId: org._id }).exec()
          .catch(cleanup => logger.warn({ err: cleanup, memberId: madeId }, 'Could not remove a membership after a failed add'))
      }
      // Two adds of one person at once: the second meets the first's membership.
      if (err?.code === 11000 && err?.keyPattern?.identityId) throw new IdentityError('already_member')
      throw err
    }
    member = (await User.findOne({ _id: made._id, orgId: org._id }).exec())!
  }

  // The org's trail: who added whom, with which role. Written before the answer, as a join's sign-in is.
  await recordAuditEntry({
    orgId,
    userId: actor.id,
    action: here ? 'update' : 'create',
    module: 'admin',
    entityType: 'user',
    entityId: String(member._id),
    entityName: `${member.firstName ?? ''} ${member.lastName ?? ''}`.trim() || member.email,
    changes: [
      { field: 'method', oldValue: null, newValue: 'add_existing' },
      { field: 'role', oldValue: null, newValue: start?.role?.name ?? null },
      ...(here ? [{ field: 'isActive', oldValue: false, newValue: true }] : []),
    ],
  })
  return { member, reactivated: !!here }
}

/** What an add made: the membership, and whether it was one switched off and now on again. */
export interface AddedMember {
  member: IUser
  reactivated: boolean
}

/** #1411 (mend 5, N2): what an add of a person whose address nothing proved did instead: it mailed them an invitation. */
export interface InvitedToConfirm {
  invited: true
  invite: IInvite
  /** Whether the mail went out (`mailInvite`'s outcome). */
  email: Awaited<ReturnType<typeof mailInvite>>
}

/**
 * #1411 (mend 5, N2): "Add now" for a person the actor works with whose address nothing proved. No membership is attached
 * (an account at an address proves nothing of its mailbox: finding 6), but the click is not wasted: an invitation pinned
 * to the address, with the role chosen, is made (or the org's open one for that address and role is reused) and mailed.
 * Accepting it mails the code that proves the address (`confirmsAddressFirst`), and joins only then. ⚠ goran's open
 * question: a staffer whose address is not a real mailbox can never prove it, so never joins a second org this way.
 *
 * #1426: every click mailed. Limited as the invitation's own mail is (`login-throttle.service.ts#addNowKeys`): per
 * invitation and actor, and per org and address (#1430 F6: so one org never spends every other org's mails), under a
 * higher per-address ceiling, read BEFORE anything is made, and counted only for a mail that went out. Past it the click
 * makes nothing and mails nothing: 429 `invite_mail_limit`.
 */
async function inviteToConfirm(actor: AddingActor, org: IOrg, address: string, roleId: string): Promise<InvitedToConfirm> {
  const open = await Invite.findOne({ orgId: org._id, targetEmail: address, assignRoleId: roleId, status: 'active', existingMember: { $ne: true } })
    .sort({ createdAt: -1 })
    .exec()
  const reuse = open && inviteDao.validate(open).valid && !isWithheldInviteCode(open.code) ? open : null
  const who = String(actor.iid ?? actor.id)
  // A throttle that cannot be read fails OPEN, as the sign-in's does.
  const retryAfter = await addNowRetryAfterSeconds(String(org._id), reuse ? String(reuse._id) : null, who, address).catch(err => {
    logger.warn({ err }, 'Add now throttle read failed')
    return 0
  })
  if (retryAfter > 0) throw new IdentityError('invite_mail_limit')
  const invite = reuse ?? (await inviteDao.createInvite({ orgId: String(org._id), inviterId: actor.id, targetEmail: address, assignRoleId: roleId }))
  if (!reuse) {
    await recordAuditEntry({
      orgId: String(org._id), userId: actor.id, action: 'create', module: 'admin', entityType: 'invite', entityId: String(invite._id), entityName: address,
    })
  }
  const inviter = await User.findOne({ _id: actor.id, orgId: org._id }, { firstName: 1, lastName: 1, email: 1 }).lean().exec()
  const inviterName = `${inviter?.firstName ?? ''} ${inviter?.lastName ?? ''}`.trim() || inviter?.email || 'LGR'
  const email = await mailInvite(invite, { _id: org._id, name: org.name, settings: { locale: org.settings?.locale, timezone: org.settings?.timezone } }, inviterName)
  if (email?.sent) await recordAddNowMail(String(org._id), String(invite._id), who, address).catch(err => logger.warn({ err }, 'Add now throttle write failed'))
  return { invited: true, invite, email }
}

/** The role an add that names none gives: the org's default when the actor may give it, else the built-in Member (as an invitation). */
async function roleWhenNoneNamed(actor: AddingActor, orgId: string): Promise<string> {
  const fallback = await defaultRoleOf(orgId)
  if (fallback && (await mayAssign(actor, orgId, fallback))) return fallback
  const member: any = await Role.findOne({ orgId, isBuiltin: true, templateKey: 'member' }, { _id: 1 }).lean().exec()
  if (!member) throw new RoleRefusal(422, { code: 'no_role', message: 'This organization has no role to give.' })
  return String(member._id)
}

/** Whether the person is an active member of an org, other than this one, where the actor is active too. */
async function worksWith(actorIdentityId: unknown, personId: unknown, orgId: unknown): Promise<boolean> {
  if (!actorIdentityId) return false
  const mine = await User.distinct('orgId', { identityId: actorIdentityId, isActive: true, orgId: { $ne: orgId } }).exec()
  if (!mine.length) return false
  return !!(await User.exists({ identityId: personId, isActive: true, orgId: { $in: mine } }).exec())
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Found an org as the signed-in person, who becomes its admin. */
export async function createOrgForPerson(
  identityId: unknown,
  input: { name: string; slug: string; baseCurrency?: string; locale?: string },
): Promise<{ member: IUser; org: IOrg; identity: IIdentity }> {
  // FR-20.42 (B29): a linked master founds no org: one is founded on lgrai.app and moved to it. Refused before
  // anything is read or written.
  if (isLinkedMaster()) throw new IdentityError('found_on_lgrai')
  const identity = await Identity.findById(identityId).select('+password').exec()
  if (!identity) throw new IdentityError('own_password_required')
  if (!hasOwnCredential(identity)) throw new IdentityError('own_password_required')
  const slug = input.slug.trim().toLowerCase()
  if (!SLUG.test(slug)) throw new IdentityError('slug_taken', 'An organization address uses lowercase letters, digits and dashes.')
  if (await Org.exists({ slug }).exec()) throw new IdentityError('slug_taken')

  let org: IOrg
  try {
    org = await Org.create({
      name: input.name.trim(),
      slug,
      settings: defaultOrgSettings({ baseCurrency: input.baseCurrency, locale: input.locale }),
      subscription: { plan: 'free', maxUsers: 5 },
    })
  } catch (err: any) {
    if (err?.code === 11000) throw new IdentityError('slug_taken')
    throw err
  }
  let member: IUser | undefined
  try {
    // FR-20.18: on a master the new org is the master's, before any write for it.
    await homeNewOrg(org._id)
    member = await createMembership(identity, org)
    await provisionNewOrg(org, member)
    return { member, org, identity }
  } catch (err) {
    if (member) await User.deleteOne({ _id: member._id }).catch(() => undefined)
    await Org.deleteOne({ _id: org._id }).catch(() => undefined)
    await unhomeNewOrg(org._id).catch(() => undefined)
    throw err
  }
}

/**
 * A membership for an existing person: their address and names, the operator code a POS receipt
 * is printed under, and a username free in that org. Its legacy password copy is the person's own
 * hash. FR-27 P3-5 (#529): no legacy role, sets or permissions; the caller gives the role, with the row (`role`:
 * `startingRoleFields`) or after it (`giveStartingRole`). Either opens the role history (Н-18).
 */
async function createMembership(identity: IIdentity, org: IOrg, role: ReturnType<typeof startingRoleFields> = {}): Promise<IUser> {
  const operatorCode = await allocateOperatorCode(String(org._id))
  const hash = identity.password // the legacy per-org copy is the person's own hash
  const member = await User.create({
    email: identity.email,
    username: await freeUsername(org._id, await preferredUsername(identity)),
    password: hash,
    identityId: identity._id,
    firstName: identity.firstName,
    middleName: identity.middleName,
    lastName: identity.lastName,
    avatar: identity.avatar,
    operatorCode,
    orgId: org._id,
    isActive: true,
    ...role,
  })
  return member
}

/** The name the person already goes by in another org, else their address's local part. */
export async function preferredUsername(identity: Pick<IIdentity, '_id' | 'email'>): Promise<string> {
  const other = await User.findOne({ identityId: identity._id }, { username: 1 }).sort({ createdAt: 1 }).lean().exec()
  const base = other?.username || identity.email.split('@')[0]
  return base.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 30) || 'user'
}

/** `base`, or `base2`, `base3`… whichever is free in this org (usernames are unique per org). */
export async function freeUsername(orgId: unknown, base: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? base : `${base}${n}`
    if (!(await User.exists({ orgId, username: candidate }).exec())) return candidate
  }
  return `${base}-${randomBytes(3).toString('hex')}`
}

// ── The reset email ─────────────────────────────────────────────────────────────────────────

export type Locale = 'en' | 'bg' | 'de' | 'mk'

/** The language of the org the person was last in, else their first org's, else English. */
export async function localeOf(identity: Pick<IIdentity, '_id' | 'lastOrgId'>): Promise<Locale> {
  const orgId = identity.lastOrgId ?? (await User.findOne({ identityId: identity._id }, { orgId: 1 }).lean().exec())?.orgId
  const org = orgId ? await Org.findById(orgId, { 'settings.locale': 1 }).lean().exec() : null
  const locale = (org as any)?.settings?.locale
  return locale && locale in RESET_EMAIL ? (locale as Locale) : 'en'
}

const RESET_EMAIL: Record<Locale, { subject: string; intro: string; button: string; ignore: string }> = {
  en: {
    subject: 'Reset your LGR password',
    intro: 'Someone (hopefully you) asked to reset the password of your LGR account {email}. The link works once, for 60 minutes:',
    button: 'Choose a new password',
    ignore: 'If you did not ask for this, ignore this email. Your password stays as it is.',
  },
  bg: {
    subject: 'Нулиране на паролата за LGR',
    intro: 'Някой (надяваме се вие) поиска нулиране на паролата за вашия LGR акаунт {email}. Връзката работи веднъж, в рамките на 60 минути:',
    button: 'Изберете нова парола',
    ignore: 'Ако не сте поискали това, игнорирайте този имейл. Паролата ви остава непроменена.',
  },
  de: {
    subject: 'LGR-Passwort zurücksetzen',
    intro: 'Jemand (hoffentlich Sie) hat angefordert, das Passwort Ihres LGR-Kontos {email} zurückzusetzen. Der Link funktioniert einmal, 60 Minuten lang:',
    button: 'Neues Passwort wählen',
    ignore: 'Wenn Sie das nicht angefordert haben, ignorieren Sie diese E-Mail. Ihr Passwort bleibt unverändert.',
  },
  mk: {
    subject: 'Ресетирање на лозинката за LGR',
    intro: 'Некој (се надеваме вие) побара ресетирање на лозинката за вашата LGR сметка {email}. Врската работи еднаш, 60 минути:',
    button: 'Изберете нова лозинка',
    ignore: 'Ако не сте го побарале ова, игнорирајте ја оваа порака. Лозинката останува иста.',
  },
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
