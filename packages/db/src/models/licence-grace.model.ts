import { Schema, model, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * FR-20.55 (B38, #1107) — global's record of an org's licence on its linked servers, for the grace mail: one row per
 * org, whose `_id` IS the org's id. Global only.
 *
 * - **What was signed** (`plan`, `paidThrough`, `signedAt`): the terms of the licence global last signed for the org
 *   (`licence-issue.service.ts#issueLicences`). A server keeps the licence it holds once the org stops being entitled
 *   (a subscription past due or cancelled, a pilot revoked), and global then signs nothing; this row is how global
 *   still knows the date that server's grace counts from.
 * - **The day's mail** (`mailedDay`, `claim`, `lastMail`): the org-local day the grace mail last went, and the claim of
 *   a mail being sent. ⚠ The `_id` IS the once-a-day lock: the claim is one conditional write on it, so two processes,
 *   or one after a restart, never send a day twice (`grace-mail.service.ts`). The claim names its owner (`by`) and
 *   records each address before it is sent (`sent`, #1447): a takeover sends only to the rest.
 *
 * ⚠ No `orgId` and no `tenantPlugin`: it is global's node state about the org, never the org's data, and it is written
 * while the org's home is a server, which is exactly when it matters. Class `N` (node-local) is what keeps it out of an
 * org's bundles: a move's bundle takes only the classes `R` and `S` (`move-bundle.ts`), which `orgPath: '_id'` would
 * otherwise let name the org's row. (A backup bundle takes the models with an `orgId` path, and has none of it either.)
 */
export interface ILicenceGrace {
  /** The org's id. */
  _id: Types.ObjectId
  plan?: 'enterprise' | 'pilot'
  /** The date the last licence global signed for the org is paid through. */
  paidThrough?: Date
  signedAt?: Date
  /**
   * The org-local day (`YYYY-MM-DD`) the grace mail last went, or was settled without going (no admin, no mail key) or
   * without knowing (`unclear`: the provider never answered, so the mail may have gone and is not resent).
   */
  mailedDay?: string
  /**
   * A mail being sent: its day, and the moment it was claimed or last refreshed (before each send). A claim older than
   * 30 minutes is taken over. `by`: the claim's own id, its owner (absent on a claim from before #1447). `sent`: the
   * addresses recorded, each before its send: a takeover never sends to them again (#1447).
   */
  claim?: { day: string; at: Date; by?: string; sent?: string[] }
  lastMail?: {
    day: string
    at: Date
    status: 'sent' | 'partial' | 'skipped' | 'unclear'
    reason?: string
    daysLeft: number
    locale: string
    /**
     * `httpStatus`: the provider's refusal; `unclear`: no answer (a network error, the timeout); `earlierClaim`: an
     * earlier claim of the day recorded the address, and this one did not send to it (#1447).
     */
    recipients: Array<{ email: string; ok: boolean; error?: string; httpStatus?: number; unclear?: boolean; earlierClaim?: boolean }>
  }
  createdAt?: Date
  updatedAt?: Date
}

const licenceGraceSchema = new Schema<ILicenceGrace>(
  {
    _id: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    plan: { type: String, enum: ['enterprise', 'pilot'] },
    paidThrough: Date,
    signedAt: Date,
    mailedDay: String,
    claim: {
      type: new Schema({ day: { type: String, required: true }, at: { type: Date, required: true }, by: String, sent: { type: [String], default: undefined } }, { _id: false }),
      default: undefined,
    },
    lastMail: {
      type: new Schema(
        {
          day: { type: String, required: true },
          at: { type: Date, required: true },
          status: { type: String, enum: ['sent', 'partial', 'skipped', 'unclear'], required: true },
          reason: String,
          daysLeft: { type: Number, required: true },
          locale: { type: String, required: true },
          recipients: [{ email: { type: String, required: true }, ok: { type: Boolean, required: true }, error: String, httpStatus: Number, unclear: Boolean, earlierClaim: Boolean, _id: false }],
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: true, collection: 'licence_graces' },
)

replicate(licenceGraceSchema, { class: 'N', orgPath: '_id' })

export const LicenceGrace = model<ILicenceGrace>('LicenceGrace', licenceGraceSchema)
