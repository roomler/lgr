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
 * `invite_only`: its words, never the server's message. Null for every other refusal, which the page shows as before.
 */
export function userFormRefusalKey(e: unknown): string | null {
  return codeOf(e) === 'invite_only' ? 'settings.inviteErrors.invite_only' : null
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

/** Why an invitation waits, as the routes name it (`WAIT_REASONS` in `services/biz/relay/invite-items.service.ts`). */
export const WAIT_REASONS = ['cloud_unreachable', 'cloud_too_old', 'rate_limited', 'not_home', 'clone_alarm'] as const

/** A reason's words, or null for none or for one this page does not know. */
export function waitReasonKey(reason: unknown): string | null {
  return typeof reason === 'string' && (WAIT_REASONS as readonly string[]).includes(reason) ? `settings.inviteResult.waitReasons.${reason}` : null
}

/** The general sentence of a refusal whose code has no words, or that carries none. */
export const REFUSED_KEY = 'settings.inviteResult.refused'

/** What became of an invitation the dialog sent. */
export type InviteOutcome =
  | { kind: 'recorded'; targetEmail: string; mailSent: boolean; link: string }
  | { kind: 'waiting'; targetEmail: string; reasonKey: string | null }
  | { kind: 'refused'; textKey: string }

const text = (v: unknown) => (typeof v === 'string' ? v : '')

/**
 * A 2xx answer: 200 `recorded` (lgrai.app holds it; `mail` says whether its email went) or 202 `waiting` (kept on this
 * server and sent when it reaches lgrai.app). An answer of neither shape is shown as waiting: the list says what it is.
 */
export function outcomeOfAnswer(data: unknown): InviteOutcome {
  const a = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>
  if (a.state === 'recorded') return { kind: 'recorded', targetEmail: text(a.targetEmail), mailSent: a.mail === 'sent', link: text(a.link) }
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
      : { alert: 'warning', textKey: 'settings.inviteResult.emailFailed', email: o.targetEmail, reasonKey: null, link: o.link || null }
  }
  if (o.kind === 'waiting') return { alert: 'info', textKey: 'settings.inviteResult.waiting', email: o.targetEmail, reasonKey: o.reasonKey, link: null }
  return { alert: 'error', textKey: o.textKey, email: '', reasonKey: null, link: null }
}
