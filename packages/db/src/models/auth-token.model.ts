import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * A one-time link sent by email (multi-org sign-in, Phase 4): a password reset, and (B29) the
 * activation of a person who registered through a server's invitation and has no membership yet. B40
 * (mend 4): the one-time confirmation of a member's invitation, a short code mailed to the invited address at
 * the moment the person accepts it (`identity/member-confirmation.service.ts`). #1426: the code a person's change of their
 * own address mails to the NEW address (`identity/address-change.service.ts`). #1444: the code a person with no password
 * proves their address with before they set an on-prem credential (`identity/onprem-code.service.ts`).
 *
 * Global like `Identity` (no `tenantPlugin`, no `orgId`): it belongs to a person, not an org.
 *
 * ⚠ Only the SHA-256 of the token is stored (of a `member_confirmation` code, short as it is, its HMAC under a key
 * derived from the server's secret). The token itself exists in the email and nowhere
 * else, so a database read (a backup, an ops script, a leak) yields nothing that resets anyone's
 * password. Redemption is a conditional `findOneAndUpdate` on `usedAt: null` (the `OAuthHandoff`
 * pattern), so two simultaneous redeems of one link cannot both succeed.
 */
export type AuthTokenPurpose = 'password_reset' | 'identity_activation' | 'member_confirmation' | 'email_change' | 'onprem_credential'

export interface IAuthToken extends Document {
  _id: Types.ObjectId
  purpose: AuthTokenPurpose
  identityId: Types.ObjectId
  /** SHA-256 (hex) of the token in the link. */
  tokenHash: string
  expiresAt: Date
  /**
   * The address the link or code was mailed to, normalised, recorded when it is made. A reset or an activation proves
   * the person's address only while it is still this one, and a change of the person's address ends their open tokens.
   */
  email?: string
  /**
   * #1426, `email_change` only: the person's address when the change was asked (`email` is the new one). The code proves
   * the new address only while the person still holds this one, and the notice of the change goes to it.
   */
  fromEmail?: string
  /**
   * #1430 (mend 1), `email_change` only. `tv`: the `tokenVersion` of the session that asked; the confirmation needs its
   * own session's version, this and the person's to be one (F3). ⚠ A version, not a session: any session of the person
   * at that version confirms (mend 2, N1). `oldCodeHash`: the HMAC of the code mailed to the current address, which the
   * confirmation needs as well (F4); every request has one since mend 2, and a token without it moves nothing.
   * #1444: an `onprem_credential` keeps `tv` too, the person's version when it was mailed; a move of it ends the code.
   */
  tv?: number
  oldCodeHash?: string
  /** B40, `member_confirmation` only: the invitation it confirms, and the membership that invitation named then. */
  inviteId?: Types.ObjectId
  proposalId?: Types.ObjectId
  /**
   * How many wrong codes were tried against it (at most five): B40, a `member_confirmation`; #1411 (mend 2), an
   * `identity_activation`, which is spent at the fifth (`auth.service.ts#activatePerson`); #1426, an `email_change`; #1444,
   * an `onprem_credential`.
   */
  attempts?: number
  /**
   * #1444 (mend 1), `onprem_credential` only: what the code sets, `<orgId>|<kind>`, which its mail names. A code is
   * redeemed only for that. ⚠ Not `orgId`: this model is a person's, not an org's (`replicate` class G).
   */
  onpremFor?: string
  /** B40 (mend 5), `member_confirmation` only: its place among the invitation's codes; only the newest is tried. */
  seq?: number
  /** Set when the link is used. Single use is enforced against this, not against deletion. */
  usedAt?: Date | null
  createdAt: Date
  updatedAt: Date
}

const authTokenSchema = new Schema<IAuthToken>(
  {
    purpose: { type: String, enum: ['password_reset', 'identity_activation', 'member_confirmation', 'email_change', 'onprem_credential'], required: true },
    identityId: { type: Schema.Types.ObjectId, ref: 'Identity', required: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    email: { type: String },
    fromEmail: { type: String },
    tv: { type: Number },
    oldCodeHash: { type: String },
    inviteId: { type: Schema.Types.ObjectId, ref: 'Invite' },
    proposalId: { type: Schema.Types.ObjectId },
    attempts: { type: Number },
    onpremFor: { type: String },
    seq: { type: Number },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'auth_tokens' },
)

// The TTL reaper keeps the collection small; it is NOT the expiry check (it runs about once a
// minute), which the redeem makes itself by comparing `expiresAt`.
authTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
authTokenSchema.index({ identityId: 1, purpose: 1, createdAt: -1 })

replicate(authTokenSchema, { class: 'G' })

export const AuthToken = model<IAuthToken>('AuthToken', authTokenSchema)
