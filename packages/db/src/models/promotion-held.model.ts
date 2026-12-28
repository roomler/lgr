import { Schema, model, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * What lgrai.app's copy of an org held at the moment a promotion made it the home (FR-20.84, #1691): the ids of
 * the kinds the audited import inserts, in parts. A document of the replaced server's export that is in this list
 * and no longer on lgrai.app was deleted here since; one in no list is new from the site. Neither the server's
 * version nor its journal has a say in it.
 *
 * ⚠ Read only when the promotion's `OrgMove.held` is set: the flip sets it, once the list is whole and nothing
 * arrived since. A part without it is of a list that was cut.
 *
 * Global's own (class N), like the export and the import's rows.
 */
export interface IPromotionHeld {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  moveId: Types.ObjectId
  coll: string
  part: number
  /** Documents a person or the till could still remove then: a draft, a sale without a number yet, a contact. */
  open: boolean
  ids: unknown[]
}

const promotionHeldSchema = new Schema<IPromotionHeld>(
  {
    orgId: { type: Schema.Types.ObjectId, required: true },
    moveId: { type: Schema.Types.ObjectId, required: true },
    coll: { type: String, required: true, maxlength: 100 },
    part: { type: Number, required: true, min: 0 },
    open: { type: Boolean, required: true },
    ids: { type: [Schema.Types.Mixed], default: [] },
  },
  { collection: 'promotion_held' },
)
// Not unique: a part written twice says the same thing twice.
promotionHeldSchema.index({ moveId: 1, coll: 1, part: 1 })

replicate(promotionHeldSchema, { class: 'N' })

export const PromotionHeld = model<IPromotionHeld>('PromotionHeld', promotionHeldSchema)
