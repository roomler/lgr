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
 */
export type RefreshRevokeReason = 'logout' | 'reuse' | 'password'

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
  /** Where it was issued from, for the person's and an operator's eyes. */
  ip?: string
  userAgent?: string
  createdAt: Date
  updatedAt: Date
}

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
    revokeReason: { type: String, enum: ['logout', 'reuse', 'password', null], default: null },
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

replicate(refreshTokenSchema, { class: 'N' })

export const RefreshToken = model<IRefreshToken>('RefreshToken', refreshTokenSchema)
