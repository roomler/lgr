import { Identity, type IUser } from 'db/models'
import { logger } from '../../logger/logger.js'
import { normalizeEmail } from './identity.service.js'

/** What a provider says of the account signing in, as the org-slug OAuth path reads it. */
export interface ProviderSignIn {
  provider: string
  providerId: string
  email: string
  emailVerified?: boolean
}

/**
 * #1411 (mend 2): a membership linked to a person signs in by the org-slug OAuth path (`oauth.service.ts#getOrCreateUser`)
 * only as the person would by their own (`resolveOAuthJoin`): through a provider link the PERSON holds confirmed, or with
 * the provider vouching right now for the person's own address. A membership's own provider link, or its own address,
 * proves nothing about the person it names: a row written by anything but a sign-in (an untrusted restore, a script) may
 * name someone else's person, and the session would carry that person (`iid`) into every org of theirs (`/auth/switch`).
 * A membership with no person, or whose person is not here (a per-org restore without its people), has no one to take
 * over, and signs in as before.
 */
export async function personAdmits(member: Pick<IUser, 'identityId'>, info: ProviderSignIn): Promise<boolean> {
  if (!member.identityId) return true
  const person = await Identity.findById(member.identityId, { email: 1, oauthProviders: 1 }).lean().exec()
  if (!person) return true
  const held = (person.oauthProviders ?? []).some(l => l.provider === info.provider && l.providerId === info.providerId && l.verified)
  return held || (!!info.emailVerified && person.email === normalizeEmail(info.email))
}

/** {@link personAdmits}, or the sign-in is refused with `refusal`, its `reason` logged (never the address). */
export async function assertPersonAdmits(member: Pick<IUser, '_id' | 'orgId' | 'identityId'>, info: ProviderSignIn, refusal: string, reason: string): Promise<void> {
  if (await personAdmits(member, info)) return
  logger.warn({ orgId: member.orgId, userId: member._id, provider: info.provider, reason }, 'OAuth sign-in refused')
  throw new Error(refusal)
}
