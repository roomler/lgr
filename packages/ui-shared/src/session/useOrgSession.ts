import { httpClient } from '../composables/useHttpClient'
import { sessionViewer } from '../composables/useStorageIdentity'
import { APP_NAV_META, canOpenPage, matchPage, type PageViewer } from '../nav/page-registry'
import { portalHref } from '../nav/navigate'
import { getOrg, setSession, type SessionOrg } from './session'
import { setLiveAccess, type LiveAccess } from '../access/live-grant'
import type { OrgWarehouse } from 'config/warehouse-colors'

/**
 * The signed-in person's orgs, and moving this tab between them (multi-org sign-in, Phase 3).
 * Used by the org menu in every app's top bar and by the portal's org picker.
 *
 * Every call here acts on THIS tab's token (the server refuses a cookie alone, rule 7), and the
 * answer becomes this tab's session only. Another tab keeps the org it is in.
 */

export interface OrgChoice {
  orgId: string
  name: string
  slug: string
  /** The PROD / DEV marker of the org; absent = no badge. */
  environment?: 'prod' | 'dev'
  /** The org's own warehouse, the row's badge in the org menu (owner, 2026-12-13); absent = none. */
  warehouse?: OrgWarehouse
  role: string
  current: boolean
  /**
   * FR-20 B29: the organisation's own server keeps this membership. It is shown, never entered here (a switch into it
   * answers 409 `kept_on_server`): the person signs in at that server.
   */
  keptOnServer?: boolean
  /**
   * #1447: the person is an Administrator there (their role is `all`). A link that names an org for its admins moves the
   * tab into it only then (`org-link.ts`). Absent otherwise. Never decide by `role`, which is display only.
   */
  administrator?: boolean
}

export interface Invitation {
  /** The invitation's code. #1411 (mend 4): absent when `confirmAddress`: that code goes only by mail to the address. */
  code?: string
  /** #1411 (mend 4): an invitation listed without its code (`confirmAddress`): mailed again by {@link mailInvitation}. */
  inviteId?: string
  /**
   * #1411 (mend 5, N3): the org and the role are absent too when `confirmAddress`: to a holder whose address nothing
   * proved, the list says only that an invitation waits; the mail to the address names its org and role.
   */
  orgId?: string
  name?: string
  slug?: string
  role?: string
  expiresAt?: string | null
  /**
   * #1411 (mend 3): the person's address is not proven yet, so accepting this invitation mails a code to it first, and
   * the invitation page asks for that code (and a new password). #1411 (mend 4): it comes without its code, so the
   * person opens it from the mail to their address; the picker offers to mail it again ({@link mailInvitation}).
   */
  confirmAddress?: boolean
}

/** An invitation's key in a list: its code, or (one listed without it, #1411 mend 4) its id. */
export function invitationKey(i: Pick<Invitation, 'code' | 'inviteId'>): string {
  return i.code ?? i.inviteId ?? ''
}

/** #1411 (mend 4): mail an invitation pinned to the person's address to that address again. The same answer always. */
export async function mailInvitation(inviteId: string): Promise<void> {
  await httpClient.post(`/auth/invitations/${encodeURIComponent(inviteId)}/mail`)
}

/** What switch, join and new org answer: an ordinary org session in the org entered. */
export interface OrgSessionAnswer {
  token: string
  user: Record<string, unknown>
  org: SessionOrg
  orgs: OrgChoice[]
  needsOrgChoice: false
  /** FR-27 P3-5: the role's grant in the org entered (the token carries none). */
  access?: LiveAccess | null
}

/** The person's orgs (the current one marked) and the invitations waiting for their address. */
export async function fetchMyOrgs(): Promise<{ orgs: OrgChoice[]; invitations: Invitation[] }> {
  const { data } = await httpClient.get('/auth/orgs')
  return { orgs: data.orgs ?? [], invitations: data.invitations ?? [] }
}

/** ⚠ #1628: joined or founded, but the server could not enter it (`needsOrgChoice`, no `org`): the person alone, whom the router sends to their org list. */
function enter(data: OrgSessionAnswer): OrgSessionAnswer {
  setSession(data.token, data.org ?? null)
  // FR-27 P3-5: where the tab lands next is decided on the new org's grant, which the answer carries.
  if ('access' in data) setLiveAccess(data.access ?? null)
  return data
}

/** Move this tab into another of the person's orgs. */
export async function switchOrg(orgId: string): Promise<OrgSessionAnswer> {
  const { data } = await httpClient.post('/auth/switch', { orgId })
  return enter(data)
}

/**
 * FR-20 B29: the answer to accepting an invitation that an organisation's own server proposed (202). The cloud
 * recorded the join and made no membership: there is no token, and nothing to enter until the server adds the person.
 */
export interface PendingJoin {
  joined: 'pending'
  org: { name: string; slug: string }
}

export function isPendingJoin(data: unknown): data is PendingJoin {
  return !!data && typeof data === 'object' && (data as { joined?: unknown }).joined === 'pending'
}

/**
 * Join an org by invitation, as the signed-in person, and enter it. A server's invitation answers a pending join
 * instead, and the tab keeps exactly the session it had.
 */
export async function acceptInvite(code: string): Promise<OrgSessionAnswer | PendingJoin | ConfirmationMailed> {
  const { data } = await httpClient.post(`/invite/${encodeURIComponent(code)}/accept`)
  if (isPendingJoin(data) || isConfirmationMailed(data)) return data
  return enter(data)
}

/**
 * FR-20 B40 (mend 4): the answer to accepting an invitation that names a membership its organisation's server holds
 * (202): nothing is recorded yet, and a one-time code went to the invited address. The code is in no answer.
 */
export interface ConfirmationMailed {
  joined: 'confirm'
  org: { name: string; slug: string }
  expiresAt?: string
  /** #1411 (mend 3): what the code proves: a membership its server holds (B40), or that the invited address is theirs. */
  confirms?: 'member' | 'address'
}

export function isConfirmationMailed(data: unknown): data is ConfirmationMailed {
  return !!data && typeof data === 'object' && (data as { joined?: unknown }).joined === 'confirm'
}

/**
 * FR-20 B40 (mend 4): give back the code mailed at the acceptance. The join is recorded then, and waits (202 pending).
 * Mend 6: with the new password the person chose, which becomes the account's only credential. Every session of theirs
 * ends, this tab's too: the answer carries this tab's fresh token (`token`), which the caller takes.
 */
export async function confirmInvite(code: string, confirmation: string, newPassword: string): Promise<(PendingJoin & { token?: string }) | OrgSessionAnswer> {
  const { data } = await httpClient.post(`/invite/${encodeURIComponent(code)}/confirm`, { confirmation, newPassword })
  // #1411 (mend 3): an invitation of an org whose home is here was accepted with the code: the answer is the session in it.
  if (isPendingJoin(data)) return data as PendingJoin & { token?: string }
  return enter(data)
}

/** Found an org, with the person as its admin, and enter it. */
export async function foundOrg(body: { name: string; slug: string; baseCurrency?: string; locale?: string }): Promise<OrgSessionAnswer> {
  const { data } = await httpClient.post('/auth/orgs', body)
  return enter(data)
}

/** The app a page belongs to: a domain app's id, or 'portal'. */
export function currentAppId(pathname = window.location.pathname): string {
  for (const [id, meta] of Object.entries(APP_NAV_META)) {
    if (pathname === meta.base || pathname.startsWith(`${meta.base}/`)) return id
  }
  return 'portal'
}

/**
 * Where this tab goes once it is in another org: the same page when the page names nothing of the
 * old org's (no route params, and the query is dropped) and the person may open it there, else the
 * app's home. The App Hub when the app is not enabled for the person in the new org.
 */
export async function landingAfterSwitch(opts: { hasRouteParams: boolean }): Promise<string> {
  const here = window.location.pathname
  const appId = currentAppId(here)
  let appEnabled = false
  if (appId !== 'portal') {
    try {
      const orgId = getOrg()?.id
      const { data } = await httpClient.get(`/org/${orgId}/apps`)
      appEnabled = !!(data.apps ?? []).find((a: { id: string; enabled: boolean }) => a.id === appId)?.enabled
    } catch {
      // The App Hub is where a person always lands.
    }
  }
  return switchLanding(here, { ...opts, appEnabled, who: sessionViewer() })
}

/** That choice, once the server has said whether the app is theirs in the new org. Pure. */
export function switchLanding(here: string, opts: { hasRouteParams: boolean; appEnabled: boolean; who: PageViewer | null }): string {
  const appId = currentAppId(here)
  if (appId === 'portal') return opts.hasRouteParams ? '/apps' : here
  if (!opts.appEnabled) return portalHref('/apps')
  const page = matchPage(here)
  const opens = !page || canOpenPage(page, opts.who)
  return opts.hasRouteParams || !opens ? `${APP_NAV_META[appId].base}/` : here
}

const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch',
  ш: 'sh', щ: 'sht', ъ: 'a', ь: 'y', ю: 'yu', я: 'ya',
  // Macedonian
  ѓ: 'gj', ѕ: 'dz', ј: 'j', љ: 'lj', њ: 'nj', ќ: 'kj', џ: 'dzh',
}

/**
 * An org address from its name, as the new-org form suggests it: lowercase letters, digits and
 * dashes (the server's rule). Cyrillic is transliterated, so "Проба Варна" gives "proba-varna"
 * rather than nothing.
 */
export function orgSlugFromName(name: string): string {
  return name
    .toLowerCase()
    .split('')
    .map(c => CYRILLIC[c] ?? c)
    .join('')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '')
}

/**
 * The server's refusal code for an account action (`own_password_required`, `already_member`, …),
 * or '' when the error is not one of ours.
 */
export function refusalCode(err: unknown): string {
  const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code
  return typeof code === 'string' ? code : ''
}
