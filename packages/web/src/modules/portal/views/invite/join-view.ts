/**
 * What the cloud's pages show for an invitation that an organisation's own server proposed (FR-20 B29): plain
 * functions from the API's answers to what a page renders. No Vue, no store, no HTTP, so
 * `unit/invite-join-view.test.ts` holds every decision.
 *
 * Accepting such an invitation records a JOIN and makes no membership: the organisation's server takes the join on
 * its next connection and adds the person, and only then is the person a member. So the landing page never enters an
 * organisation for it; it says where the person stands.
 */

/**
 * Why a server could not add the person. A MIRROR of `JOIN_REFUSALS` in
 * `services/biz/identity/member-join.service.ts`: the web package never imports a server file, and the unit test
 * compares the two lists.
 */
export const JOIN_REFUSALS = ['address_held', 'member_id_taken', 'already_member', 'withdrawn', 'member_changed', 'member_shared', 'address_unproven', 'member_accounts_differ'] as const
/** Why nobody took an acceptance. A MIRROR of `JOIN_ENDINGS` in the same file. */
export const JOIN_ENDINGS = ['home_changed', 'not_taken'] as const

export type JoinState = 'accepted' | 'joined' | 'refused' | 'ended'

/** `GET /api/invite/:code`. The last four fields come only with `joinsOn: 'server'`; an older answer has none. */
export interface InviteAnswer {
  code: string
  orgName: string
  orgSlug: string
  inviterName: string
  isValid: boolean
  /** `active`, `expired`, `revoked` or `exhausted` (an accepted invitation is `exhausted`). */
  status: string
  targetEmail?: string | null
  /** A display string, `''` when there is none. */
  role?: string
  joinsOn?: 'server' | 'here'
  roleLabel?: string | null
  /** Once a server's invitation was accepted: where its join stands. */
  joinState?: JoinState
  /** With `refused` or `ended` only: one of the lists above, or a newer code. */
  joinReason?: string
}

/** The one card the landing page shows. */
export type LandingCard =
  | { kind: 'unavailable'; status: string }
  | { kind: 'offer'; onServer: boolean; roleLabel: string }
  | { kind: 'accepted' }
  | { kind: 'joined' }
  | { kind: 'refused'; reasonKey: string }
  | { kind: 'ended'; reasonKey: string }

/** The text of a refused or ended join, by its code. An unknown or missing code has a general sentence, never the code. */
export function joinReasonKey(state: 'refused' | 'ended', reason?: string | null): string {
  const known: readonly string[] = state === 'refused' ? JOIN_REFUSALS : JOIN_ENDINGS
  return `invite.join.${state}Reasons.${reason && known.includes(reason) ? reason : 'other'}`
}

/**
 * What the landing page offers beside a refusal of the acceptance (its text is `identity.errors.<code>`). Only what can
 * work: the account page or a password reset for a password that is not the person's own, a sign-out for an account
 * that is not the invited one, the organisation for a member of a cloud organisation (a membership that its server
 * keeps cannot be entered here: the switch answers `kept_on_server`, so the account page instead, where its local
 * password or PIN is set), and a fresh read of the invitation for one that no longer waits. Anything else: the text.
 */
export type RefusalAction = 'account' | 'forgotPassword' | 'openOrg' | 'signOut' | 'reload' | null

export function refusalAction(code: string, ctx: { onServer: boolean; hasOrgSession: boolean }): RefusalAction {
  switch (code) {
    case 'own_password_required': return ctx.hasOrgSession ? 'account' : 'forgotPassword'
    case 'already_member': return ctx.onServer ? 'account' : 'openOrg'
    case 'invite_for_other_email':
    case 'not_a_person': return 'signOut'
    case 'invite_invalid': return 'reload'
    default: return null
  }
}

/**
 * Which card the landing page shows. `acceptedNow`: this tab's acceptance was just answered as pending, so the join is
 * recorded whatever the answer read before it said. A cloud invitation (`joinsOn` is `here`, or absent from an older
 * answer) renders as it always did: offered while valid, "no longer valid" with its status after.
 */
export function landingCard(info: InviteAnswer, acceptedNow = false): LandingCard {
  if (acceptedNow) return { kind: 'accepted' }
  const onServer = info.joinsOn === 'server'
  if (onServer) {
    switch (info.joinState) {
      case 'accepted': return { kind: 'accepted' }
      case 'joined': return { kind: 'joined' }
      case 'refused': return { kind: 'refused', reasonKey: joinReasonKey('refused', info.joinReason) }
      case 'ended': return { kind: 'ended', reasonKey: joinReasonKey('ended', info.joinReason) }
    }
  }
  if (!info.isValid) return { kind: 'unavailable', status: info.status }
  return { kind: 'offer', onServer, roleLabel: onServer ? (info.roleLabel ?? '') : '' }
}

/**
 * Where an activation email lands: `/auth/activate#identityId=<24 hex>&code=<43 characters>` names the PERSON (a
 * registration through a server's invitation, FR-20 B29); the older `#userId=…&code=…` names a membership and is read
 * exactly as before. Read from the URL fragment only, which no server and no log sees.
 */
export type ActivationLink =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'person'; identityId: string; code: string }
  | { kind: 'member'; userId: string; code: string }

/**
 * #1411 (mend 3): the code of every activation link is 256 bits, 43 characters of base64url (`code.dao.ts`). A link
 * mailed before #1411 carried 7, and no server takes it: the page says so at once and offers a new link, before it asks
 * for a password the server would refuse with the link.
 */
const ACTIVATION_CODE = /^[A-Za-z0-9_-]{43}$/
const OBJECT_ID = /^[0-9a-fA-F]{24}$/

export function readActivationLink(hash: string): ActivationLink {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const identityId = params.get('identityId') || ''
  const userId = params.get('userId') || ''
  const code = params.get('code') || ''
  if (!identityId && !userId && !code) return { kind: 'none' }
  if (!ACTIVATION_CODE.test(code)) return { kind: 'invalid' }
  if (identityId) return OBJECT_ID.test(identityId) ? { kind: 'person', identityId, code } : { kind: 'invalid' }
  if (userId) return OBJECT_ID.test(userId) ? { kind: 'member', userId, code } : { kind: 'invalid' }
  return { kind: 'invalid' }
}

/** What `POST /api/auth/activate` takes for a link: the code is sent as `token`. */
export function activationBody(link: ActivationLink): { identityId: string; token: string } | { userId: string; token: string } | null {
  if (link.kind === 'person') return { identityId: link.identityId, token: link.code }
  if (link.kind === 'member') return { userId: link.userId, token: link.code }
  return null
}

/**
 * After a registration with an invitation, does this tab keep the pending invitation? For a server's invitation yes:
 * the registration joins nothing, so the sign-in after the activation brings the person back to the invitation to
 * accept it. A cloud invitation was joined by the registration itself, and nothing waits after it.
 */
export function keepsInviteAfterRegistration(info: { joinsOn?: string } | null | undefined): boolean {
  return info?.joinsOn === 'server'
}

/** The registration page's fields. The organisation's two are shown only to someone founding one. */
export interface RegistrationForm {
  orgName: string
  orgSlug: string
  email: string
  username: string
  password: string
  firstName: string
  lastName: string
  baseCurrency: string
  locale: string
}

/** What `POST /api/auth/register` is sent: an organisation to found, or the invitation to join one. */
export type RegistrationBody = Omit<RegistrationForm, 'orgName' | 'orgSlug'> & {
  orgName?: string
  orgSlug?: string
  inviteCode?: string
}

/**
 * What the registration page posts. An invited person joins an organisation that exists, so the page shows no
 * field for a new one and sends none: the route takes a name and a slug only from someone founding an organisation.
 */
export function registrationBody(form: RegistrationForm, inviteCode: string): RegistrationBody {
  if (!inviteCode) return { ...form }
  const body: RegistrationBody = { ...form, inviteCode }
  delete body.orgName
  delete body.orgSlug
  return body
}

/**
 * A membership that its organisation's server keeps (`keptOnServer: true` on `GET /auth/orgs`): the cloud holds a copy
 * of it without a role, and a switch into it answers 409 `kept_on_server`. It is shown, never offered to enter: the
 * person signs in at that server, and sets a local password or a PIN for it on the account page.
 */
export function keptOnServer(org: { keptOnServer?: boolean }): boolean {
  return org.keptOnServer === true
}

/**
 * What the page after sign-in shows: the list whenever the person has a membership, entered or kept on its server
 * alike, so a person whose only membership is kept on its server lands on the list and not on "no organization".
 */
export function pickerShows(orgs: readonly { orgId: string }[]): 'list' | 'none' {
  return orgs.length ? 'list' : 'none'
}

/**
 * What the account page shows. A session in no organisation (a person whose memberships their servers keep, or who
 * has not chosen one yet) reaches the person's routes only: `/auth/me`, which the profile, the password, the sign-in
 * methods and the till PIN are read from, answers it 401, and a 401 signs the tab out. So that session gets the local
 * passwords and PINs for its organisations' servers (`/auth/onprem` takes it) and one sentence that says why the rest
 * is not there.
 */
export interface AccountParts {
  personCards: boolean
  onprem: boolean
  personOnlyNote: boolean
}

export function accountParts(hasOrgSession: boolean): AccountParts {
  return hasOrgSession
    ? { personCards: true, onprem: true, personOnlyNote: false }
    : { personCards: false, onprem: true, personOnlyNote: true }
}

/**
 * The local password and PIN card (`OnpremCredentialsCard.vue`), in both branches of the account page alike. It asks
 * for the person's current password only when they have one: `GET /auth/onprem` says `hasPassword`, the cloud checks
 * the password only then, and a person who signs in only with a provider has none to give. An answer without the field
 * asks, as the card always did.
 */
export function asksCurrentPassword(answer: { hasPassword?: unknown } | null | undefined): boolean {
  return answer?.hasPassword !== false
}

/** What the card says beside the cloud's refusal of a local password or PIN, by its code. */
export interface CredentialRefusal {
  textKey: string
  /** A link to the password reset page under the text. */
  resetLink: boolean
}

/**
 * `own_password_required` (a password an administrator set or a migration carried is changed first: the cloud's rule,
 * unchanged) links the reset page in a session in an organisation and in none alike. Its text points at the change form
 * above only where the page shows one, in an organisation. Any other code is its text alone; an unknown one, a general
 * sentence.
 */
export function credentialRefusal(code: string | null | undefined, hasOrgSession: boolean): CredentialRefusal {
  const text = (textKey: string): CredentialRefusal => ({ textKey, resetLink: false })
  switch (code) {
    case 'own_password_required':
      return { textKey: hasOrgSession ? 'account.onprem.ownPasswordRequired' : 'account.onprem.ownPasswordReset', resetLink: true }
    case 'wrong_password': return text('account.pin.wrongPassword')
    case 'same_as_global': return text('account.onprem.sameAsGlobal')
    case 'no_operator_code': return text('account.onprem.noOperatorCode')
    case 'pin_rule': return text('account.pin.rule')
    case 'password_rule': return text('account.onprem.passwordRule')
    case 'too_many_attempts': return text('account.onprem.tooMany')
    // #1444: a person with no password proves it with a code mailed to their proven address.
    case 'code_required': return text('account.onprem.codeRequired')
    case 'wrong_code': return text('account.onprem.wrongCode')
    case 'code_spent': return text('account.onprem.codeSpent')
    case 'code_attempts': return text('account.onprem.codeAttempts')
    case 'code_limit': return text('account.onprem.codeLimit')
    case 'confirm_current_address': return { textKey: 'account.onprem.confirmAddress', resetLink: true }
    default: return text('account.onprem.failed')
  }
}
