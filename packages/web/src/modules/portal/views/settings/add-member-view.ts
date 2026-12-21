/**
 * Owner, 2026-12-13: the Users page's invitation dialog also adds, at once and without an invitation, someone who
 * already works with the administrator in another organization (`POST /org/:orgId/user/add-existing`,
 * `account.service#addExistingMember`). What the dialog says for the route's answers: plain functions, held by
 * `unit/add-member-view.test.ts`.
 */
import { codeOf } from './invite-admin-view'

/** Every refusal the add answers with a code, and the words the dialog says for it (four languages). */
export const ADD_REFUSAL_KEYS: Readonly<Record<string, string>> = {
  // No one the administrator works with has this address (no account, or a stranger's): one answer for both.
  invite_instead: 'settings.addPerson.errors.invite_instead',
  already_member: 'settings.inviteErrors.already_member',
  invalid_email: 'settings.addPerson.errors.invalid_email',
  // FR-27.8: the role chosen is beyond the administrator's own (`role.service#assertAssignable`).
  administrator_only: 'settings.addPerson.errors.administrator_only',
  beyond_your_role: 'settings.addPerson.errors.beyond_your_role',
  role_not_found: 'settings.addPerson.errors.role_not_found',
  no_role: 'settings.addPerson.errors.no_role',
  org_home_elsewhere: 'settings.addPerson.errors.org_home_elsewhere',
  // A page loaded before its server was linked to lgrai.app: people reach it by invitation.
  invite_only: 'settings.inviteErrors.invite_only',
  // #1426: "Add now" mailed this person's invitation as often as it may in the window.
  invite_mail_limit: 'settings.addPerson.errors.invite_mail_limit',
}

export interface AddRefusal {
  /** What to say: the code's words, else the server's sentence, else a general one. */
  text: string
  /** No one to add by this address: the dialog offers the invitation, with the same address and role. */
  offerInvite: boolean
}

/** What the dialog says when the add added no one. */
export function addRefusalOf(e: unknown, t: (key: string) => string): AddRefusal {
  const code = codeOf(e)
  const key = code ? ADD_REFUSAL_KEYS[code] : undefined
  const message = (e as { response?: { data?: { message?: unknown } } } | null | undefined)?.response?.data?.message
  return {
    text: key ? t(key) : typeof message === 'string' && message ? message : t('common.operationFailed'),
    offerInvite: code === 'invite_instead',
  }
}

/** The add's body: the address, and the role when one is chosen (none: the organization's default, as an invitation). */
export function addBody(email: string, roleId?: string | null): { email: string; roleId?: string } {
  return { email: email.trim(), ...(roleId ? { roleId } : {}) }
}

/**
 * The snackbar's words after an add: added, switched on again (the membership was switched off), or, #1411 (mend 5, N2),
 * mailed an invitation that confirms their email (their address is not proven, so they join by accepting it).
 */
export function addedKey(answer: { reactivated?: unknown; invited?: unknown } | null | undefined): string {
  if (answer?.invited === true) return 'settings.addPerson.invitedToConfirm'
  return answer?.reactivated === true ? 'settings.addPerson.reactivated' : 'settings.addPerson.added'
}
