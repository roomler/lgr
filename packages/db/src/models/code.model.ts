import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

export type CodeType = 'user_activation'

/**
 * A membership's activation link (S-06). #1411 (mend 3): a one-time code is a credential, so only its SHA-256 is stored
 * (`tokenHash`, as `AuthToken`), and the collection is in no backup bundle (`backup-bundle.service.ts`,
 * `OPERATIONAL_COLLECTIONS`): an org's administrator who downloads the org's backup reads no code that activates a
 * member, and a restore brings none back. The code itself exists in the mail alone.
 */
export interface ICode extends Document {
  _id: Types.ObjectId
  userId: Types.ObjectId
  orgId: Types.ObjectId
  /** #1411 (mend 3): the SHA-256 (hex) of the code in the mailed link, never the code (`code.dao.ts#hashActivationCode`). */
  tokenHash: string
  type: CodeType
  validTo: Date
  /**
   * The address the activation link was mailed to, normalised, recorded when it is made (B40, mend 4). Opening the
   * link proves the person's address only while it is still this one.
   */
  email?: string
  createdAt: Date
  updatedAt: Date
}

const codeSchema = new Schema<ICode>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    tokenHash: { type: String, required: true },
    type: { type: String, enum: ['user_activation'], required: true },
    validTo: { type: Date, required: true },
    email: { type: String },
  },
  { timestamps: true },
)

codeSchema.index({ userId: 1, type: 1 })
codeSchema.index({ validTo: 1 }, { expireAfterSeconds: 3600 })

replicate(codeSchema, { class: 'N' })

export const Code = model<ICode>('Code', codeSchema)
