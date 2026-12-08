/**
 * What the administrator's pages of a LINKED server (Users, Invitations) show for its invitations (FR-20 B29): plain
 * functions from the routes' answers to what a page renders. No Vue, no store, no HTTP, so
 * `unit/invite-admin-view.test.ts` holds every decision.
 *
 * On a linked server the people of an organisation are lgrai.app's: a newcomer is invited, accepts on lgrai.app, and
 * the server adds them when the join arrives. Its lists say so (`viaCloud: true` on `GET /org/:orgId/invite` and on
 * `GET /org/:orgId/user`). Without it, on the cloud and on a server that is not linked, both pages are what they were.
 */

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
 * `invite_only`: its words, never the server's message. Null for every other refusal, which the page shows as before.
 */
export function userFormRefusalKey(e: unknown): string | null {
  return codeOf(e) === 'invite_only' ? 'settings.inviteErrors.invite_only' : null
}
