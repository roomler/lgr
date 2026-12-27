/**
 * #510: an invitation the server refused, in the admin's language. The create route answers
 * `invalid_email` with a code; anything else (a role this admin may not give, FR-27.8) falls back to its message.
 * FR-27 P3-3 (#529): `invalid_role` is gone with the legacy role field, which the route now refuses outright.
 * FR-20 B29: on a linked server the invitation routes answer refusals of their own, making an invitation and
 * withdrawing one alike, and pass the cloud's on. Every one has words here: `unit/invite-admin-view.test.ts` reads the
 * codes from the routes' sources, so a new one fails there until it has them.
 */
export const CODES = [
  'invalid_email',
  // A linked server's own refusals.
  'one_address', 'inviter_unknown', 'invalid_expiry', 'invite_refused', 'cloud_unreachable',
  // The cloud's, passed on by a linked server.
  'org_not_on_node', 'invalid_role_label', 'already_member', 'already_invited', 'member_id_taken', 'proposal_conflict', 'member_person_known', 'member_person_untold',
  'already_accepted', 'unknown_proposal', 'invite_not_current', 'not_home', 'clone_alarm', 'rate_limited',
  // FR-20.132 (#1674): a member's invitation goes only by mail, and the organisation's mail is off for this server.
  'relay_disabled',
  // #1464 mend 2: a 503, which the server's worker retries; words for the one a person ever sees.
  'proposal_busy',
] as const

/** The key of a code's words, or null for a code that has none. */
export function inviteErrorKey(code: unknown): string | null {
  return typeof code === 'string' && (CODES as readonly string[]).includes(code) ? `settings.inviteErrors.${code}` : null
}

export function inviteErrorText(e: any, t: (key: string) => string): string {
  const key = inviteErrorKey(e?.response?.data?.code)
  if (key) return t(key)
  return e?.response?.data?.message || t('common.operationFailed')
}
