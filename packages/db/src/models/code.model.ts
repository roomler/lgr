import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

export type CodeType = 'user_activation'

export interface ICode extends Document {
  _id: Types.ObjectId
  userId: Types.ObjectId
  orgId: Types.ObjectId
  token: string
  type: CodeType
  validTo: Date
  /**
   * The address the activation link was mailed to, normalised, recorded when it is made (B40, mend 4). Opening the
   * link proves the person's address only while it is still this one.
   */
  email?: string
  /**
   * #1411: how many wrong codes were tried against this membership's link (`codeDao.recordMiss`). At
   * `ACTIVATION_MISSES_MAX` the code is spent, so a code is never guessed at leisure.
   */
  misses?: number
  createdAt: Date
  updatedAt: Date
}

const codeSchema = new Schema<ICode>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    token: { type: String, required: true },
    type: { type: String, enum: ['user_activation'], required: true },
    validTo: { type: Date, required: true },
    email: { type: String },
    misses: { type: Number },
  },
  { timestamps: true },
)

codeSchema.index({ userId: 1, type: 1 })
codeSchema.index({ validTo: 1 }, { expireAfterSeconds: 3600 })

replicate(codeSchema, { class: 'N' })

export const Code = model<ICode>('Code', codeSchema)
