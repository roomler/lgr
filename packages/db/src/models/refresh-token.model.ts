import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * A refresh token: what keeps a person signed in past the 24-hour session (2026-12).
 *
 * The browser holds the token itself in the httpOnly `__Host-refresh` cookie, and nowhere else: never in a response
 * body, never where page script can read it. `POST /api/auth/refresh` trades it, with the tab's own (possibly expired)
 * session token, for a fresh 24-hour session and a new refresh token (`services/biz/identity/refresh-token.service.ts`).
 *
 * Global like `Identity` (no `tenantPlugin`, no `orgId`): it belongs to a person, not an org, and a per-org backup
 * never carries it. Node-local for replication: a refresh token is good only on the server whose cookie carries it.
 *
 * ⚠ Only the SHA-256 of the token is stored (`AuthToken`'s rule): a database read (a backup, an ops script, a leak)
 * yields nothing that signs anyone in.
 *
 * A FAMILY is one sign-in in one browser and every token rotated out of it. Each use rotates the token (a
 * compare-and-set on `rotatedAt: null`, so two uses of one token cannot both rotate it); a rotated token presented
 * again soon after (two tabs, a retried request) gets a sibling in the family, and one presented later is taken as
 * stolen: the whole family is revoked.
 *
 * A family may carry a SCOPE (2026-12), written when it begins and copied to every token rotated out of it
 * (`services/biz/identity/refresh-scope.ts`). Without one it is an ordinary sign-in's. A till's PIN sign-in begins a PIN
 * family, which refreshes into a PIN session again, at that till, while the PIN it began on is the person's; a sign-in
 * redeemed on a desktop begins a desktop family, which lives while that desktop's registration is the one it began
 * under.
 */
export type RefreshRevokeReason = 'logout' | 'reuse' | 'password' | 'pin' | 'till' | 'desktop'

/** A family's scope, as its records keep it. The typed form, and every rule about it, is `refresh-scope.ts`. */
export interface IRefreshScope {
  kind: 'pin' | 'desktop'
  /** A PIN family's org; a desktop family's desktop's org when the family began. */
  orgId: Types.ObjectId
  /** Where a PIN family began: a paired desktop on the LAN, or the master's own console. */
  till?: 'lan' | 'console' | null
  /** The desktop: a LAN till's (a PIN family), or the one a sign-in was redeemed on (a desktop family). */
  desktopId?: Types.ObjectId | null
  /** That desktop's key epoch when the family began: a rotation or a re-enrollment ends the family. */
  keyEpoch?: number | null
  /** When the PIN a PIN family began on was set: a PIN set again, or removed, ends the family. */
  pinSetAt?: Date | null
}

export interface IRefreshToken extends Document {
  _id: Types.ObjectId
  identityId: Types.ObjectId
  /** One sign-in in one browser, and every token rotated out of it. */
  familyId: string
  /** SHA-256 (hex) of the token in the cookie. */
  tokenHash: string
  /** The person's `tokenVersion` when the family began: a password change or reset ends it. */
  tv: number
  /** 30 days from this token's issue. The TTL reaper removes it later; the refresh compares the date itself. */
  expiresAt: Date
  /** When this token was traded for its successor. A token is used once. */
  rotatedAt?: Date | null
  replacedBy?: Types.ObjectId | null
  revokedAt?: Date | null
  revokeReason?: RefreshRevokeReason | null
  /** What the family may go on as; none for an ordinary sign-in's. The same on every token of the family. */
  scope?: IRefreshScope | null
  /** Where it was issued from, for the person's and an operator's eyes. */
  ip?: string
  userAgent?: string
  createdAt: Date
  updatedAt: Date
}

// ⚠ `orgId` inside the scope, never at the top: a model with a top-level `orgId` is org data to the backup bundle
// (`tenantCollections()`), and a refresh token is a person's, kept on this node only.
const refreshScopeSchema = new Schema<IRefreshScope>(
  {
    kind: { type: String, enum: ['pin', 'desktop'], required: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    till: { type: String, enum: ['lan', 'console', null], default: null },
    desktopId: { type: Schema.Types.ObjectId, ref: 'Desktop', default: null },
    keyEpoch: { type: Number, default: null },
    pinSetAt: { type: Date, default: null },
  },
  { _id: false },
)

const refreshTokenSchema = new Schema<IRefreshToken>(
  {
    identityId: { type: Schema.Types.ObjectId, ref: 'Identity', required: true },
    familyId: { type: String, required: true },
    tokenHash: { type: String, required: true, unique: true },
    tv: { type: Number, required: true },
    expiresAt: { type: Date, required: true },
    rotatedAt: { type: Date, default: null },
    replacedBy: { type: Schema.Types.ObjectId, default: null },
    revokedAt: { type: Date, default: null },
    revokeReason: { type: String, enum: ['logout', 'reuse', 'password', 'pin', 'till', 'desktop', null], default: null },
    scope: { type: refreshScopeSchema, default: null },
    ip: { type: String },
    userAgent: { type: String },
  },
  { timestamps: true, collection: 'refresh_tokens' },
)

// The TTL reaper keeps the collection small; it is NOT the expiry check (it runs about once a minute).
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
// Revoking a family (a sign-out, a reuse) and every family of a person (a password change or reset).
refreshTokenSchema.index({ familyId: 1 })
refreshTokenSchema.index({ identityId: 1 })
// Ending the families of a desktop that was revoked or re-keyed. Only a scoped family names one.
refreshTokenSchema.index({ 'scope.desktopId': 1 }, { partialFilterExpression: { 'scope.desktopId': { $type: 'objectId' } } })

replicate(refreshTokenSchema, { class: 'N' })

export const RefreshToken = model<IRefreshToken>('RefreshToken', refreshTokenSchema)
