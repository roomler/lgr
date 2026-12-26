import { Elysia } from 'elysia'
import { sessionFor } from 'services/biz/auth.service'
import { liveRoleOf } from 'services/biz/access/live'
import { identityClaims } from 'services/biz/identity/session.service'
import { rotateRefreshToken, TOKEN_ENDED, type RefreshRefusal } from 'services/biz/identity/refresh-token.service'
import { logger } from 'services/logger'
import { AuthService } from '../auth/auth.service.js'
import { clientIp } from '../auth/client-ip.js'
import { refreshBearerOf } from '../auth/refresh-bearer.js'
import {
  clearRefreshCookie,
  refreshCookieValue,
  setRefreshCookie,
  setSessionCookie,
  SESSION_TTL_SECONDS,
} from '../auth/session-cookie.js'
import { PIN_SESSION_TTL_SECONDS, pinSession, tillOf } from '../auth/till.js'

/**
 * `POST /api/auth/refresh` (2026-12): a fresh 24-hour session for the tab, and a new refresh token for the browser.
 *
 * The credential is the `__Host-refresh` cookie a sign-in set (`grantRefreshToken`). The tab's own session token
 * comes as `Authorization: Bearer`, and may be EXPIRED: its signature is verified and its `exp` is not
 * (`auth/refresh-bearer.ts`), because all it does here is say which session goes on (an org's membership, or the
 * person who has not entered one) and whose it is. Everything is then checked against the data as it is now, and
 * the new session is minted from that data (`sessionFor`), never copied from the old claims, so a role or a
 * membership that changed takes effect.
 *
 * ⚠ No `auditSignIn`: a refresh continues a sign-in, it is not one. A logger line is all it leaves.
 *
 * A PIN family (a till's PIN sign-in, `refresh-scope.ts`) is refreshed by a PIN session only, at the till it began at
 * (`tillOf`, asked of this request's own headers as the sign-in asked it), into a PIN session again for one more shift:
 * `amr: ['pin']` and `PIN_SESSION_TTL_SECONDS`, never a full session. A desktop family's desktop is re-read on every
 * refresh. The rules are the service's (`rotateRefreshToken`); this only mints what the family says.
 *
 * Answers:
 *   - 200 `{ token, user? }`, the refresh cookie rotated and, for an org session, the session cookie set;
 *   - 400 when no refresh token is presented. Never 401 there: a 401 from a public route reads as the auth guard
 *     having bitten, which `anonymous-access.flow.test.ts` probes for (the OAuth redeems' rule);
 *   - 401 for every refusal of a token that was presented. The cookie is cleared only when the token itself is
 *     finished (`TOKEN_ENDED`); a refusal of the session it was asked for leaves it, because one browser keeps one
 *     refresh cookie for all its tabs: a tab of someone who signed in earlier in this browser, or of a membership
 *     that ended, must not take the cookie from the tabs it still serves.
 */

const NOTHING_TO_REFRESH = { code: 'no_refresh_token', message: 'There is no sign-in to refresh. Sign in again.' }
const REFRESH_REFUSED = { code: 'refresh_refused', message: 'Your sign-in has ended. Sign in again.' }

export const sessionRefreshController = new Elysia({ prefix: '/auth' })
  .use(AuthService)
  .post('/refresh', async ({ jwt, cookie, headers, set, status }) => {
    set.headers['cache-control'] = 'no-store'
    const presented = refreshCookieValue(cookie, headers)
    if (!presented) return status(400, NOTHING_TO_REFRESH)

    const refuse = (reason: RefreshRefusal | 'bearer') => {
      if (reason !== 'bearer' && TOKEN_ENDED.has(reason)) clearRefreshCookie(cookie)
      logger.info({ reason }, 'Session refresh refused')
      return status(401, REFRESH_REFUSED)
    }
    const bearer = await refreshBearerOf(jwt, headers.authorization)
    if (!bearer) return refuse('bearer')
    // #1628: the session this ends in names the role, so a role that cannot be read answers 503 BEFORE the token is
    // traded. After it, the browser would offer the old token a minute later, past the grace, and be signed out.
    if (bearer.kind === 'org') await liveRoleOf({ id: bearer.userId, orgId: bearer.orgId })
    const result = await rotateRefreshToken(presented, bearer, {
      ip: clientIp(headers),
      userAgent: headers['user-agent'],
      till: () => tillOf(headers),
    })
    if (!result.ok) return refuse(result.reason)

    setRefreshCookie(cookie, result.token)
    const pin = result.scope?.kind === 'pin'
    const ttl = pin ? PIN_SESSION_TTL_SECONDS : SESSION_TTL_SECONDS
    const exp = Math.floor(Date.now() / 1000) + ttl
    logger.info(
      { identityId: bearer.iid, ...(bearer.kind === 'org' ? { orgId: bearer.orgId } : {}), familyId: result.familyId, scope: result.scope?.kind ?? null },
      'Session refreshed',
    )
    if (!result.member) {
      // A person who has not entered an org: an identity-only token again, and no session cookie (it is no session).
      return { token: await jwt.sign({ ...identityClaims(result.identity), exp }) }
    }
    const user = pin ? await pinSession(result.member, result.identity) : await sessionFor(result.member, result.identity)
    const token = await jwt.sign({ ...user, exp })
    setSessionCookie(cookie, token, ttl)
    return { token, user }
  })
