/**
 * What the administrator's pages of a LINKED server (Users, Invitations) show for its invitations (FR-20 B29): plain
 * functions from the routes' answers to what a page renders. No Vue, no store, no HTTP, so
 * `unit/invite-admin-view.test.ts` holds every decision.
 *
 * On a linked server the people of an organisation are lgrai.app's: a newcomer is invited, accepts on lgrai.app, and
 * the server adds them when the join arrives. Its lists say so (`viaCloud: true` on `GET /org/:orgId/invite` and on
 * `GET /org/:orgId/user`). Without it, on the cloud and on a server that is not linked, both pages are what they were.
 */
import { inviteErrorKey } from './invite-errors'

/** Whether a list's answer says that people come through the cloud. Only `true` does: an empty list says nothing. */
export function viaCloudOf(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && (answer as { viaCloud?: unknown }).viaCloud === true
}

/** The code of a refused request (an HTTP error), when its answer carries one. */
export function codeOf(e: unknown): string | undefined {
  const code = (e as { response?: { data?: { code?: unknown } } } | null | undefined)?.response?.data?.code
  return typeof code === 'string' && code ? code : undefined
}

/** What the Users page's two buttons open. */
export interface UsersPageButtons {
  /** The add button: the user form, or on a linked server the invitation dialog (nobody is added there). */
  add: 'userForm' | 'linkedInvite'
  /** The invite button: the page's own dialog, or on a linked server the same invitation dialog. */
  invite: 'inviteDialog' | 'linkedInvite'
}

export function usersPageButtons(viaCloud: boolean): UsersPageButtons {
  return viaCloud ? { add: 'linkedInvite', invite: 'linkedInvite' } : { add: 'userForm', invite: 'inviteDialog' }
}

/**
 * A page loaded before its server was linked still posts the user form, and a linked server refuses it with 409
 * `invite_only`: its words, never the server's message; so do `credentials_are_theirs` (#1411 mend 5) and `change_on_account`
 * (#1426). Null for every
 * other refusal, which the page shows as before.
 */
export function userFormRefusalKey(e: unknown): string | null {
  const code = codeOf(e)
  if (code === 'invite_only') return 'settings.inviteErrors.invite_only'
  // #1411 (mend 5): a page loaded before the person confirmed their email still offers their address.
  if (code === 'credentials_are_theirs') return 'settings.addressProvenHint'
  // #1426: the admin's own address (and a proven admin's own password) is changed on their account page.
  if (code === 'change_on_account') return 'settings.ownAddressHint'
  // #1835: also who loses to another administrator's change of the same moment.
  if (code === 'last_administrator') return 'settings.lastAdministrator'
  return null
}

/** What the Invitations page's create button opens: the linked dialog on a linked server, else the page's own. */
export function inviteDialogOf(viaCloud: boolean): 'linkedInvite' | 'inviteDialog' {
  return viaCloud ? 'linkedInvite' : 'inviteDialog'
}

/** How long an invitation of a linked server may last, in whole hours: lgrai.app's bounds (its default is 168). */
export const EXPIRY_HOURS = { min: 1, max: 720 } as const

const noHours = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && !v.trim())

/** The hours field: empty (lgrai.app's default), or whole hours from 1 to 720. */
export function hoursAllowed(v: unknown): boolean {
  if (noHours(v)) return true
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN
  return Number.isInteger(n) && n >= EXPIRY_HOURS.min && n <= EXPIRY_HOURS.max
}

export interface LinkedInviteForm {
  targetEmail: string
  assignRoleId?: string | null
  /** As the number field gives it: a number, or `''` once emptied. */
  expiresInHours?: unknown
}

export interface LinkedInviteBody {
  targetEmail: string
  assignRoleId?: string
  expiresInHours?: number
}

/**
 * `POST /org/:orgId/invite`'s body from the dialog, or null while it cannot be sent: one address (required), the role
 * when one is chosen (none: the organisation's default), and the hours when given. Never an open link or a number of
 * uses: on a linked server an invitation names one address and is used once.
 */
export function linkedInviteBody(form: LinkedInviteForm): LinkedInviteBody | null {
  const targetEmail = (form.targetEmail ?? '').trim()
  if (!targetEmail || !hoursAllowed(form.expiresInHours)) return null
  return {
    targetEmail,
    ...(form.assignRoleId ? { assignRoleId: form.assignRoleId } : {}),
    ...(noHours(form.expiresInHours) ? {} : { expiresInHours: Number(form.expiresInHours) }),
  }
}

/**
 * Why an invitation waits, as the routes name it (`WAIT_REASONS` in `services/biz/relay/invite-items.service.ts`; #1412:
 * `revoke_first`, a member's renewal waiting for lgrai.app to confirm the withdrawal before it, `REVOKE_FIRST` in
 * `invite-proposal.service.ts`; mend 1: `accepted_first`, one waiting for the old invitation's acceptance to be refused
 * here and that refusal taken, `ACCEPTED_FIRST`).
 */
export const WAIT_REASONS = ['cloud_unreachable', 'cloud_too_old', 'rate_limited', 'not_home', 'clone_alarm', 'revoke_first', 'accepted_first'] as const

/** A reason's words, or null for none or for one this page does not know. */
export function waitReasonKey(reason: unknown): string | null {
  return typeof reason === 'string' && (WAIT_REASONS as readonly string[]).includes(reason) ? `settings.inviteResult.waitReasons.${reason}` : null
}

/** The general sentence of a refusal whose code has no words, or that carries none. */
export const REFUSED_KEY = 'settings.inviteResult.refused'

/**
 * FR-20.132 (#1674): lgrai.app did not mail it because the organisation's mail through lgrai.app is off for this server
 * (`mailReason`): the page says so, and who turns it on. Any other reason, or none: that the email did not go.
 */
const mailIsOff = (reason: unknown) => reason === 'relay_disabled'

/** What became of an invitation the dialog sent. */
export type InviteOutcome =
  | { kind: 'recorded'; targetEmail: string; mailSent: boolean; mailOff?: true; link: string }
  | { kind: 'waiting'; targetEmail: string; reasonKey: string | null }
  | { kind: 'refused'; textKey: string }

const text = (v: unknown) => (typeof v === 'string' ? v : '')

/**
 * A 2xx answer: 200 `recorded` (lgrai.app holds it; `mail` says whether its email went) or 202 `waiting` (kept on this
 * server and sent when it reaches lgrai.app). An answer of neither shape is shown as waiting: the list says what it is.
 */
export function outcomeOfAnswer(data: unknown): InviteOutcome {
  const a = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>
  if (a.state === 'recorded') return { kind: 'recorded', targetEmail: text(a.targetEmail), mailSent: a.mail === 'sent', ...(mailIsOff(a.mailReason) ? { mailOff: true as const } : {}), link: text(a.link) }
  return { kind: 'waiting', targetEmail: text(a.targetEmail), reasonKey: waitReasonKey(a.reason) }
}

/** A refusal: its code's words, or the general sentence, never the code alone. */
export function outcomeOfRefusal(e: unknown): Extract<InviteOutcome, { kind: 'refused' }> {
  return { kind: 'refused', textKey: inviteErrorKey(codeOf(e)) ?? REFUSED_KEY }
}

/** What a result shows: the alert's kind and words (with the address), a reason's words, and a link to hand over. */
export interface ResultView {
  alert: 'success' | 'warning' | 'info' | 'error'
  textKey: string
  email: string
  reasonKey: string | null
  link: string | null
}

export function resultView(o: InviteOutcome): ResultView {
  if (o.kind === 'recorded') {
    return o.mailSent
      ? { alert: 'success', textKey: 'settings.inviteResult.emailSent', email: o.targetEmail, reasonKey: null, link: null }
      : { alert: 'warning', textKey: o.mailOff ? 'settings.inviteResult.emailRelayOff' : 'settings.inviteResult.emailFailed', email: o.targetEmail, reasonKey: null, link: o.link || null }
  }
  if (o.kind === 'waiting') return { alert: 'info', textKey: 'settings.inviteResult.waiting', email: o.targetEmail, reasonKey: o.reasonKey, link: null }
  return { alert: 'error', textKey: o.textKey, email: '', reasonKey: null, link: null }
}

/** The states a linked server's list names (`ListedState` in `services/biz/relay/invite-items.service.ts`). */
export const LISTED_STATES = ['waiting', 'active', 'expired', 'refused', 'not_sent', 'withdrawn', 'joined', 'join_refused', 'join_waiting'] as const

/** Why the server refused a join (`JOIN_REFUSALS` in `services/biz/identity/member-join.service.ts`). */
export const JOIN_REFUSALS = ['address_held', 'member_id_taken', 'already_member', 'withdrawn', 'member_changed', 'member_shared', 'address_unproven', 'member_accounts_differ'] as const

/** Why a join waits for a person to end it (`RECORDED_WAITS` in `services/biz/identity/member-join-verdict.ts`). */
export const JOIN_WAITS = ['address_untold', 'address_member', 'member_others'] as const

const known = (list: readonly string[], v: unknown): v is string => typeof v === 'string' && list.includes(v)

/** One row of `GET /org/:orgId/invite` on a linked server. */
export interface ListedInvite {
  id: string
  targetEmail?: string
  assignRoleId?: string
  roleLabel?: string
  invitedBy?: { iid?: string; name?: string }
  createdAt?: string
  state?: string
  reason?: string
  expiresAt?: string
  mail?: string
  /** #1674: why the mail did not go, when lgrai.app says so ({@link mailIsOff}). */
  mailReason?: string
  link?: string
  code?: string
  withdrawnAt?: string
  revoke?: string
  joinedAt?: string
  withoutRole?: boolean
  waitingSince?: string
  /** #1412: a withdrawn member's invitation whose renewal waits for lgrai.app to confirm the withdrawal. */
  renewal?: boolean
  /** #1412 mend 1: what that renewal waits for: `revoke_first`, or `accepted_first` (the old acceptance refused and that taken). */
  renewalReason?: string
  /** #1412 mend 1: a join's wait that lgrai.app has ended since: nobody waits, and the member can be invited again. */
  ended?: boolean
  /**
   * #1412: the member's other organisations (`member_others`): by name the viewer's own still to accept, and how many the
   * viewer is no member of (mend 1: a constant of the member's active memberships, accepted or not).
   */
  waitsFor?: { orgs?: string[]; others?: number; inactive?: boolean }
}

/**
 * The columns of a linked server's list. Not the uses nor an open link's code: there an invitation names one address
 * and is used once. Not sortable: the route lists newest first.
 */
export const LINKED_COLUMNS = [
  { key: 'targetEmail', titleKey: 'common.email' },
  { key: 'role', titleKey: 'access.ui.role' },
  { key: 'invitedBy', titleKey: 'settings.inviteResult.invitedBy' },
  { key: 'createdAt', titleKey: 'settings.inviteResult.created' },
  { key: 'state', titleKey: 'common.status' },
  { key: 'actions', titleKey: '' },
] as const

/** A line under a row's state: its words, and what they take. */
export interface RowDetail {
  key: string
  params?: Record<string, string>
}

/** What the list shows of one row. */
export interface RowView {
  role: string
  by: string
  stateKey: string
  color: string
  details: RowDetail[]
  link: string | null
}

const STATE_COLORS: Record<string, string> = {
  waiting: 'info', active: 'success', expired: 'grey', refused: 'error', not_sent: 'warning', withdrawn: 'grey',
  joined: 'success', join_refused: 'error', join_waiting: 'warning',
}

/**
 * #1412: the organisations a member's join waits for: by name those the viewer belongs to, and how many others (the
 * server names no organisation the viewer is not a member of).
 */
function waitsForDetails(w: ListedInvite['waitsFor']): RowDetail[] {
  const orgs = Array.isArray(w?.orgs) ? w.orgs.filter(o => typeof o === 'string' && o) : []
  const others = typeof w?.others === 'number' && Number.isInteger(w.others) && w.others > 0 ? w.others : 0
  // Mend 1: nothing named or counted is said, never left blank: the person's other memberships that are not active
  // still hold the wait (`inactive`, said without a number), and only without them is nobody left.
  if (Array.isArray(w?.orgs) && !orgs.length && w?.others === 0) {
    return [{ key: w?.inactive === true ? 'settings.inviteResult.waitsForOtherMemberships' : 'settings.inviteResult.waitsForNone' }]
  }
  return [
    ...(orgs.length ? [{ key: 'settings.inviteResult.waitsForOrgs', params: { orgs: orgs.join(', ') } }] : []),
    ...(others ? [{ key: 'settings.inviteResult.waitsForOthers', params: { count: String(others) } }] : []),
  ]
}

/** The lines that belong to a state. `when` formats a moment the page's way. */
function detailsOf(row: ListedInvite, state: string, when: (iso: string) => string): RowDetail[] {
  switch (state) {
    case 'waiting':
    case 'not_sent': {
      const key = waitReasonKey(row.reason)
      return key ? [{ key }] : []
    }
    case 'active':
      return [
        ...(row.expiresAt ? [{ key: 'settings.inviteResult.expiresOn', params: { date: when(row.expiresAt) } }] : []),
        ...(row.mail === 'sent' ? [{ key: 'settings.inviteResult.mailWent' }] : row.mail === 'not_sent' ? [{ key: mailIsOff(row.mailReason) ? 'settings.inviteResult.mailRelayOff' : 'settings.inviteResult.mailNotWent' }] : []),
      ]
    case 'expired':
      return row.expiresAt ? [{ key: 'settings.inviteResult.expiredOn', params: { date: when(row.expiresAt) } }] : []
    case 'refused':
      return [{ key: inviteErrorKey(row.code) ?? REFUSED_KEY }]
    case 'withdrawn':
      return [
        ...(row.withdrawnAt ? [{ key: 'settings.inviteResult.withdrawnOn', params: { date: when(row.withdrawnAt) } }] : []),
        // The cloud may hold it, and this server still has to tell it so (the revoke is owed).
        ...(row.revoke === 'owed' ? [{ key: 'settings.inviteResult.revokeOwed' }] : []),
        // #1412: a new invitation goes once lgrai.app confirms this one is withdrawn.
        ...(row.renewal === true ? [{ key: row.renewalReason === 'accepted_first' ? 'settings.inviteResult.renewalWaitsAccepted' : 'settings.inviteResult.renewalWaits' }] : []),
      ]
    case 'joined':
      return [
        ...(row.joinedAt ? [{ key: 'settings.inviteResult.joinedOn', params: { date: when(row.joinedAt) } }] : []),
        // Without a role the person cannot sign in to the org until an administrator gives one on the Users page.
        ...(row.withoutRole === true ? [{ key: 'settings.inviteResult.joinedWithoutRole' }] : []),
      ]
    case 'join_refused':
      return known(JOIN_REFUSALS, row.reason) ? [{ key: `settings.inviteResult.joinRefusals.${row.reason}` }] : []
    case 'join_waiting':
      return [
        ...(known(JOIN_WAITS, row.reason) ? [{ key: `settings.inviteResult.joinWaits.${row.reason}` }] : []),
        // Mend 1 (F2): lgrai.app ended the acceptance: nothing waits any more.
        ...(row.ended === true ? [{ key: 'settings.inviteResult.joinWaitEnded' }] : row.reason === 'member_others' ? waitsForDetails(row.waitsFor) : []),
        ...(row.waitingSince ? [{ key: 'settings.inviteResult.waitingSince', params: { date: when(row.waitingSince) } }] : []),
      ]
    default:
      return []
  }
}

/**
 * One row as the list shows it: the role's label (its id when none came), who asked (their id when no name came), the
 * state as a labelled chip with its lines, and the link of an active invitation to copy. A state this page does not
 * know (a later block adds one) gets the general label, never a blank and never an error.
 */
export function rowView(row: ListedInvite, date: (iso: string) => string): RowView {
  const state = typeof row.state === 'string' && (LISTED_STATES as readonly string[]).includes(row.state) ? row.state : 'other'
  return {
    role: row.roleLabel || row.assignRoleId || '',
    by: row.invitedBy?.name || row.invitedBy?.iid || '',
    stateKey: `settings.inviteResult.states.${state}`,
    color: STATE_COLORS[state] ?? 'grey',
    details: detailsOf(row, state, date),
    link: state === 'active' && row.link ? row.link : null,
  }
}

/**
 * The states an invitation can be withdrawn from. Not a refused one (it reached nobody), nor a withdrawn one; nor one
 * whose person joined, or whose join was refused. One whose join waits can: the server then refuses the join.
 */
export const WITHDRAWABLE = ['waiting', 'not_sent', 'active', 'expired', 'join_waiting'] as const

export function canWithdraw(row: Pick<ListedInvite, 'state'>): boolean {
  return typeof row.state === 'string' && (WITHDRAWABLE as readonly string[]).includes(row.state)
}

/** What the page asks before withdrawing one: the question, naming the address, and its button. */
export function withdrawQuestion(row: Pick<ListedInvite, 'targetEmail'>): { textKey: string; params: { email: string }; confirmKey: string } {
  return { textKey: 'settings.inviteResult.withdrawConfirm', params: { email: row.targetEmail ?? '' }, confirmKey: 'settings.inviteResult.withdraw' }
}

/**
 * The list after `DELETE /org/:orgId/invite/:id` answered 200 `{ invite }`: the answer's row (as the list shows it)
 * in place of the row of its id, every other row as it was. An answer without such a row leaves the list as it is.
 */
export function withRow<T extends { id?: unknown }>(rows: T[], answer: unknown): T[] {
  const row = (answer as { invite?: unknown } | null | undefined)?.invite
  const id = typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined
  if (typeof id !== 'string' || !id) return rows
  return rows.map(r => (r.id === id ? (row as T) : r))
}

/** The general sentence of a withdrawal refused without a code this page has words for: nothing was changed. */
export const WITHDRAW_FAILED_KEY = 'settings.inviteResult.withdrawFailed'

/** A refused withdrawal: its code's words (`already_accepted`, `invite_refused`, ...), or the general sentence. */
export function withdrawRefusalKey(e: unknown): string {
  return inviteErrorKey(codeOf(e)) ?? WITHDRAW_FAILED_KEY
}
