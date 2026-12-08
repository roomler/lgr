import { createHash, randomBytes, randomUUID } from 'crypto'
import { mongoose } from 'db/connection'
import { Identity, RefreshToken, User, type IIdentity, type IUser, type RefreshRevokeReason } from 'db/models'
import { keptOnServer } from './session.service.js'

/**
 * Refresh tokens (2026-12): what keeps a person signed in past the 24-hour session.
 *
 * A session token still lives 24 hours. Beside it the browser holds a refresh token, in an httpOnly cookie, that lives
 * 30 days from its issue and is traded for a fresh session and a new refresh token on every use. Someone who opens
 * LGR at least once a month stays signed in; a password change or reset, a sign-out and a token used twice end it.
 *
 * Only a PERSON gets one (a session carrying `iid`): a membership no person is linked to has no `tv`, so refreshing
 * it would slip past revocation. Every check is made against the data as it is NOW, never against the old token's
 * claims, so a role, a membership or a password that changed since takes effect at the next refresh. Any bump of the
 * person's `tokenVersion` (a password set by an admin, `endSessionsOf`) ends every family at its next use, revoked
 * here or not.
 *
 * The model is `db/models/refresh-token.model.ts`; the routes are `POST /api/auth/refresh` (the trade) and
 * `POST /api/auth/logout` (which revokes the family it is shown).
 */

/** How long a refresh token lives, from its own issue. */
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60

/**
 * A rotated token presented again within this long of its rotation is traded once more: two tabs that refreshed at
 * the same moment, a request whose answer was lost. Later, it is taken as stolen.
 */
export const REUSE_GRACE_MS = 60_000

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

/** Where a refresh token is issued from, kept on its record. */
export interface IssuedFrom {
  ip?: string
  userAgent?: string
}

const origin = (from: IssuedFrom = {}) => ({
  ...(from.ip ? { ip: from.ip.slice(0, 64) } : {}),
  ...(from.userAgent ? { userAgent: from.userAgent.slice(0, 300) } : {}),
})

/**
 * Begin a family: the refresh token a sign-in gives a person. `tv` is the one the session being issued carries, never
 * a fresh read: a password changed between the sign-in's check and this write must end the family too.
 */
export async function issueRefreshToken(identityId: unknown, tv: number, from?: IssuedFrom): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  await RefreshToken.create({
    identityId,
    familyId: randomUUID(),
    tokenHash: hashOf(token),
    tv,
    expiresAt: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
    ...origin(from),
  })
  return token
}

/** The session a refresh is asked for, from the tab's own token (its signature verified, its `exp` not). */
export type RefreshBearer = { kind: 'org'; iid: string; userId: string; orgId: string } | { kind: 'identity'; iid: string }

export type RefreshRefusal =
  /** No such token: never issued, or reaped. */
  | 'unknown'
  | 'expired'
  /** Signed out, reused, or ended by a password change. */
  | 'revoked'
  /** A rotated token presented again after the grace: its family is revoked now. */
  | 'reused'
  /** The tab's token names another person than the refresh token. */
  | 'other_person'
  /** The person is gone, switched off, or changed their password since the family began. */
  | 'stale_person'
  /** The membership the tab's token names is gone, switched off, someone else's, or kept on its server. */
  | 'membership'

/**
 * The refusals that end the token itself: it will never be traded again, so the browser may as well forget it. The
 * others are about the session it was asked for (another person's tab, a membership that ended), and the same token
 * still serves the person's other tabs.
 */
export const TOKEN_ENDED: ReadonlySet<RefreshRefusal> = new Set<RefreshRefusal>(['unknown', 'expired', 'revoked', 'reused', 'stale_person'])

export type RefreshResult =
  | { ok: true; token: string; familyId: string; identity: IIdentity; member: IUser | null }
  | { ok: false; reason: RefreshRefusal }

const refused = (reason: RefreshRefusal): RefreshResult => ({ ok: false, reason })
const reuseIsLate = (rotatedAt: Date, now: Date) => now.getTime() - rotatedAt.getTime() > REUSE_GRACE_MS

/**
 * Trade a refresh token for a new one, after checking that the session it is asked for may go on.
 *
 * Refused unless the token's record is live, the tab's token names the same person, the person's CURRENT
 * `tokenVersion` is the family's, and (for an org session) the membership is still that person's and live. The
 * caller mints the new session from the documents returned here (`sessionFor(member, identity)`), so it carries the
 * person's and the membership's state as it is now. A refusal about the session (`other_person`, `membership`)
 * spends nothing: the token still serves the person's other tabs.
 *
 * ⚠ The successor is written BEFORE the presented token is claimed, and taken back when the claim fails. A sign-out
 * or a password change revokes the family with one `updateMany`: written first, the successor is either there for
 * that write to revoke, or the claim after it sees the revocation. Claimed first, a successor written after the
 * revocation would be a live token in a family that ended. And a write that fails in between leaves the presented
 * token unclaimed, so the tab simply tries again; never a claimed token without a successor, which the next try
 * would present after the grace and so end the family as stolen.
 *
 * The claim is a compare-and-set on `rotatedAt: null`. A token already rotated is traded once more within
 * `REUSE_GRACE_MS` of its rotation (a sibling in the family: another tab, a lost answer); after that, the whole family
 * is revoked.
 */
export async function rotateRefreshToken(token: string, bearer: RefreshBearer, from?: IssuedFrom): Promise<RefreshResult> {
  const now = new Date()
  const record = await RefreshToken.findOne({ tokenHash: hashOf(token) }).lean().exec()
  if (!record) return refused('unknown')
  if (record.revokedAt) return refused('revoked')
  if (record.expiresAt.getTime() <= now.getTime()) return refused('expired')
  if (record.rotatedAt && reuseIsLate(record.rotatedAt, now)) {
    await revokeFamily(record.familyId, 'reuse')
    return refused('reused')
  }

  // The token is the credential; the tab's token only says which session goes on, and must be the same person's.
  if (bearer.iid !== String(record.identityId)) return refused('other_person')
  const identity = await Identity.findById(record.identityId).exec()
  if (!identity || !identity.isActive || (identity.tokenVersion ?? 0) !== record.tv) return refused('stale_person')
  const member = bearer.kind === 'org' ? await liveMembership(bearer) : null
  if (bearer.kind === 'org' && !member) return refused('membership')

  const next = randomBytes(32).toString('base64url')
  const successor = await RefreshToken.create({
    identityId: record.identityId,
    familyId: record.familyId,
    tokenHash: hashOf(next),
    tv: record.tv,
    expiresAt: new Date(now.getTime() + REFRESH_TTL_SECONDS * 1000),
    ...origin(from),
  })
  let claim: 'ok' | 'revoked' | 'reused'
  try {
    claim = record.rotatedAt ? await stillLive(record._id) : await claimFor(record._id, successor._id, now)
  } catch (err) {
    // The presented token stays unclaimed and the tab tries again; the successor nobody was given goes.
    await RefreshToken.deleteOne({ _id: successor._id }).exec().catch(() => {
      // Ignored: the claim's error is the one to throw. A successor whose delete failed was never sent to anyone,
      // so nobody can present it, and the TTL reaper removes it.
    })
    throw err
  }
  if (claim !== 'ok') {
    await RefreshToken.deleteOne({ _id: successor._id }).exec()
    if (claim === 'reused') await revokeFamily(record.familyId, 'reuse')
    return refused(claim)
  }
  return { ok: true, token: next, familyId: record.familyId, identity, member }
}

/** The membership an org session names, when it is still that person's, live, and kept here. */
async function liveMembership(bearer: Extract<RefreshBearer, { kind: 'org' }>): Promise<IUser | null> {
  // Only an id that is no id is "not there": a read that failed throws, and a refresh that cannot check signs nobody out.
  if (!mongoose.isValidObjectId(bearer.userId)) return null
  const member = await User.findById(bearer.userId).exec()
  if (!member || member.isActive !== true) return null
  if (String(member.identityId) !== bearer.iid || String(member.orgId) !== bearer.orgId) return null
  return (await keptOnServer(member)) ? null : member
}

/** Claim the presented token for its successor: rotated now, or by another request a moment ago (a sibling). */
async function claimFor(id: unknown, successorId: unknown, now: Date): Promise<'ok' | 'revoked' | 'reused'> {
  const claimed = await RefreshToken.findOneAndUpdate(
    { _id: id, rotatedAt: null, revokedAt: null },
    { $set: { rotatedAt: now, replacedBy: successorId } },
  ).exec()
  if (claimed) return 'ok'
  // Another request rotated (or revoked) it between the read and the claim: judge it as it is now.
  const current = await RefreshToken.findById(id, { rotatedAt: 1, revokedAt: 1 }).lean().exec()
  if (!current || current.revokedAt) return 'revoked'
  return current.rotatedAt && !reuseIsLate(current.rotatedAt, now) ? 'ok' : 'reused'
}

/** A sibling's check: the rotated token it is traded for was not revoked while the sibling was written. */
async function stillLive(id: unknown): Promise<'ok' | 'revoked'> {
  const current = await RefreshToken.findById(id, { revokedAt: 1 }).lean().exec()
  return current && !current.revokedAt ? 'ok' : 'revoked'
}

async function revokeFamily(familyId: string, reason: RefreshRevokeReason): Promise<void> {
  await RefreshToken.updateMany({ familyId, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: reason } }).exec()
}

/**
 * A sign-out: the family of the token this browser presents ends, whatever state its record is in.
 *
 * ⚠ Unless it is another person's (`signingOut`, the person the signing-out tab's token names). One browser keeps one
 * refresh cookie, so when two people sign in, one after the other, in tabs of one browser, it holds the later one's
 * token: the earlier one's sign-out must not end the later one's family. `'other_person'` then, and the caller leaves
 * the cookie where it is. A sign-out whose tab names no person ends the family it is shown.
 */
export async function revokeRefreshFamilyOf(token: string, signingOut?: string | null): Promise<'revoked' | 'unknown' | 'other_person'> {
  const record = await RefreshToken.findOne({ tokenHash: hashOf(token) }, { familyId: 1, identityId: 1 }).lean().exec()
  if (!record) return 'unknown'
  if (signingOut && String(record.identityId) !== signingOut) return 'other_person'
  await revokeFamily(record.familyId, 'logout')
  return 'revoked'
}

/** A password change or reset: every family of the person ends. The session that changed it is given a new one. */
export async function revokeRefreshTokensOf(identityId: unknown, reason: RefreshRevokeReason = 'password'): Promise<void> {
  await RefreshToken.updateMany({ identityId, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: reason } }).exec()
}
