import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * A person's credential for THIS master (FR-20.40, plan step P1-5): a till PIN of at least six
 * digits, or a local password for an outage. It leaves the node only as a PIN set here,
 * sealed to lgrai.app (B39, `upAt` below).
 *
 * ⚠ What this is NOT:
 * - not an Identity field: an Identity travels in every backup bundle of the person's orgs
 *   (`backup-bundle.service.ts#PEOPLE_MODEL`), and FR-20.21 says no backup holds a local
 *   credential. With no `orgId`, `tenantCollections()` never bundles this collection;
 * - not tenant data: no `tenantPlugin`. A person has one PIN per master, whatever orgs it homes;
 * - not a lockout: `failures` and `nextAttemptAt` slow guessing down and never stop it (trap 32:
 *   a PIN that locks lets anyone at a till lock every operator out for the length of an outage).
 *
 * `tvAtSet` is the person's `tokenVersion` when it was set. A later bump (a password change, a
 * sign-out everywhere) invalidates it, so the next sign-in must use the password.
 *
 * `source: 'lgrai'` (FR-20.40, plan step P2-4c): the person set it on lgrai.app, for `forOrgId`,
 * and the credential feed delivered it; that feed may also take it away. A row without a source was
 * set on this master, and the feed never removes one.
 *
 * ⚠ `forOrgId`, never `orgId`: a model with an `orgId` path is org data to the backup bundle
 * (`tenantCollections()`), and FR-20.21 says no backup holds a local credential.
 *
 * `upAt` (B39, FR-20.40): a PIN set HERE goes up to lgrai.app, sealed to lgrai.app's seal key, so that a
 * replacement server receives it (`onprem-credentials.service.ts#credentialUpPass`). `upAt` is the `setAt` lgrai.app
 * answered for, taken or refused for good (`upRefused`, its code); a PIN whose `upAt` is not its `setAt` goes up at the
 * next round, a PIN set before B39 included. Once lgrai.app delivers it back, it is `source: 'lgrai'` like any other.
 *
 * ⚠ `removedAt` (B39 mend 3): a PIN removed on a linked server stays a TOMBSTONE until lgrai.app has answered its removal,
 * so that the credential feed's write cannot bring it back (its filter refuses a PIN at or before `holdUntil`). Every
 * reader of a PIN asks `removedAt: { $exists: false }`: a tombstone has no verifier and signs nobody in.
 */
export type LocalCredentialKind = 'pin' | 'password'

export interface ILocalCredential extends Document {
  identityId: Types.ObjectId
  kind: LocalCredentialKind
  /** argon2id (`Bun.password.hash`). */
  verifier: string
  tvAtSet: number
  failures: number
  nextAttemptAt?: Date
  setAt: Date
  source?: 'lgrai'
  /** The org it was set for on lgrai.app (`source: 'lgrai'` only). */
  forOrgId?: Types.ObjectId
  /** B39: the `setAt` of the PIN set here that lgrai.app answered for (took, or refused for good). */
  upAt?: Date
  /** B39: why lgrai.app refused it for good, when it did. */
  upRefused?: string
  /**
   * B39 mend 3: a PIN removed HERE whose removal has not been answered by lgrai.app yet: the row stays as a tombstone (no
   * verifier, nothing signs in with it), `setAt` the removed PIN's, `removedAt` when it was removed (this server's clock).
   */
  removedAt?: Date
  /** B39 mend 3: the latest `setAt` a PIN lgrai.app delivers may have and still be one this removal takes away. */
  holdUntil?: Date
}

const localCredentialSchema = new Schema<ILocalCredential>(
  {
    identityId: { type: Schema.Types.ObjectId, ref: 'Identity', required: true },
    kind: { type: String, required: true, enum: ['pin', 'password'] },
    // A tombstone (mend 3) has none.
    verifier: { type: String, required(this: { removedAt?: Date }) { return !this.removedAt }, select: false },
    tvAtSet: { type: Number, required: true, default: 0 },
    failures: { type: Number, required: true, default: 0 },
    nextAttemptAt: Date,
    setAt: { type: Date, required: true, default: Date.now },
    source: { type: String, enum: ['lgrai'] },
    forOrgId: { type: Schema.Types.ObjectId, ref: 'Org' },
    upAt: Date,
    upRefused: String,
    removedAt: Date,
    holdUntil: Date,
  },
  { collection: 'local_credentials' },
)

localCredentialSchema.index({ identityId: 1, kind: 1 }, { unique: true })

replicate(localCredentialSchema, { class: 'N' })

export const LocalCredential = model<ILocalCredential>('LocalCredential', localCredentialSchema)
