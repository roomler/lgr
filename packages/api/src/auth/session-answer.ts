import { Identity, Org, type IIdentity, type IUser } from 'db/models'
import { sessionFor, stampLastLogin, type SessionUser } from 'services/biz/auth.service'
import { identityClaims, membershipsOf, orgWarehouseOf, type Membership } from 'services/biz/identity/session.service'
import type { OrgWarehouse } from 'config/warehouse-colors'
import { accessAnswerFor } from 'services/biz/access/live'
import { recordAuditEntry } from 'services/biz/audit-log.service'
import { logger } from 'services/logger'
import { zoneOrBulgarian } from 'services/biz/local-day'
import { issueRefreshToken } from 'services/biz/identity/refresh-token.service'
import type { RefreshScope } from 'services/biz/identity/refresh-scope'
import { setRefreshCookie, setSessionCookie, SESSION_TTL_SECONDS } from './session-cookie.js'
import { clientIp } from './client-ip.js'

/**
 * What the sign-in endpoints answer (multi-org sign-in), shared by the auth and invite
 * controllers so that "you are now in org X" means one thing wherever it is said.
 */

/** What the org menu lists: the person's orgs, with their role in each (for display, `roleDisplay`) and the current one marked. */
export function orgList(memberships: Membership[], currentOrgId?: string) {
  return memberships.map(m => ({
    orgId: m.org.id,
    name: m.org.name,
    slug: m.org.slug,
    // The PROD / DEV badge the menu shows beside the name; absent for an org that has none.
    ...(m.org.environment ? { environment: m.org.environment } : {}),
    // Owner, 2026-12-13: the org's own warehouse (`orgWarehouses`), the row's badge; absent for an org that has none.
    ...(m.org.warehouse ? { warehouse: m.org.warehouse } : {}),
    role: m.role ?? '',
    current: m.org.id === currentOrgId,
    // B29: kept on its server, where the person signs in; absent for every other membership.
    ...(m.keptOnServer ? { keptOnServer: true } : {}),
    // #1447: an Administrator there (the role is `all`); absent otherwise. What a link naming the org decides by.
    ...(m.administrator ? { administrator: true } : {}),
  }))
}

/**
 * The org as a sign-in answers it: what the top bar needs (name, slug, the PROD / DEV badge, and the org's own
 * warehouse, `orgWarehouses`) until `/auth/me` brings the whole record. One place, so every way into an org says it
 * alike. The caller reads the warehouse: from the membership list it answers anyway, or `orgWarehouseOf`.
 *
 * #1402: and the zone the server counts the org's day in (`settings.timezone`, Bulgarian time when it names none this
 * runtime knows: `org-day.ts#orgTimeZone`), where `/auth/me` puts it. A form's default date is that day
 * (`useOrgDay`), and a page entered by a sign-in changes route without asking `/auth/me`: without it the form counted
 * in Bulgarian time while the server counted in the org's. A zone is no secret, and nothing here is written back.
 */
export function orgBrief(
  org: { _id?: unknown; id?: unknown; name?: string | null; slug?: string | null; settings?: { environment?: string | null; timezone?: string | null } | null },
  warehouse?: OrgWarehouse,
) {
  const environment = org.settings?.environment
  return {
    id: String(org._id ?? org.id),
    name: org.name ?? '',
    slug: org.slug ?? '',
    ...(environment === 'prod' || environment === 'dev' ? { environment } : {}),
    ...(warehouse ? { warehouse } : {}),
    settings: { timezone: zoneOrBulgarian(org.settings?.timezone) },
  }
}

/**
 * The org's own warehouse for `orgBrief`: as the membership list the answer carries holds it (`membershipsOf`, no
 * second query), or read when the list does not hold the org (a membership no person is linked to).
 */
export async function warehouseFor(memberships: readonly Membership[], orgId: unknown): Promise<OrgWarehouse | undefined> {
  const here = memberships.find(m => m.org.id === String(orgId))
  return here ? here.org.warehouse : orgWarehouseOf(orgId)
}

export function personSummary(identity: Pick<IIdentity, '_id' | 'email' | 'firstName' | 'lastName'>) {
  return { id: String(identity._id), email: identity.email, firstName: identity.firstName, lastName: identity.lastName }
}

/** A non-empty `Authorization: Bearer …` header (rule 7: some actions refuse a cookie alone). */
export const bearerPresent = (authorization?: string) => /^bearer\s+\S/i.test((authorization ?? '').trim())

/** Rule 7's refusal: switching, joining, founding and password changes act on THIS tab's token. */
export const BEARER_REQUIRED = { message: 'This needs the token this tab holds.', code: 'bearer_required' }

/** A session for a membership the migration has not linked yet: there is no person to act as. */
export const NOT_A_PERSON = {
  message: 'This account is not linked to a person yet; sign in to each organization separately.',
  code: 'not_a_person',
}

/** The signed-in person behind a request: an org session's, or an identity-only token's. */
export const callerOf = (user: unknown, person: unknown) => (user ?? person) as { iid?: string; exp?: number; tv?: unknown } | null

export type SignInMethod = 'password' | 'switch' | 'oauth' | 'join' | 'new_org' | 'pin' | 'lgr'

/**
 * Every way into an org is a sign-in to it (Н-18, Appendix 29), with how it happened.
 *
 * Written before the answer (`recordAuditEntry`, which never throws): the trail of a sign-in is there by the
 * time the person is. Written in the background, the answer could win the race and a read of the trail straight
 * after it found none (a flake seen on a busy CI runner, #750).
 *
 * A sign-in on global into an org whose home is a server is global's own act: global keeps its entry
 * (`keepOnGlobal`, `GlobalAuditEntry`), as the org's trail there is the server's.
 */
export async function auditSignIn(user: SessionUser, method: SignInMethod): Promise<void> {
  await recordAuditEntry({
    orgId: user.orgId,
    userId: user.id,
    operatorCode: user.operatorCode,
    action: 'login',
    module: 'auth',
    entityType: 'user',
    entityId: user.id,
    entityName: `${user.firstName} ${user.lastName}`,
    changes: [{ field: 'method', oldValue: null, newValue: method }],
  }, { keepOnGlobal: true })
}

/**
 * Keep a person signed in past the session (2026-12): every interactive sign-in that yields a PERSON (claims carrying
 * `iid`) gives the browser a refresh token in its `__Host-refresh` cookie, the first of a new family
 * (`services/biz/identity/refresh-token.service.ts`). The family begins on the `tv` the session carries, and with the
 * `scope` the sign-in names (`refresh-scope.ts`): a PIN family for a till's PIN sign-in, a desktop family for a sign-in
 * redeemed on a desktop, none for the rest.
 *
 * ⚠ Never for a session without `iid`: a membership no person is linked to has no `tv`, so refreshing it would slip
 * past revocation. ⚠ A PIN session (`amr: ['pin']`, a till's shift) gets a PIN family or none, and only a PIN session
 * gets one: a refresh mints what its family says, so an ordinary family of a PIN session would mint it a full session.
 * A switch does not call this: it keeps the cookie the browser has.
 */
export async function grantRefreshToken(
  cookie: Record<string, any>,
  claims: { iid?: string; tv?: number; amr?: string[] },
  headers: Record<string, string | undefined> = {},
  scope?: RefreshScope,
): Promise<void> {
  if (!claims.iid || !!claims.amr?.includes('pin') !== (scope?.kind === 'pin')) return
  const token = await issueRefreshToken(claims.iid, claims.tv ?? 0, { ip: clientIp(headers), userAgent: headers['user-agent'] }, scope)
  setRefreshCookie(cookie, token)
}

/**
 * Enter one org as the person: an ordinary org session for `member`, which the tenant guard and
 * every permission check treat like a sign-in's. It ends when the token it came from does (`exp`
 * is carried over, never extended), sets the cookie, records the sign-in, and makes this org where
 * the person lands next time. Every way in but a switch also gives the browser a refresh token
 * (`grantRefreshToken`); a switch keeps the one it has.
 */
export async function enterOrg(
  // `sign` in method syntax: the jwt plugin's own `sign` takes its claim map, narrower than this one.
  ctx: {
    jwt: { sign(payload: Record<string, unknown>): Promise<string> }
    cookie: Record<string, any>
    headers?: Record<string, string | undefined>
  },
  member: IUser,
  identity: Pick<IIdentity, '_id' | 'tokenVersion'>,
  exp: number | undefined,
  method: SignInMethod,
) {
  const org = await Org.findById(member.orgId, { name: 1, slug: 1, 'settings.environment': 1, 'settings.timezone': 1 }).lean().exec()
  const claims = await sessionFor(member, identity)
  const now = Math.floor(Date.now() / 1000)
  const until = exp ?? now + SESSION_TTL_SECONDS
  const token = await ctx.jwt.sign({ ...claims, exp: until })
  setSessionCookie(ctx.cookie, token, Math.max(0, until - now))
  if (method !== 'switch') await grantRefreshToken(ctx.cookie, claims, ctx.headers)

  await stampLastLogin(member)
  await Identity.updateOne({ _id: identity._id }, { $set: { lastOrgId: member.orgId } }).exec()
  await auditSignIn(claims, method)

  const memberships = await membershipsOf(identity._id)
  return {
    user: claims,
    token,
    org: orgBrief({ ...(org ?? {}), _id: member.orgId }, await warehouseFor(memberships, member.orgId)),
    orgs: orgList(memberships, claims.orgId),
    needsOrgChoice: false,
    // FR-27 P3-5 (#529): the token carries no grant; the SPA decides where it lands on this.
    access: await accessAnswerFor(claims),
  }
}

/**
 * #1628: into the org the person has just JOINED or FOUNDED. That is done by now, and asked again it is refused
 * (`already_member`, `slug_taken`), so what fails here is never "try again": the person is signed in as themselves, as
 * after a sign-in that names no org (`needsOrgChoice`), and picks the org from their list, which has it.
 */
export async function enterJoined(
  ctx: Parameters<typeof enterOrg>[0],
  member: IUser,
  identity: Pick<IIdentity, '_id' | 'tokenVersion' | 'email'>,
  exp: number | undefined,
  method: 'join' | 'new_org',
) {
  try {
    return await enterOrg(ctx, member, identity, exp, method)
  } catch (err) {
    logger.warn({ err, orgId: String(member.orgId), userId: String(member._id), method }, 'Joined, but the org could not be entered: the person picks it')
    const person = identityClaims(identity)
    const token = await ctx.jwt.sign({ ...person, exp: exp ?? Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS })
    await grantRefreshToken(ctx.cookie, person, ctx.headers).catch((e: unknown) => logger.warn({ err: e }, 'No refresh token after a join'))
    return { token, needsOrgChoice: true }
  }
}
