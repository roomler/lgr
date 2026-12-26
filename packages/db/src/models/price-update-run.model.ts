import { Schema, model, type Types } from 'mongoose'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { replicate } from '../replication/declare.js'

/**
 * #1231 — one run of Update Prices (`services/biz/price-update-run.service.ts`): the record its `Idempotency-Key` lives
 * on, as `hot-path-key.ts` puts a key on the document its request creates, never in a side table.
 *
 * - **Applied once.** `clientKey` is unique per org: the same key again is this run, answered with its outcome once it
 *   is done, 409 while a request holds it, 422 under another body (`requestHash`).
 * - **Resumed, never started over.** A run takes its articles in id order, a batch at a time, and each batch commits in
 *   one transaction with its prices, their audit entries and `cursor` (the batch's last id) and counts here. A request
 *   that died leaves the run with its lease lapsing; the same key then goes on after `cursor`.
 * - `holder` names the request working on it: every batch's commit names its holder, so a request whose lease lapsed
 *   under it, and whose run another took over, writes nothing more.
 *
 * The org's data, as a posting job is: it moves with the org (a bundle, a move) beside the prices it changed, so a
 * retry on the org's new home still finds the run.
 */
export interface IPriceUpdateRun {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  /** The request's `Idempotency-Key`. */
  clientKey: string
  /** What the key was first sent with (`hot-path-key#requestHash`). */
  requestHash: string
  /** Who confirmed the run. */
  userId: Types.ObjectId
  /** The prices it changes, each by its percentage. */
  prices: Array<{ key: string; percent: number }>
  /** Every audit entry of the run carries it, whichever request wrote the entry. */
  correlationId: string
  /** The last article of the last batch committed: the run goes on after it. Absent before the first batch. */
  cursor?: Types.ObjectId
  /** The articles of the run: those it covered and those still ahead of it. */
  matched: number
  /** The articles its committed batches covered, changed or not. */
  processed: number
  productsUpdated: number
  pricesAdjusted: number
  /** Articles saved by someone else while a batch wrote, twice in a row: left as they are. */
  skipped: number
  /** The request working on it, while it holds the lease. */
  holder?: string
  leaseUntil?: Date
  completedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const priceUpdateRunSchema = new Schema<IPriceUpdateRun>(
  {
    clientKey: { type: String, required: true, maxlength: 128 },
    requestHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    prices: {
      type: [{ _id: false, key: { type: String, required: true, maxlength: 40 }, percent: { type: Number, required: true } }],
      default: undefined,
    },
    correlationId: { type: String, required: true, maxlength: 64 },
    cursor: Schema.Types.ObjectId,
    matched: { type: Number, required: true, default: 0, min: 0 },
    processed: { type: Number, required: true, default: 0, min: 0 },
    productsUpdated: { type: Number, required: true, default: 0, min: 0 },
    pricesAdjusted: { type: Number, required: true, default: 0, min: 0 },
    skipped: { type: Number, required: true, default: 0, min: 0 },
    holder: { type: String, maxlength: 64 },
    leaseUntil: Date,
    completedAt: Date,
  },
  { timestamps: true, collection: 'priceupdateruns' },
)

priceUpdateRunSchema.plugin(tenantPlugin)
// One run per key: a second request under it, or two at once, is this run (`clientKeyIs` finds it through this index).
priceUpdateRunSchema.index({ orgId: 1, clientKey: 1 }, { unique: true })

replicate(priceUpdateRunSchema, { class: 'R' })

export const PriceUpdateRun = model<IPriceUpdateRun>('PriceUpdateRun', priceUpdateRunSchema)
