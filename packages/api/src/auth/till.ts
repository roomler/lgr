import { nodeRole } from 'config'
import type { IIdentity, IUser } from 'db/models'
import { sessionFor, type SessionUser } from 'services/biz/auth.service'
import { DesktopError, loadActiveDesktop, verifyDesktopToken } from 'services/biz/desktop/desktop.service'
import type { Till } from 'services/biz/identity/refresh-scope'
import { DESKTOP_TOKEN_HEADER, frontSource } from '../front/front-guard.js'

/**
 * The till behind a request, and the session a PIN makes there (FR-20.40, plan step P1-5): shared by the PIN sign-in
 * (`controllers/local-auth.controller.ts`) and by the refresh of a PIN family (`controllers/session-refresh.controller.ts`,
 * 2026-12), which asks the same question of every refresh that the sign-in asked once.
 */

/** A PIN session lasts a shift, and a refresh of it another shift: never longer, never a full session. */
export const PIN_SESSION_TTL_SECONDS = 12 * 60 * 60

/**
 * The till behind this request, or null when PIN sign-in is not offered to it: on a master only, a desktop paired with
 * it on the LAN ingress (its token verified and its row read: the row is the revocation list), or the master's console.
 * ⚠ Never through the tunnel (P3): `frontSource` is the supervisor's stamp, and only `lan` and `console` are accepted.
 */
export async function tillOf(headers: Record<string, string | undefined>): Promise<Till | null> {
  if (nodeRole() !== 'master') return null
  const source = frontSource(headers)
  if (source === 'console') return { source: 'console' }
  if (source !== 'lan') return null
  const claims = verifyDesktopToken(headers[DESKTOP_TOKEN_HEADER])
  if (!claims) return null
  try {
    const desktop = await loadActiveDesktop(claims)
    return { source: 'lan', desktopId: String(desktop._id), orgId: String(claims.orgId), keyEpoch: desktop.keyEpoch ?? 1 }
  } catch (e) {
    if (e instanceof DesktopError) return null
    throw e
  }
}

/** The session a PIN makes: the membership's, marked `amr: ['pin']`, so that it reaches the till only (`pinScopeRefusal`). */
export async function pinSession(user: IUser, identity: Pick<IIdentity, '_id' | 'tokenVersion'>): Promise<SessionUser> {
  return { ...(await sessionFor(user, identity)), amr: ['pin'] }
}
