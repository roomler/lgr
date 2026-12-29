import { AuthToken, Code, Identity, IdpCode, Invite, OAuthHandoff, OnpremCredential, RefreshToken, User, type IIdentity, type IUser, type PasswordSetBy } from 'db/models'
import { homeScope } from 'db/home/home'
import type { ClientSession, Types } from 'mongoose'
import { logger } from '../../logger/logger.js'
import { normalizeEmail } from './email.js'
import { forgetIdentity } from './session.service.js'
import { endMemberActivations } from './address-tokens.js'
import { isLinkedMaster } from '../node/link.js'
import { inTransaction } from '../transaction.js'

/**
 * The person behind every org membership (multi-org sign-in, Phase 1B).
 *
 * Phase 1A gave every existing `User` an `Identity` by migration. This module keeps them in step:
 * every path that creates a user either creates the person's identity with it or, where the person
 * has proven who they are, attaches the new membership to the identity they already have; every
 * path that edits a credential or a name edits the identity.
 *
 * **An org admin never controls the credentials of someone who also works in another org.** An
 * admin of org A who could set the password of a person also in org B would have org B. So:
 *   - creating a user at an address that is already someone's is refused (`identity_exists`);
 *     the person is invited instead, and joins by proving it is them;
 *   - the password, email and name of a person with an active membership elsewhere are refused
 *     to an org admin (`identity_shared`). Role, permissions, position and username stay per org.
 *     Their NAME is still theirs to change: on their account page (`account.service#changeOwnName`),
 *     and an admin on their own row too. Never their own email or password from that row.
 *
 * **Before the migration has run** a person may still be unlinked `User` rows. An address counts
 * as taken when ANY user has it, and a consented join that finds such rows leaves the new
 * membership unlinked for the migration to group: an identity made now would split the person in
 * two (the migration never links users to an identity that already exists).
 */

export { normalizeEmail }

export type IdentityRefusal =
  | 'identity_exists'
  | 'account_exists'
  | 'identity_shared'
  | 'email_taken'
  | 'unverified_email'
  | 'link_unconfirmed'
  // Phase 4: the person's own account
  | 'own_password_required'
  | 'already_member'
  | 'membership_deactivated'
  | 'invite_invalid'
  | 'invite_for_other_email'
  | 'wrong_password'
  | 'no_password'
  | 'slug_taken'
  | 'reset_invalid'
  | 'name_required'
  // FR-20.5: the org's home is another server
  | 'org_home_elsewhere'
  // FR-20.42: a linked master's people are lgrai.app's
  | 'edit_on_lgrai'
  // FR-20.42 (B29): a linked master makes no person; they join it by an invitation accepted on lgrai.app
  | 'create_on_lgrai'
  // FR-20.42 (B29): "Add user" on a linked master; the person is invited instead
  | 'invite_only'
  // FR-20.42 (B29): a linked master's invitations are accepted on lgrai.app, never at the master
  | 'accept_on_cloud'
  // FR-20.42 (B29): a linked master founds no org; one is founded on lgrai.app and moved to it
  | 'found_on_lgrai'
  // FR-20.42 (B29): the org's server cannot take a join now (not registered, a clone alarm, the org not active on it)
  | 'home_unavailable'
  // Owner, 2026-12-13: adding a person by address finds no one the actor works with: the one answer for no account
  // and for a stranger alike (`account.service#addExistingMember`)
  | 'invite_instead'
  // FR-20 B40 (mend 4): an invitation that names a membership a server holds is accepted only with the one-time code
  // mailed to the invited address at that moment (`member-confirmation.service.ts`)
  | 'confirmation_wrong'
  | 'confirmation_spent'
  | 'confirmation_attempts'
  | 'confirmation_limit'
  | 'confirmation_not_sent'
  // FR-20 B40 (mend 6): the confirmation takes the account over, so it sets a new password in the same step
  | 'confirmation_password'
  // #1411 (mend 5, finding G): a proven address's credentials belong to its person; an org admin sends a reset link
  | 'credentials_are_theirs'
  // #1426: a person's own address (and a proven person's own password) is changed on their account page, never by the
  // users form, where a session alone would change what recovers the account
  | 'change_on_account'
  // #1426: "Add now" mailed this person's invitation as often as it may in the window
  | 'invite_mail_limit'
  // #1426: a person's change of their own address
  | 'email_same'
  | 'email_invalid'
  | 'email_change_limit'
  // #1430 (mend 1, F3): the session asking or confirming a change of address is not the person's current one
  | 'session_ended'
  // #1430 (mend 2, B1): a person's own address moves only once the current one is proven
  | 'confirm_current_address'

const REFUSALS: Record<IdentityRefusal, { status: number; message: string }> = {
  identity_exists: {
    status: 409,
    message: 'This person already has an LGR account. Invite them to this organization instead.',
  },
  account_exists: { status: 409, message: 'This email already has an LGR account. Sign in with it instead.' },
  identity_shared: {
    status: 403,
    message: 'This person also works in another organization, so only they can change their password, email or name.',
  },
  email_taken: { status: 409, message: 'This email address is already in use.' },
  unverified_email: {
    status: 403,
    message: 'Your sign-in provider did not confirm this email address. Sign up with a password instead.',
  },
  link_unconfirmed: {
    status: 403,
    message:
      'This sign-in is linked to an account, but your provider does not confirm that account’s email address. Sign in with your password instead.',
  },
  own_password_required: {
    status: 403,
    message: 'Set a password of your own first (change it on your account page, or use “Forgot password”).',
  },
  already_member: { status: 409, message: 'You are already a member of this organization.' },
  membership_deactivated: {
    status: 403,
    message: 'Your membership in this organization was switched off. Ask its administrator.',
  },
  invite_invalid: { status: 400, message: 'This invitation is no longer valid.' },
  invite_for_other_email: { status: 403, message: 'This invitation is for a different email address.' },
  wrong_password: { status: 403, message: 'The current password is not right.' },
  no_password: { status: 409, message: 'This account has no password yet. Use “Forgot password” to set one.' },
  slug_taken: { status: 409, message: 'This organization address is taken. Choose another.' },
  reset_invalid: { status: 400, message: 'This link has expired or was already used. Ask for a new one.' },
  name_required: { status: 422, message: 'A first name and a last name are needed.' },
  org_home_elsewhere: {
    status: 409,
    message: 'This organization is managed on its own server. Join it there, or ask its administrator.',
  },
  edit_on_lgrai: {
    status: 409,
    // B40: a person this server made before invitations has no account on lgrai.app until an administrator invites them.
    message: 'This server is linked to lgrai.app: a person’s name, email and password are changed on lgrai.app, and reach this server from there. Without an account there yet, ask an administrator here to invite you to it from the Users page.',
  },
  create_on_lgrai: {
    status: 409,
    message: 'This server is linked to lgrai.app: a person joins it by an invitation, and their account is made on lgrai.app.',
  },
  invite_only: {
    status: 409,
    message: 'This server is linked to lgrai.app: a new person is added by an invitation, which they accept on lgrai.app.',
  },
  accept_on_cloud: {
    status: 409,
    message: 'This server is linked to lgrai.app: an invitation is accepted on lgrai.app, and from there the new member is added to this server.',
  },
  found_on_lgrai: {
    status: 409,
    message: 'This server is linked to lgrai.app: a new organization is founded on lgrai.app and then moved to this server.',
  },
  home_unavailable: {
    status: 409,
    message: 'This organization’s server cannot take new people right now. Try again later, or ask its administrator.',
  },
  invite_instead: {
    status: 422,
    message: 'There is no one we can add by this address. Send an invitation instead.',
  },
  confirmation_wrong: { status: 403, message: 'That code is not the one we mailed. Check the email and try again.' },
  confirmation_spent: {
    status: 409,
    message: 'This code no longer works: it lasts 15 minutes and is used once, and a change of your address or of the invitation ends it. Accept again for a new one.',
  },
  confirmation_attempts: { status: 429, message: 'Too many wrong codes. Accept again for a new one.' },
  confirmation_limit: { status: 429, message: 'Several codes were mailed in the last 15 minutes. Use the latest one, or wait a few minutes and accept again.' },
  confirmation_not_sent: { status: 503, message: 'The code could not be mailed just now. Try again in a moment.' },
  confirmation_password: {
    status: 422,
    message: 'Choose a new password of at least 12 characters. Confirming makes this account yours alone: every other password, linked sign-in and session of it ends.',
  },
  credentials_are_theirs: {
    status: 409,
    message: 'This person has confirmed their email; they set their own password. Send them a reset link instead.',
  },
  change_on_account: {
    status: 409,
    message: 'Change your own email address and password on your account page: a new address is confirmed by a code mailed to it.',
  },
  invite_mail_limit: { status: 429, message: 'Several invitations went to this person recently. Try again later.' },
  email_same: { status: 422, message: 'That is already your email address.' },
  email_invalid: { status: 422, message: 'Enter the new email address.' },
  email_change_limit: { status: 429, message: 'Several codes were mailed recently. Use the latest one, or try again later.' },
  session_ended: { status: 401, message: 'Sign in again: this session has ended.' },
  // #1430 mend 3 (F-4): the words of a person who works in ONE org. One in two or more is pointed to LGR support
  // instead (`address-change.service.ts#requestAddressChange`): no single org's administrator changes a shared address.
  confirm_current_address: {
    status: 409,
    message:
      'Confirm your current address first (we send a link to it from your account page), or ask your organisation’s administrator to change it.',
  },
}

/**
 * A refusal the HTTP layer answers with `status` and `{ code, message }`, and `details` when it has some: only what the
 * asking person may read about themselves (#1430 mend 3: `confirm_current_address` carries their own org count).
 */
export class IdentityError extends Error {
  readonly status: number
  constructor(readonly code: IdentityRefusal, message = REFUSALS[code].message, readonly details?: Record<string, unknown>) {
    super(message)
    this.status = REFUSALS[code].status
  }
}

/** User emails are stored as typed (older rows) or normalised (newer): compare without case. */
const ANY_CASE = { locale: 'en', strength: 2 } as const

/**
 * Is this address already someone's: an identity, or (until the migration has run) any user in
 * any org? `except` leaves out the person being edited.
 */
export async function emailInUse(email: string, except: { userId?: unknown; identityId?: unknown } = {}): Promise<boolean> {
  const address = normalizeEmail(email)
  if (!address) return false
  const identityFilter: Record<string, unknown> = { email: address }
  if (except.identityId) identityFilter._id = { $ne: except.identityId }
  if (await Identity.exists(identityFilter).exec()) return true

  const userFilter: Record<string, unknown> = { email: address }
  if (except.userId) userFilter._id = { $ne: except.userId }
  if (except.identityId) userFilter.identityId = { $ne: except.identityId }
  return !!(await User.exists(userFilter).collation(ANY_CASE).exec())
}

/** Users of this address that the migration has not linked yet. */
async function hasUnlinkedUsers(email: string): Promise<boolean> {
  return !!(await User.exists({ email: normalizeEmail(email), identityId: { $exists: false } }).collation(ANY_CASE).exec())
}

export interface NewIdentity {
  email: string
  /** A hash, never the password. */
  password?: string
  passwordSetBy?: PasswordSetBy
  /** For `passwordSetBy: 'admin'`: the org whose admin chose it. */
  passwordSetByOrgId?: Types.ObjectId | string
  firstName: string
  middleName?: string
  lastName: string
  avatar?: string
  isActive: boolean
  emailVerified?: boolean
  /** The provider account the person signed up with: trusted, since it IS how they proved it. */
  oauthProvider?: { provider: string; providerId: string }
}

/**
 * Create a person. An address or provider account that is already someone's is `refusal`.
 *
 * FR-20.42 (B29): the product's one maker of a person, and a linked master makes none (`create_on_lgrai`):
 * its people are lgrai.app's, and one reaches it only with an invitation's join, the move or a restore.
 * `unit/person-writers.test.ts` holds the list of every other insert of a person, each with its reason.
 */
export async function createIdentity(fields: NewIdentity, refusal: IdentityRefusal): Promise<IIdentity> {
  if (isLinkedMaster()) throw new IdentityError('create_on_lgrai')
  const now = new Date()
  try {
    return await Identity.create({
      email: normalizeEmail(fields.email),
      emailVerified: !!fields.emailVerified,
      emailVerifiedAt: fields.emailVerified ? now : undefined,
      password: fields.password,
      passwordSetBy: fields.password ? fields.passwordSetBy : undefined,
      passwordSetByOrgId: fields.password && fields.passwordSetBy === 'admin' ? fields.passwordSetByOrgId : undefined,
      passwordChangedAt: fields.password ? now : undefined,
      tokenVersion: 0,
      oauthProviders: fields.oauthProvider ? [{ ...fields.oauthProvider, verified: true, linkedAt: now }] : [],
      firstName: fields.firstName,
      middleName: fields.middleName,
      lastName: fields.lastName,
      avatar: fields.avatar,
      isActive: fields.isActive,
    })
  } catch (err: any) {
    if (err?.code === 11000) throw new IdentityError(refusal)
    throw err
  }
}

/** Undo `createIdentity` when what it was for failed. Never throws: it runs on an error path. */
export async function discardIdentity(identityId: unknown): Promise<void> {
  await Identity.deleteOne({ _id: identityId })
    .exec()
    .catch(err => logger.warn({ err, identityId }, 'Could not remove an identity after a failed sign-up'))
}

/**
 * B40 (mend 5): the states of a join that count as a membership of its organisation. A join of an organisation that
 * lives on its own server, recorded here (`member-join.service.ts#acceptNodeInvite`), becomes that organisation's
 * membership when the server takes it, and a member's join (`existingMember`) the membership the server holds, with its
 * role and operator code. So the person is shared from the moment it is recorded, not from the moment the server
 * took it: `accepted`, `joined`, and `ended`, which a late `joined` still takes (`member-join.service.ts#movableFrom`).
 * Only a `refused` join gives nothing. ⚠ Without it, the admin of the one organisation the person works in here could
 * set their password while the join waits, and sign in as them once the server adopted the membership.
 * Mend 6 (review 5, C): `joined` and `ended` hold only while they can still give a membership ({@link joinsHeld}).
 */
export const JOIN_STATES_HELD = ['accepted', 'joined', 'ended'] as const

/**
 * How long a join waits for its org's server after the acceptance, before it ends `not_taken` (`member-join.service.ts`
 * re-exports it): route 3 lists a join only inside it, so it is also how long a server may still take one.
 */
export const JOIN_WAIT_MS = 30 * 86_400_000

/**
 * B40 mend 6 (review 5, C): the joins of these people, of an organisation other than `orgId`, that still give them a
 * membership, as a `User` row counts only while it is active:
 * - `accepted`: always (the server may take it);
 * - `joined`: only while the cloud's copy of that membership (its `proposalId`, in its org) is there, active or not.
 *   Route 4 writes the copy before it says `joined`, so a copy gone is a membership that ended. #1411 (finding 4): a
 *   copy switched off still counts, since its server may switch it on again: else switching it off there handed the
 *   person's credentials back to the admin of the one org they work in here, who set a password the server then honours;
 * - `ended`: only while a late `joined` can still arrive: inside the window in which a server may still take it
 *   ({@link JOIN_WAIT_MS} from its acceptance), or while the cloud's copy of the membership is there and names no
 *   person, which a server's page or acknowledgement may still link to them.
 * Read in `session` when one is given. Answers the person of each join that holds.
 */
async function joinsHeld(filter: Record<string, unknown>, orgId: unknown, session?: ClientSession, now = new Date()): Promise<unknown[]> {
  const rows: any[] = await Invite.find(
    { origin: 'node', 'join.state': { $in: [...JOIN_STATES_HELD] }, orgId: { $ne: orgId }, ...filter },
    { orgId: 1, proposalId: 1, join: 1 },
  ).session(session ?? null).lean().exec()
  const settled = rows.filter(r => r.join?.state !== 'accepted' && r.proposalId)
  const copies: any[] = settled.length
    ? await User.find(
      { _id: { $in: settled.map(r => String(r.proposalId)) }, orgId: { $in: settled.map(r => r.orgId) } },
      { orgId: 1, identityId: 1, isActive: 1 },
    ).session(session ?? null).lean().exec()
    : []
  const copyOf = (r: any) => copies.find(c => String(c._id) === String(r.proposalId) && String(c.orgId) === String(r.orgId))
  return rows.filter(r => {
    if (r.join?.state === 'accepted') return true
    const copy = copyOf(r)
    // #1411 (finding 4): switched off or on, the copy is the server's membership; its server may switch it on again.
    if (r.join?.state === 'joined') return !!copy
    const waiting = now.getTime() - new Date(r.join?.acceptedAt ?? 0).getTime() < JOIN_WAIT_MS
    return waiting || (!!copy && copy.identityId == null)
  }).map(r => r.join.identityId)
}

/**
 * Active memberships this person holds outside `orgId`, and the joins recorded for them of another organisation that
 * still give one ({@link joinsHeld}). Read in `session` when one is given: an admin's edit asks again inside its write.
 */
export async function activeMembershipsElsewhere(identityId: unknown, orgId: unknown, session?: ClientSession): Promise<number> {
  const members = await User.countDocuments({ identityId, orgId: { $ne: orgId }, isActive: true }).session(session ?? null).exec()
  const joins = await joinsHeld({ 'join.identityId': identityId }, orgId, session)
  return members + joins.length
}

/** An org admin may set a person's password, email or name only while they work nowhere else, and join nowhere else. */
export async function canOrgAdminManageCredentials(identityId: unknown, orgId: unknown, session?: ClientSession): Promise<boolean> {
  return (await activeMembershipsElsewhere(identityId, orgId, session)) === 0
}

/**
 * #1411 (mend 5, finding G): **a proven address's credentials belong to its person.** The ONE check every admin path that
 * writes someone else's password, address, provider links or on-prem credentials asks (today `applyAdminIdentityEdit`,
 * behind `PUT /org/:orgId/user/:id`; no other admin path writes one: "Add user" makes a new person only, the scripts
 * leave an existing person's password as it is, and on-prem credentials and provider links are the person's own to set):
 * - `identity_shared`: they work or join elsewhere (B40), so no admin of one org holds what opens the others;
 * - `credentials_are_theirs`: their address is proven (`emailVerified`). Once a person has proven their mailbox, nobody
 *   else chooses the password that signs in as them: the admin of an org planted BEFORE the proof (Mallory's E, the
 *   person's only org) would otherwise set it the moment the proof ended hers, and sign in as them. The admin sends the
 *   mailed reset instead (`POST /org/:orgId/user/:id/reset-link`), which only the mailbox's reader can use.
 * A person whose address nothing proved (production's 81 store staff, all with an admin's or a migrated password) is the
 * admin's to manage, as before. Read in `session` when one is given: the edit asks again inside its write, and a proof
 * writes the person in its own transaction, so one of the two gives way.
 */
export async function adminCredentialsRefusal(
  identityId: unknown,
  orgId: unknown,
  session?: ClientSession,
): Promise<'identity_shared' | 'credentials_are_theirs' | null> {
  if (!(await canOrgAdminManageCredentials(identityId, orgId, session))) return 'identity_shared'
  const proven = await Identity.exists({ _id: identityId, emailVerified: true }).session(session ?? null).exec()
  return proven ? 'credentials_are_theirs' : null
}

/**
 * Of these people, those who work in another organisation than `orgId`, or join one ({@link activeMembershipsElsewhere}
 * for many at once): the users list marks them, and its form leaves their password, email and name alone.
 */
export async function peopleSharedElsewhere(identityIds: readonly unknown[], orgId: unknown): Promise<Set<string>> {
  if (!identityIds.length) return new Set()
  const [members, joins] = await Promise.all([
    User.distinct('identityId', { identityId: { $in: identityIds }, orgId: { $ne: orgId }, isActive: true }).exec(),
    joinsHeld({ 'join.identityId': { $in: identityIds } }, orgId),
  ])
  return new Set([...members, ...joins].map(String))
}

/**
 * #1411 (mend 5): of these people, those whose address is proven: the users list marks them (`addressProven`), and its
 * form offers "Send a reset link" in place of their address and password ({@link adminCredentialsRefusal}).
 */
export async function peopleWithProvenAddress(identityIds: readonly unknown[]): Promise<Set<string>> {
  if (!identityIds.length) return new Set()
  const ids = await Identity.distinct('_id', { _id: { $in: identityIds }, emailVerified: true }).exec()
  return new Set(ids.map(String))
}

/** What a provider says of the address it signed in: compared with the person's own. */
export interface ProviderAddress {
  email?: string
  emailVerified?: boolean
  /** The provider account signing in: the one link a provider's proof keeps (#1411 mend 4). */
  provider?: string
  providerId?: string
}

/** A provider account, as a person's link names it. */
export interface ProviderLink {
  provider: string
  providerId: string
}

/**
 * #1411 (mend 4), the coordinator's ruling: **a proof of a person's address, or a change of it, ends what came before
 * it.** Every path that proves an address or changes one goes through this ONE function, in the caller's transaction:
 *
 * - `mail`: a link or code mailed to `mailedTo` came back with the password its reader chose (an activation, a reset
 *   that is the first proof, an invitation's address code, B40's member confirmation). The password becomes that one
 *   (`passwordSetBy: self`, the legacy copies too), the address is proven and the person live.
 * - `provider`: a provider verified the person's own address, and nothing proved it before. The password goes, and the
 *   address is proven (an inactive person keeps it unproven: their activation link proves it).
 * - `registrant`: no proof. An administrator switched on a person whose registrant's password nothing proved
 *   (`auth.service.ts#adminActivated`): the password goes, the address stays unproven.
 * - `change`: the address became `address` (an administrator's edit, or on a server the identity feed and the join). It
 *   is unproven; the password stays (the staff an administrator manages sign in with it).
 *
 * In every case EVERY provider link goes, the person's and the memberships' own (homes here), verified or not, except
 * the provider account making a `provider` proof: a link names a mailbox of the provider's, and whoever linked it before
 * the proof, or at the old address, is not the address's owner (review 3's probes E and E2: Mallory's verified Google
 * link on an account she made survived its change to lena@x and Lena's proof, and signed her in to Lena's account).
 * Every session ends (`tokenVersion`, every refresh family; the feed's `change` takes the version lgrai.app sends,
 * `sessions: 'carried'`). A proof or a switch-on also tombstones every on-prem credential; a proof by mail and a change
 * end every open reset, activation and confirmation token and the memberships' activation links.
 *
 * Writes only while the person is as `turn` reads them (the address the link went to, unproven, ...): answers whether
 * it wrote. The caller forgets the person's cached sessions after its commit (`forgetIdentity`).
 */
export type AddressTurn =
  | { kind: 'mail'; mailedTo: string | null | undefined; passwordHash: string; unproven?: boolean; asRead?: Record<string, unknown> }
  | { kind: 'provider'; address: string; link: ProviderLink | null; active: boolean }
  | { kind: 'registrant'; passwordSetBy: PasswordSetBy | undefined }
  | { kind: 'change'; address: string; sessions: 'end' | 'carried' }

export async function addressTurns(identityId: unknown, turn: AddressTurn, session: ClientSession, now = new Date()): Promise<boolean> {
  const filter: Record<string, unknown> = { _id: identityId }
  const set: Record<string, unknown> = {}
  const unset: Record<string, 1> = {}
  /** The links that go: all of them, or (a provider's proof) every one but the provider account making it. */
  let pull: Record<string, unknown> | null = null
  let ends: EndCredentials
  const noPassword = { password: 1, passwordSetBy: 1, passwordSetByOrgId: 1 } as const
  switch (turn.kind) {
    case 'mail':
      if (!turn.mailedTo) return false
      Object.assign(filter, turn.asRead ?? {}, { email: normalizeEmail(turn.mailedTo) }, turn.unproven ? { emailVerified: { $ne: true } } : {})
      Object.assign(set, { password: turn.passwordHash, passwordSetBy: 'self', passwordChangedAt: now, emailVerified: true, emailVerifiedAt: now, isActive: true })
      unset.passwordSetByOrgId = 1
      ends = { password: turn.passwordHash, tokens: true }
      break
    case 'provider':
      Object.assign(filter, { email: normalizeEmail(turn.address), emailVerified: { $ne: true }, isActive: turn.active })
      Object.assign(unset, noPassword)
      if (turn.active) Object.assign(set, { emailVerified: true, emailVerifiedAt: now })
      if (turn.link) pull = { $or: [{ provider: { $ne: turn.link.provider } }, { providerId: { $ne: turn.link.providerId } }] }
      ends = { password: null }
      break
    case 'registrant':
      if (!turn.passwordSetBy) return false
      Object.assign(filter, { isActive: false, emailVerified: { $ne: true }, passwordSetBy: turn.passwordSetBy })
      set.isActive = true
      Object.assign(unset, noPassword)
      ends = { password: null }
      break
    case 'change':
      filter.email = normalizeEmail(turn.address)
      set.emailVerified = false
      unset.emailVerifiedAt = 1
      ends = { password: 'keep', tokens: true, onprem: false, sessions: turn.sessions === 'end' }
      break
  }
  if (!pull) set.oauthProviders = []
  const update: Record<string, unknown> = { $set: set }
  if (Object.keys(unset).length) update.$unset = unset
  if (pull) update.$pull = { oauthProviders: pull }
  if (ends.sessions !== false) update.$inc = { tokenVersion: 1 }
  const r = await Identity.updateOne(filter, update, { session }).exec()
  if (!r.matchedCount) return false
  await endCredentialsOf(identityId, now, session, ends)
  return true
}

/**
 * B40 mend 6: a provider has just verified that the person holds their own address, and nothing had proven it before
 * (`emailVerified` false). Whoever made the account before that proof, an administrator's "Add user", a registration at
 * someone else's address, set its password, may hold its sessions, and may have linked a provider account of their own
 * (#1411 mend 4). So it ends, by {@link addressTurns} (`provider`), keeping only the provider account making the proof
 * (`info.provider` / `info.providerId`). An inactive person (whose activation link waits) keeps the address unproven:
 * their link proves it, and refuses a person already proven (`auth.service.ts#activatePerson`). Their password still
 * goes.
 *
 * A person whose address was proven before keeps everything: a user who registered and activated by mail, then adds
 * Google, keeps their password. Answers whether it ended anything.
 */
export async function provenByProvider(identityId: unknown, info: ProviderAddress): Promise<boolean> {
  if (!info.emailVerified || !info.email) return false
  const address = normalizeEmail(info.email)
  const person = await Identity.findOne({ _id: identityId, email: address, emailVerified: { $ne: true } }, { isActive: 1, password: 1 }).lean().exec()
  // An inactive person holds no session, and keeps their address unproven: with no password there is nothing to end.
  if (!person || (!person.isActive && !person.password)) return false
  const link = info.provider && info.providerId ? { provider: info.provider, providerId: info.providerId } : null
  const ended = await inTransaction(session => addressTurns(identityId, { kind: 'provider', address, link, active: !!person.isActive }, session))
  if (ended) {
    forgetIdentity(identityId)
    logger.info({ identityId }, 'A provider proved the address first: the credentials set before it ended')
  }
  return ended
}

/** What {@link endCredentialsOf} ends beside the person's own row. */
export interface EndCredentials {
  /** The memberships' legacy password copies: set to this hash, cleared (`null`), or left as they are (`keep`). */
  password: string | null | 'keep'
  /** Every open reset, activation and confirmation token, and the memberships' activation links. */
  tokens?: boolean
  /** Every on-prem credential (default: yes). An address change leaves them, as it leaves the password. */
  onprem?: boolean
  /** Every refresh family (default: yes). The feed's change leaves it to the version lgrai.app sends. */
  sessions?: boolean
}

/**
 * B40 mend 6: in the caller's transaction, what a proof of the mailbox (or a change of it, #1411 mend 4) ends beside the
 * person's own row: every refresh family, every on-prem credential the cloud keeps for them (`OnpremCredential`,
 * tombstoned so a server drops its copy), the legacy password copies on their memberships of orgs whose home is here
 * (`password: null` clears them; a hash sets it there) and those memberships' own provider links, always
 * (`oauth.service.ts#getOrCreateUser` signs in by one only while the person holds it), and with `tokens`, every open
 * reset, activation and confirmation token and the activation links of their memberships.
 */
export async function endCredentialsOf(identityId: unknown, now: Date, session: ClientSession, opts: EndCredentials): Promise<void> {
  if (opts.sessions !== false) {
    await RefreshToken.updateMany({ identityId, revokedAt: null }, { $set: { revokedAt: now, revokeReason: 'password' } }, { session }).exec()
  }
  if (opts.onprem !== false) {
    await OnpremCredential.updateMany(
      { identityId, removedAt: { $exists: false } },
      { $set: { removedAt: now }, $unset: { verifier: 1 } },
      { session },
    ).exec()
  }
  const scope = { identityId, ...(await homeScope()) }
  const members =
    opts.password === 'keep'
      ? { $set: { oauthProviders: [] } }
      : opts.password
        ? { $set: { password: opts.password, oauthProviders: [] } }
        : { $set: { oauthProviders: [] }, $unset: { password: 1 } }
  await User.updateMany(scope, members, { session }).exec()
  // #1411 (mend 5, N5): every short-lived sign-in hand-off still open for the person ends with the turn, whatever its
  // kind: an IdP code a master has yet to redeem (`idp.service.ts#redeem` reads the person's CURRENT `tokenVersion`,
  // so a code issued before the turn would sign in after it), and an OAuth hand-off, a browser's or a desktop's, by the
  // person or by one of their memberships. A pending OAuth registration names no person (it founds one, refused at an
  // address that has one), and an activation or reset link is ended by `tokens` below.
  await IdpCode.updateMany({ identityId, usedAt: { $exists: false } }, { $set: { usedAt: now } }, { session }).exec()
  const memberIds = (await User.find({ identityId }, { _id: 1 }).session(session).lean().exec()).map(m => m._id)
  await OAuthHandoff.updateMany(
    { usedAt: null, $or: [{ identityId }, ...(memberIds.length ? [{ userId: { $in: memberIds } }] : [])] },
    { $set: { usedAt: now } },
    { session },
  ).exec()
  // #1430 (mend 1, F3): a pending change of the person's own address ends with every turn, whatever its kind.
  await AuthToken.updateMany({ identityId, purpose: 'email_change', usedAt: null }, { $set: { usedAt: now } }, { session }).exec()
  if (!opts.tokens) return
  await AuthToken.updateMany({ identityId, usedAt: null }, { $set: { usedAt: now } }, { session }).exec()
  if (memberIds.length) await Code.deleteMany({ userId: { $in: memberIds }, type: 'user_activation' }, { session }).exec()
}

/**
 * Add a provider account to a person, or mark one they already have as confirmed. A provider
 * account that already belongs to someone else stays with them (the unique index refuses it).
 * B40 mend 6: when the provider verifies the person's own address and nothing proved it before, what was set on the
 * account before ends first ({@link provenByProvider}).
 */
export async function linkProviderToIdentity(identityId: unknown, link: { provider: string; providerId: string } & ProviderAddress): Promise<void> {
  await provenByProvider(identityId, link)
  const confirmed = await Identity.updateOne(
    { _id: identityId, oauthProviders: { $elemMatch: { provider: link.provider, providerId: link.providerId } } },
    { $set: { 'oauthProviders.$.verified': true } },
  ).exec()
  if (confirmed.matchedCount) return
  try {
    await Identity.updateOne(
      { _id: identityId },
      { $push: { oauthProviders: { provider: link.provider, providerId: link.providerId, verified: true, linkedAt: new Date() } } },
    ).exec()
  } catch (err: any) {
    if (err?.code !== 11000) throw err
    logger.warn({ identityId, provider: link.provider }, 'Provider account already belongs to another identity; not linked')
  }
}

export type OAuthJoin =
  | { kind: 'existing'; identity: IIdentity }
  | { kind: 'new' }
  | { kind: 'unlinked' }

/**
 * Who a CONSENTED OAuth join (an invite, accepted by signing in with a provider) is. Decided
 * before anything is consumed, so a refusal costs the invite nothing:
 *   - the provider account itself already belongs to a person: that person, if the link is a
 *     confirmed one. A link the migration copied is unconfirmed (before S-20 an unverified
 *     provider email was enough to create one), so it counts only when the provider vouches,
 *     right now, for the very address the person holds; it is then confirmed. Otherwise refused
 *     (`link_unconfirmed`): it is no proof of who is signing in, and it is someone's link;
 *   - otherwise only an email the PROVIDER verified identifies anyone. An unverified one is
 *     refused outright: it would found a person on an address nobody proved, who could then
 *     claim it through a password reset while the provider link stayed attached (pre-hijacking);
 *   - a person with that address: them;
 *   - unlinked users of the address (before the migration): no identity yet;
 *   - else a new person.
 */
export async function resolveOAuthJoin(info: { provider: string; providerId: string; email: string; emailVerified: boolean }): Promise<OAuthJoin> {
  const byLink = await Identity.findOne({
    oauthProviders: { $elemMatch: { provider: info.provider, providerId: info.providerId } },
  }).exec()
  if (byLink) {
    const link = byLink.oauthProviders.find(l => l.provider === info.provider && l.providerId === info.providerId)
    const vouched = info.emailVerified && normalizeEmail(info.email) === byLink.email
    if (link?.verified || vouched) return { kind: 'existing', identity: byLink }
    throw new IdentityError('link_unconfirmed')
  }
  if (!info.emailVerified) throw new IdentityError('unverified_email')

  const byEmail = await Identity.findOne({ email: normalizeEmail(info.email) }).exec()
  if (byEmail) return { kind: 'existing', identity: byEmail }
  if (await hasUnlinkedUsers(info.email)) return { kind: 'unlinked' }
  // B29: a linked master makes no person (`createIdentity`). Refused here, before the invite is used.
  if (isLinkedMaster()) throw new IdentityError('create_on_lgrai')
  return { kind: 'new' }
}

/**
 * The identity an operator script's new membership belongs to (`scripts/seed-user.ts`,
 * `scripts/import-regal-pz.ts`). The operator is trusted, so an existing person is linked as they
 * are: their password is untouched, and the one the script was given goes unused (the caller says
 * so). `created` tells the two apart; `identity.password` is selected, so the new membership's
 * legacy copy can match the person's. `null` while unlinked users of the address await the
 * migration, which groups them.
 */
export async function identityForOperatorJoin(
  fields: NewIdentity,
  /** The org the membership is for: recorded as where an operator-set password came from. */
  orgId?: unknown,
): Promise<{ identity: IIdentity; created: boolean } | null> {
  const existing = await Identity.findOne({ email: normalizeEmail(fields.email) }).select('+password').exec()
  if (existing) return { identity: existing, created: false }
  // B29: a linked master makes no person, and no membership without one (`operatorJoinRefusal`).
  if (isLinkedMaster()) throw new IdentityError('create_on_lgrai')
  if (await hasUnlinkedUsers(fields.email)) return null
  // An operator chose this password, not the person: they change it before joining another org.
  const operatorSet = {
    ...fields,
    passwordSetBy: fields.passwordSetBy ?? ('admin' as const),
    passwordSetByOrgId: fields.passwordSetByOrgId ?? (orgId as NewIdentity['passwordSetByOrgId']),
  }
  return { identity: await createIdentity(operatorSet, 'identity_exists'), created: true }
}

/**
 * B29: what `identityForOperatorJoin` would refuse for `email` here, asked by an operator script before
 * its first write so that a refusal leaves nothing behind. A linked master makes no person, and no
 * membership without one: only a person it already holds joins it by a script.
 */
export async function operatorJoinRefusal(email: string): Promise<IdentityError | null> {
  if (!isLinkedMaster() || (await Identity.exists({ email: normalizeEmail(email) }).exec())) return null
  return new IdentityError('create_on_lgrai')
}

/**
 * B29: a linked master founds no org (`found_on_lgrai`): one is founded on lgrai.app and moved to the server. Asked by
 * an operator script before it founds one, so that the refusal leaves nothing behind (`createOrgForPerson` refuses the
 * same way for the person who founds one).
 */
export function foundingRefusal(): IdentityError | null {
  return isLinkedMaster() ? new IdentityError('found_on_lgrai') : null
}

export interface AdminIdentityEdit {
  password?: string
  email?: string
  firstName?: string
  middleName?: string
  lastName?: string
}

/** What the caller writes onto the membership itself (the identity is already updated). */
export interface AppliedAdminEdit {
  /** The new hash, the same on the identity and every membership (the legacy copy). */
  passwordHash?: string
  email?: string
}

const changed = (next: string | undefined, current: string | undefined) =>
  next !== undefined && (next || undefined) !== (current || undefined)

/**
 * #1835: what a form sends back as the member was read is no change, and is not written: a name the person gave
 * themselves between the read and the write stays, on the membership as on the person.
 */
export function unchangedPersonFields(member: IUser, edit: AdminIdentityEdit): ('email' | 'firstName' | 'middleName' | 'lastName')[] {
  return [
    ...(edit.email === member.email ? ['email' as const] : []),
    ...(['firstName', 'middleName', 'lastName'] as const).filter(f => !changed(edit[f], member[f])),
  ]
}

/** Who makes an admin's edit: the person the session names (`iid`), when it names one. */
export interface AdminEditCaller {
  iid?: string
}

/**
 * The admin is editing THEMSELVES: the session's person is the member's. Told by the person, never
 * by the user id alone: a session from before its membership was linked carries no `tv`, so
 * nothing could revoke what it did to the person.
 */
const editsSelf = (member: IUser, caller?: AdminEditCaller) =>
  !!caller?.iid && !!member.identityId && String(caller.iid) === String(member.identityId)

/**
 * An org admin's edit of a member's password, email or name: refused for a person active in
 * another org, refused for an address that is someone else's, and otherwise applied to the
 * identity, which also bumps `tokenVersion` on a password change (ending the person's other
 * sessions) and mirrors onto every membership. An unlinked user (before the migration) is edited
 * as before: the caller writes the returned values onto the user alone.
 *
 * The one exception to `identity_shared`: an admin's own NAME, which is theirs to change wherever
 * they work (as on their account page). Their own email and password stay refused here, proven or not
 * (`change_on_account`, #1426, #1430 F1): a session alone must not change what recovers the account. The account
 * page changes them (`account.service.ts#changePassword`, `address-change.service.ts`). Without `caller`, nobody is
 * "themselves".
 */
export async function applyAdminIdentityEdit(
  member: IUser,
  orgId: string,
  edit: AdminIdentityEdit,
  caller?: AdminEditCaller,
): Promise<AppliedAdminEdit> {
  const plan = await planAdminIdentityEdit(member, orgId, edit, caller)
  if (plan.write) await inTransaction(plan.write, { attempts: 1 })
  plan.written()
  return plan.applied
}

/** #1832: an admin's edit that is allowed, and not written yet. */
export interface AdminIdentityPlan {
  applied: AppliedAdminEdit
  /** Everything it writes, in the caller's transaction, which a refusal ends. Null: it writes nothing itself. */
  write: ((session: ClientSession) => Promise<void>) | null
  /** After the commit. */
  written: () => void
}

/**
 * {@link applyAdminIdentityEdit} without its transaction, for a save that writes the membership too (`PUT /user`): a user
 * name another member holds refused it once the person's address, name and password were changed already.
 */
export async function planAdminIdentityEdit(
  member: IUser,
  orgId: string,
  edit: AdminIdentityEdit,
  caller?: AdminEditCaller,
): Promise<AdminIdentityPlan> {
  const emailChange = edit.email !== undefined && normalizeEmail(edit.email) !== normalizeEmail(member.email)
  const nameChange =
    changed(edit.firstName, member.firstName) || changed(edit.middleName, member.middleName) || changed(edit.lastName, member.lastName)
  if (!edit.password && !emailChange && !nameChange) return { applied: {}, write: null, written: () => {} }
  // FR-20.42: on a linked master the person is lgrai.app's. An admin here manages the membership
  // (role, permissions, operator code); a change to the person made here would only be undone by
  // the identity feed, or split the person in two.
  if (member.identityId && isLinkedMaster()) throw new IdentityError('edit_on_lgrai')

  if (emailChange && (await emailInUse(edit.email!, { userId: member._id, identityId: member.identityId }))) {
    throw new IdentityError('email_taken')
  }
  // What a shared person refuses: their password and email, and their name unless it is the admin's own. #1411 (mend 5,
  // finding G): a person whose address is proven refuses their password and email to every admin, their own org's too
  // (`adminCredentialsRefusal`); their name stays the admin's to correct.
  const credentials = !!edit.password || emailChange
  const self = editsSelf(member, caller)
  const sharedRefusal = async (session?: ClientSession): Promise<IdentityRefusal | null> => {
    if (!member.identityId || (!credentials && self)) return null
    const refusal = await adminCredentialsRefusal(member.identityId, orgId, session)
    if (refusal === 'credentials_are_theirs' && !credentials) return null
    // #1426, #1430 (mend 1, F1): the users form never changes the admin's OWN address or password, proven or not: a
    // session alone must not change what recovers the account (review 1's P6: a stolen session of an unproven admin set
    // its password here, then moved the address with it). The account page changes both and asks the current password,
    // the address by a code mailed to the new one (`address-change.service.ts`). Shared, refused as before.
    if (self && refusal !== 'identity_shared') return 'change_on_account'
    return refusal
  }
  const refusedFirst = await sharedRefusal()
  if (refusedFirst) throw new IdentityError(refusedFirst)

  const passwordHash = edit.password ? await Bun.password.hash(edit.password) : undefined
  if (!member.identityId) {
    // B40 (mend 4): the links mailed to the membership's old address end with it. #1411 (mend 4): and so do its own
    // provider links, as a person's do ({@link addressTurns}, `change`).
    const write = async (session: ClientSession) => {
      await endMemberActivations([member._id], session)
      await User.updateOne({ _id: member._id, orgId }, { $set: { oauthProviders: [] } }, { session }).exec()
    }
    return { applied: { passwordHash, email: emailChange ? edit.email : undefined }, write: emailChange ? write : null, written: () => {} }
  }

  const now = new Date()
  const set: Record<string, unknown> = {}
  const mirror: Record<string, unknown> = {}
  const update: Record<string, unknown> = { $set: set }
  if (passwordHash) {
    Object.assign(set, { password: passwordHash, passwordSetBy: 'admin', passwordSetByOrgId: orgId, passwordChangedAt: now })
    update.$inc = { tokenVersion: 1 }
    mirror.password = passwordHash
  }
  const email = emailChange ? normalizeEmail(edit.email!) : undefined
  if (email) {
    // An admin-typed address is a claim, not a proof: it is unverified until the person confirms it, and what the old
    // address held ends with it ({@link addressTurns}, `change`, below in the same transaction).
    set.email = email
    mirror.email = email
  }
  for (const field of ['firstName', 'middleName', 'lastName'] as const) {
    if (changed(edit[field], member[field])) {
      set[field] = edit[field]
      mirror[field] = edit[field]
    }
  }
  // FR-20.5: only into memberships of orgs whose home is here; a master takes its copies from the
  // identity feed. Unscoped, the write guard would refuse it.
  const others = { identityId: member.identityId, _id: { $ne: member._id }, ...(await homeScope()) }
  const write = async (session: ClientSession) => {
    // B40 (mend 5): asked again in the write's own transaction. A join recorded for the person meanwhile writes the
    // person in its transaction too (`member-join.service.ts#acceptNodeInvite`), so one of the two gives way: this
    // edit then reads the join and is refused, or the join reads the changed credential and is not recorded.
    const refused = await sharedRefusal(session)
    if (refused) throw new IdentityError(refused)
    try {
      await Identity.updateOne({ _id: member.identityId }, update, { session }).exec()
      // #1411 (mend 4): a change of the address ends every provider link and every session, and leaves it unproven. B40
      // (mend 4): every link or code still open for the person was mailed to the old address, and ends with it.
      if (email) await addressTurns(member.identityId, { kind: 'change', address: email, sessions: 'end' }, session, now)
      // The person's other memberships (deactivated ones, or none): the copies stay in step.
      await User.updateMany(others, { $set: mirror }, { session }).exec()
    } catch (err: any) {
      if (err?.code === 11000) throw new IdentityError('email_taken')
      throw err
    }
  }
  // A new password or address ended the person's other sessions: this process stops honouring them now.
  const written = () => { if (passwordHash || email) forgetIdentity(member.identityId) }
  return { applied: { passwordHash, email }, write, written }
}

/**
 * #1411 (pre-account takeover by a mailed link): a link mailed to the person's address came back, with the password its
 * reader chose. Whoever made the account before it (a registration at someone else's address, an administrator's "Add
 * user") set its password and may hold its sessions; the mailbox's reader is the address's owner. So, in the caller's
 * transaction, as `provenByProvider` does for a provider's first proof: the password becomes the one chosen here
 * (`passwordSetBy: self`, the legacy copies too), the address is proven and the person live, `tokenVersion` moves (every
 * session ends), every refresh family is revoked, every on-prem credential is tombstoned, EVERY provider link goes,
 * verified or not (and every membership's own links: #1411 mend 4), and every open reset, activation and confirmation
 * token ends ({@link addressTurns}, `mail`). The account is left with exactly one credential, chosen by whoever reads
 * the mailbox.
 *
 * Only while the person's address is still the one the link went to (`mailedTo`, the token's `email`, B40 mend 4): a
 * link that names no address, or another, proves nothing and writes nothing. `unproven` also requires the address not
 * proven before (a person's activation link refuses a proven person; a reset ends everything only at the first proof).
 * Answers whether it wrote. The caller forgets the person's cached sessions after its commit (`forgetIdentity`).
 */
export async function provenByMail(
  identityId: unknown,
  mailedTo: string | null | undefined,
  passwordHash: string,
  session: ClientSession,
  opts: { now: Date; unproven?: boolean },
): Promise<boolean> {
  return addressTurns(identityId, { kind: 'mail', mailedTo, passwordHash, unproven: opts.unproven }, session, opts.now)
}
