import { Schema, model, type Document, type Types } from 'mongoose'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { replicate } from '../replication/declare.js'

/**
 * #1287, "The turn" (FR-20 B56, `docs/architecture/updates-without-a-gap.md`, "One till at a time"): the rollout of one
 * desktop version in one org, the shop. Who holds the turn and since when, the step the holder is at, which tills
 * passed and which failed, the yes that refuses the holder's printing, and the admin's word (the first till, a stop).
 *
 * - **One record per org and version** (the unique `{orgId, version}`): the turn is a compare-and-set on `rev`, so of
 *   two tills that ask at the same instant one wins (row 47).
 * - **Only the org's home writes it**: `tenantPlugin`'s write guard refuses a write off the home. It is node state of
 *   the hub the tills talk to, as a till's presence is: class N, and left out of bundles (operational).
 * - **Every process reads it**: the refusal at the device's turn and at the doors, and the gate's answer, read the yes
 *   it keeps (`turn.refusing`, `yeses`), never a process's memory alone.
 */

export type TurnStep = 'asked' | 'confirmed' | 'installing' | 'started' | 'going_back'

export interface IRolloutTurn {
  /** The turn's name: every word of the holder carries it (row 90). */
  name: string
  desktopId: Types.ObjectId
  /** When the turn was given. */
  since: Date
  step: TurnStep
  /** The holder's last word the hub took: the 2 minutes of the take-back run from it. */
  lastWordAt: Date
  /** The yes at the second question: the till's printing is refused from it. */
  confirmedAt?: Date
  /** When the hub acknowledged `installing`: the turn is no longer taken back, and the gate's 15 minutes run from it. */
  installingAt?: Date
  startedAt?: Date
  /** Whether its printing is refused now: from the yes at the second question until `started`, or the turn's end. */
  refusing: boolean
  /** The fiscal devices the till carries, refused while `refusing`. */
  deviceIds: string[]
  /** Asked at the shell's start, before its window opened: no second question. */
  atStart?: boolean
  /** A shell from before the turn, given the turn by its manifest request (the manifest route orders it). */
  legacy?: boolean
  /** A legacy turn ends here unless the till reports the version: its last manifest answered with it, plus 20 minutes. */
  legacyUntil?: Date
  /** Under the version, a legacy shell's till reported it (`started`): it passes after 5 minutes connected. */
  reportedSeq?: boolean
  /** The version the till goes back to, after a verdict that failed (it keeps the turn until `started` under it). */
  backTo?: string
}

/** A yes that names no turn (a per-machine till, B59; a page that holds a port, B62): it refuses and holds the gate. */
export interface IRolloutYes {
  name: string
  desktopId?: Types.ObjectId
  deviceIds: string[]
  at: Date
  /** It ends here by itself. */
  until: Date
}

export interface IRolloutTill {
  desktopId: Types.ObjectId
  turn?: string
  at: Date
  reason?: string
}

export interface IDesktopRollout extends Document {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  version: string
  state: 'open' | 'stopped'
  stoppedAt?: Date
  /** `failure`: a till's verdict; `admin`: *Stop*. */
  stoppedBy?: 'failure' | 'admin'
  stopReason?: string
  /** The admin's first till: the others wait until it has passed, or *Go on without it*. */
  firstTillId?: Types.ObjectId
  turn?: IRolloutTurn | null
  yeses: IRolloutYes[]
  passed: IRolloutTill[]
  failed: IRolloutTill[]
  /** Tills an admin went on without (*Go on without it*): no longer waited for. */
  skipped: IRolloutTill[]
  /** Tills that asked and were told to wait: the hub tells them at once when the turn is free. */
  waiting: Array<{ desktopId: Types.ObjectId; since: Date; reason: string }>
  /** Verdicts of earlier turns, kept under the version they name (row 90). */
  verdicts: Array<{ desktopId: Types.ObjectId; turn: string; verdict: string; at: Date }>
  /** A printer has answered under this version somewhere in the shop. */
  printerAnswered: boolean
  /** A till with a fiscal device has taken this version. */
  deviceTillTook: boolean
  rev: number
  createdAt: Date
  updatedAt: Date
}

const tillSchema = new Schema<IRolloutTill>(
  { desktopId: { type: Schema.Types.ObjectId, required: true }, turn: String, at: { type: Date, required: true }, reason: String },
  { _id: false },
)

const turnSchema = new Schema<IRolloutTurn>(
  {
    name: { type: String, required: true },
    desktopId: { type: Schema.Types.ObjectId, required: true },
    since: { type: Date, required: true },
    step: { type: String, enum: ['asked', 'confirmed', 'installing', 'started', 'going_back'], required: true },
    lastWordAt: { type: Date, required: true },
    confirmedAt: Date,
    installingAt: Date,
    startedAt: Date,
    refusing: { type: Boolean, default: false },
    deviceIds: { type: [String], default: [] },
    atStart: Boolean,
    legacy: Boolean,
    legacyUntil: Date,
    reportedSeq: Boolean,
    backTo: String,
  },
  { _id: false },
)

const yesSchema = new Schema<IRolloutYes>(
  {
    name: { type: String, required: true },
    desktopId: Schema.Types.ObjectId,
    deviceIds: { type: [String], default: [] },
    at: { type: Date, required: true },
    until: { type: Date, required: true },
  },
  { _id: false },
)

const desktopRolloutSchema = new Schema<IDesktopRollout>(
  {
    version: { type: String, required: true },
    state: { type: String, enum: ['open', 'stopped'], default: 'open' },
    stoppedAt: Date,
    stoppedBy: { type: String, enum: ['failure', 'admin'] },
    stopReason: String,
    firstTillId: Schema.Types.ObjectId,
    turn: { type: turnSchema, default: null },
    yeses: { type: [yesSchema], default: [] },
    passed: { type: [tillSchema], default: [] },
    failed: { type: [tillSchema], default: [] },
    skipped: { type: [tillSchema], default: [] },
    waiting: {
      type: [new Schema({ desktopId: { type: Schema.Types.ObjectId, required: true }, since: { type: Date, required: true }, reason: String }, { _id: false })],
      default: [],
    },
    verdicts: {
      type: [new Schema({ desktopId: { type: Schema.Types.ObjectId, required: true }, turn: String, verdict: String, at: Date }, { _id: false })],
      default: [],
    },
    printerAnswered: { type: Boolean, default: false },
    deviceTillTook: { type: Boolean, default: false },
    rev: { type: Number, default: 0 },
  },
  { timestamps: true },
)

desktopRolloutSchema.plugin(tenantPlugin)
/** One record per org and version: two tills asking at once create one (row 47). */
desktopRolloutSchema.index({ orgId: 1, version: 1 }, { unique: true })
/** The refusal at the device's turn, by the device alone (`api/lib/till-turn.ts`). */
desktopRolloutSchema.index({ 'turn.deviceIds': 1 })
desktopRolloutSchema.index({ 'yeses.deviceIds': 1 })

replicate(desktopRolloutSchema, { class: 'N' })

export const DesktopRollout = model<IDesktopRollout>('DesktopRollout', desktopRolloutSchema)
