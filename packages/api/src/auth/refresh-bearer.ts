import { asSessionUser } from 'services/biz/session-token'
import { asIdentityClaims } from 'services/biz/identity/session.service'
import type { SessionUser } from 'services/biz/auth.service'
import type { RefreshBearer } from 'services/biz/identity/refresh-token.service'

/**
 * The tab's own token, as `POST /api/auth/refresh` and `POST /api/auth/logout` read it (2026-12): from the
 * `Authorization: Bearer` header only (never a cookie), its signature verified and its `exp` NOT. A tab whose session
 * ran out overnight is exactly who asks for a refresh, and one signing out may hold a token that ran out too. It only
 * says whose session it is; the refresh cookie is the credential.
 */
const IGNORE_EXP = { clockTolerance: 100 * 365 * 24 * 60 * 60 }

type Verifier = { verify(token?: string, options?: typeof IGNORE_EXP): Promise<Record<string, unknown> | false> }

async function signedBearer(jwt: Verifier, authorization: string | undefined): Promise<Record<string, unknown> | null> {
  const raw = /^bearer\s+(\S+)\s*$/i.exec((authorization ?? '').trim())?.[1]
  if (!raw) return null
  return (await jwt.verify(raw, IGNORE_EXP)) || null
}

/** The session a refresh is asked for, or null: no bearer, a forged one, or one that has no refresh to go on with. */
export async function refreshBearerOf(jwt: Verifier, authorization: string | undefined): Promise<RefreshBearer | null> {
  const payload = await signedBearer(jwt, authorization)
  const session = asSessionUser(payload) as SessionUser | null
  if (session) {
    // One without a person has no `tv`. A PIN session says so: it goes on with a PIN family only, as a PIN session.
    if (!session.iid) return null
    return { kind: 'org', iid: session.iid, userId: session.id, orgId: session.orgId, pin: !!session.amr?.includes('pin') }
  }
  const person = asIdentityClaims(payload)
  return person ? { kind: 'identity', iid: person.iid } : null
}

/** The person the bearer names (a PIN session's too), or null when it names none or none verifiably. */
export async function bearerPersonOf(jwt: Verifier, authorization: string | undefined): Promise<string | null> {
  const payload = await signedBearer(jwt, authorization)
  const session = asSessionUser(payload) as SessionUser | null
  return session?.iid ?? asIdentityClaims(payload)?.iid ?? null
}
