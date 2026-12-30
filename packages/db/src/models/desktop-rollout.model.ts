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
 * - **One turn per org, whatever its version** (B56 mend 2, F1): a turn is kept on the record of the version it is of,
 *   and at most one record of an org keeps one (the unique `one_turn_per_org` over the records whose `turn.name` is set). A
 *   turn read free (taken back, a legacy hold run out) is cleared from its record before another record takes one, so
 *   a version that changes mid-rollout never opens a second turn beside the first.
 * - **Only the org's home writes it**: `tenantPlugin`'s write guard refuses a write off the home. It is node state of
 *   the hub the tills talk to, as a till's presence is: class N, and left out of bundles (operational).
 * - **Every process reads it**: the refusal at the device's turn and at the doors, and the gate's answer, read the yes
 *   it keeps (`turn.refusing`, `yeses`), never a process's memory alone.
 * - ⚠ **Class N** (B56 mend 3, F6): it does not move with the org. After an org moves home, its `stopped` rollouts and
 *   its `silentRefused` entries stay on the home it left, and the new home starts with none.
 */

/**
 * #1434 mend 2: `failed` is a verdict that failed taken, its way back not yet confirmed (nothing refused); `going_back`
 * is the way back's yes at its own second question (its printing refused, as an install's) until `started` under the
 * version gone back to.
 */
export type TurnStep = 'asked' | 'confirmed' | 'installing' | 'started' | 'failed' | 'going_back'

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
  /** FR-20.128: its till said that its check under the version is under way (`updateTrial`): the hold waits for that check. */
  checking?: boolean
  /** The version the till goes back to, after a verdict that failed (it keeps the turn until `started` under it). */
  backTo?: string
  /**
   * B56 mend 3 (F4): a way back counts as an install, so at `going_back` the gate's 15 minutes and the holder's silence
   * run from here, never from the install it goes back from. #1434 mend 2: the way back's yes at its own second
   * question (the verdict `failed` is `failedAt`).
   */
  wayBackAt?: Date
  /** FR-20.128: at `going_back`, the first report of another version by a shell that says no word of its turn (`till-turn-went-back.service.ts`). */
  backSeenAt?: Date
  /** #1434 mend 2: when the verdict that failed was taken: at `failed` the gate and the silence run from here. */
  failedAt?: Date
  /**
   * B56 mend 3 (F2): the version the till ran when it took the turn, the one it installs from. A holder heard from on it
   * within 90 seconds is not silent.
   */
  from?: string
  /** B56 mend 3 (F1): the name of the confirm that wrote `confirmed`, so that only that confirm ends it. */
  confirmId?: string
  /**
   * B56 mend 3 (F1): the confirm that wrote `confirmed` found its budget unspent after the write, so every part of the
   * yes was alive when the record kept it: the yes is said, and only now. A confirm repeated answers yes only then.
   */
  sealed?: boolean
  /** #1540: the shell's number of the second question this yes answered; absent of a shell that numbers none. */
  seq?: number
  /**
   * #1425 (item 3): the parts of a yes being asked for, one per confirm, written BEFORE any process is asked for its
   * part, and read at every process's door and device turn (`deviceRefusedBy`, `tillRefusedBy`). A device that no
   * process holds when the confirm looks is refused so wherever its bridge comes back in the confirm's seconds. Each
   * ends by itself at `until` (a part's life), with the turn, or when the write that keeps the yes takes it out.
   */
  parts?: IRolloutPart[]
  /** FR-20.128: a turn to go BACK in, that somebody asked (`till-turn-back.service.ts`); `backTo` says to what. */
  back?: IRolloutBack
}

/** FR-20.128 (B57, step 3): who asked a way back: a person at the till, an administrator (`backAsks`), or the till's own failed check. */
export type BackBy = 'person' | 'admin' | 'check'
/** `id`: the shell's own of a person's press, the administrator's ask's, or the check's. */
export interface IRolloutBack {
  id: string
  by: BackBy
  /** The till's own turn was at `started`, its check not failed: `give_back` returns it there, and its check still counts. */
  inCheck?: boolean
}

/** FR-20.128 (section 7): a way back whose installer did not start, or ended without replacing the version; the newest of each till. `over`: *Release again*, so the page shows it no more. */
export interface IRolloutBackNotMade { desktopId: Types.ObjectId; turn: string; at: Date; reason?: string; to?: string; over?: Date }

/** FR-20.128: a person's press at a till, as the hub first heard it. */
export interface IRolloutPress { id: string; desktopId: Types.ObjectId; at: Date }

/**
 * FR-20.128 (B57, step 3): an administrator's ask to send a till back from this version, kept and said to its shell until it
 * is acknowledged (`takenAt`), and over once the till reports another version (row 92).
 */
export interface IRolloutBackAsk {
  id: string
  desktopId: Types.ObjectId
  userId?: string
  /** The administrator's name, as the page shows it. */
  who?: string
  reason: string
  at: Date
  takenAt?: Date
  endedAt?: Date
  /**
   * `back`: it reports an older version; `moved`: a newer one; `other_version`, `cannot`: the shell's own answer, or a way
   * back it could not make; `withdrawn`: by an administrator (`endedBy`); `released`: by *Release again*.
   */
  ended?: 'back' | 'moved' | 'other_version' | 'cannot' | 'withdrawn' | 'released'
  endedBy?: string
  /** `withdrawn`, `released`: when its shell said that it dropped the ask. Until then a shell that took it is told. */
  droppedAt?: Date
  /** `cannot`: why, in the shell's word. */
  why?: string
}

/** #1425: one confirm's part of a yes, kept in the record while it asks the processes for theirs. */
export interface IRolloutPart {
  /** The confirm's own name for its parts (`turn.confirmId` once kept). */
  name: string
  deviceIds: string[]
  /** It refuses nothing after this, by the hub's clock: a part's life (`fiscal/device-turn.ts#YES_PART_MS`). */
  until: Date
}

/** A yes that names no turn (a per-machine till, B59; a page that holds a port, B62): it refuses and holds the gate. */
export interface IRolloutYes {
  name: string
  desktopId?: Types.ObjectId
  deviceIds: string[]
  at: Date
  /** It ends here by itself. */
  until: Date
  /** The shell's number of the question it answers: a copy of an earlier one ends nothing (row 90). */
  seq?: number
}

/**
 * A till gone on without (*Go on without it*) while its printing was refused (B56 mend 2, N3, row 41): its devices,
 * and requests by its token, stay refused until that till speaks again, a `started`, its turn given back or a verdict
 * naming this turn. Only the turn passes on.
 */
export interface IRolloutSilent {
  name: string
  desktopId: Types.ObjectId
  deviceIds: string[]
  at: Date
  /** #1540: a yes taken back, under which no installer ran: the till's own next ask frees it too. */
  takenBack?: boolean
  /** #1540, of one taken back: its yes's number and time: a copy of an ask older than that yes frees nothing. */
  seq?: number
  yesAt?: Date
}

/** #1541: a till with a device whose `installing` was acknowledged; `ran`: it said a word under the version. */
export interface IRolloutTook {
  desktopId: Types.ObjectId
  turn: string
  at: Date
  ran?: boolean
}

/** #1476: how a printer was proven under a version, and where. */
export interface IRolloutPrinterProof {
  by: 'shell' | 'device_status'
  /** The till whose verdict, or whose device's answer, proved it. */
  desktopId: Types.ObjectId
  /** `device_status`: the device that answered. */
  deviceId?: string
  /** `shell`: the turn whose verdict said so. */
  turn?: string
  /** By the hub's clock. */
  at: Date
}

export interface IRolloutTill {
  desktopId: Types.ObjectId
  turn?: string
  at: Date
  reason?: string
}

/**
 * #1488: a crash loop of this version that a till said, kept so that one crash loop stops the rollout once. `at`: the
 * moment its report names, by the till's clock; unset while only its `verdict: back` said it, or a report with no usable
 * moment. `turn`: the turn (or legacy hold) the till held when it was said; unset for a till that held none.
 */
export interface IRolloutCrash {
  desktopId: Types.ObjectId
  at?: Date
  turn?: string
}

/** FR-20.128 (B57): one check's answer; `reason`: the design page's word, or one this hub does not know, kept as text. */
export interface IRolloutCheckResult { result: 'passed' | 'failed' | 'not_made'; reason?: string }

/** FR-20.128 (B57): the last check a till said after its update to this version (`updateCheck`, `till-turn-check.service.ts`). */
export interface IRolloutCheck {
  desktopId: Types.ObjectId
  /** The shell's own id of this saying: the same one said again does nothing. */
  id: string
  /** The turn it names; absent where a shell from before the turn installed the version. */
  turn?: string
  from?: string
  /** The shell's time of the verdict, as it said it. */
  said?: string
  /** By the hub's clock. */
  at: Date
  outcome: 'proven' | 'back' | 'printer_owed' | 'held'
  page: IRolloutCheckResult
  bridge: IRolloutCheckResult
  printer: IRolloutCheckResult
  devices?: Array<{ id: string; bridge: IRolloutCheckResult; printer: IRolloutCheckResult }>
  /** An admin went on without this till at its `held`: it holds the rollout, and the next till with a device, no more. */
  goneOn?: boolean
  /** FR-20.128: `back`, and that way back could not be made: this check gives no turn again by itself. */
  notMade?: boolean
}

export interface IDesktopRollout extends Document {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  version: string
  state: 'open' | 'stopped'
  stoppedAt?: Date
  /** `failure`: a till's verdict, or its report that the version crash-loops (#1488); `admin`: *Stop*; `back`: a way back asked (FR-20.128). */
  stoppedBy?: 'failure' | 'admin' | 'back'
  stopReason?: string
  /** `back`: the till that goes back, and the administrator who asked it. */
  stoppedTill?: Types.ObjectId
  stoppedWho?: string
  /** FR-20.128: the administrators' asks to go back from this version, the newest of each till. */
  backAsks?: IRolloutBackAsk[]
  /** FR-20.128: the presses at the tills heard, so that one press stops the rollout once, and the page says where and when. */
  backPresses?: IRolloutPress[]
  /** FR-20.128: the ways back that could not be made, until the till runs another version or *Release again*. */
  backNotMade?: IRolloutBackNotMade[]
  /** The admin's first till: the others wait until it has passed, or *Go on without it*. */
  firstTillId?: Types.ObjectId
  turn?: IRolloutTurn | null
  yeses: IRolloutYes[]
  passed: IRolloutTill[]
  failed: IRolloutTill[]
  /** #1488: the crash loops of this version heard, the newest of each till (`till-turn-crashes.ts`); kept through *Release again*. */
  crashes: IRolloutCrash[]
  /** FR-20.128: each till's last check after its update to this version, one a till. */
  checks?: IRolloutCheck[]
  /** Tills an admin went on without (*Go on without it*): no longer waited for. */
  skipped: IRolloutTill[]
  /** Of those, the ones whose printing was refused: refused still, until each speaks again (row 41). */
  silentRefused: IRolloutSilent[]
  /** Tills that asked and were told to wait: the hub tells them at once when the turn is free. */
  /** `back`: it waits to go BACK; one that asks no more has given it up (`till-turn-page.service.ts#stillWaits`). */
  waiting: Array<{ desktopId: Types.ObjectId; since: Date; reason: string; back?: boolean }>
  /** Verdicts of earlier turns, kept under the version they name (row 90). */
  verdicts: Array<{ desktopId: Types.ObjectId; turn: string; verdict: string; at: Date }>
  /**
   * A printer has answered under this version somewhere in the shop, on a proof that COUNTS (#1476 mend 3): a
   * `device_status` proof sets it only once its till is in `passed` (kept false at `started`; the till's pass sets it),
   * so an API from before #1476 that reads it raw never says more than counts. #1476 mend 2: the hub reads it only
   * through `till-turn.service.ts#printerProven`: a `device_status` proof counts only while its till is in `passed`.
   */
  printerAnswered: boolean
  /**
   * #1476: what proved it, and on which till. `shell`: a verdict `passed` with `printerAnswered: true` (B57's check, the
   * stronger proof, which takes the place of the other). `device_status`: a command the till's device answered, healthy,
   * through that till's own bridge, once that till passed this version, or said `started` under it, and while its row
   * runs it (`till-turn-proof.service.ts#provePrinterByDevice`). Unset while no printer answered, and on a record from before.
   */
  printerProof?: IRolloutPrinterProof | null
  /** A till with a fiscal device has taken this version. */
  deviceTillTook: boolean
  /** #1541: the tills with a device that began to install it, each until it says nothing was installed. */
  deviceTook?: IRolloutTook[]
  /**
   * #1672: the turns of `deviceTook` when *Release again* was last pressed: each counts since then only while its till may
   * still run the version (`till-turn-shut.ts#tookBefore`). Unset: never released since the hub keeps it.
   */
  tookBeforeRelease?: string[]
  /** #1672: the tills that were in `failed` at a *Release again*: their shells take the version by themselves no more. */
  failedBeforeRelease?: Types.ObjectId[]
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
    step: { type: String, enum: ['asked', 'confirmed', 'installing', 'started', 'failed', 'going_back'], required: true },
    lastWordAt: { type: Date, required: true },
    confirmedAt: Date,
    installingAt: Date,
    startedAt: Date,
    refusing: { type: Boolean, default: false },
    deviceIds: { type: [String], default: [] },
    atStart: Boolean,
    legacy: Boolean,
    legacyUntil: Date,
    checking: Boolean,
    backTo: String,
    wayBackAt: Date,
    backSeenAt: Date,
    failedAt: Date,
    from: String,
    confirmId: String,
    sealed: Boolean,
    seq: Number,
    parts: {
      type: [new Schema<IRolloutPart>({ name: { type: String, required: true }, deviceIds: { type: [String], default: [] }, until: { type: Date, required: true } }, { _id: false })],
      default: undefined,
    },
    back: { type: new Schema<IRolloutBack>({ id: { type: String, required: true }, by: { type: String, enum: ['person', 'admin', 'check'], required: true }, inCheck: Boolean }, { _id: false }), default: undefined },
  },
  { _id: false },
)

const backAskSchema = new Schema<IRolloutBackAsk>(
  {
    id: { type: String, required: true },
    desktopId: { type: Schema.Types.ObjectId, required: true },
    userId: String,
    who: String,
    reason: { type: String, required: true },
    at: { type: Date, required: true },
    takenAt: Date,
    endedAt: Date,
    ended: { type: String, enum: ['back', 'moved', 'other_version', 'cannot', 'withdrawn', 'released'] },
    endedBy: String,
    droppedAt: Date,
    why: String,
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
    seq: Number,
  },
  { _id: false },
)

const tookSchema = new Schema<IRolloutTook>(
  { desktopId: { type: Schema.Types.ObjectId, required: true }, turn: { type: String, required: true }, at: { type: Date, required: true }, ran: Boolean },
  { _id: false },
)

const silentSchema = new Schema<IRolloutSilent>(
  {
    name: { type: String, required: true },
    desktopId: { type: Schema.Types.ObjectId, required: true },
    deviceIds: { type: [String], default: [] },
    at: { type: Date, required: true },
    takenBack: Boolean,
    seq: Number,
    yesAt: Date,
  },
  { _id: false },
)

const checkResult = { type: new Schema<IRolloutCheckResult>({ result: { type: String, enum: ['passed', 'failed', 'not_made'], required: true }, reason: String }, { _id: false }), required: true }
const checkSchema = new Schema<IRolloutCheck>(
  {
    desktopId: { type: Schema.Types.ObjectId, required: true },
    id: { type: String, required: true },
    turn: String,
    from: String,
    said: String,
    at: { type: Date, required: true },
    outcome: { type: String, enum: ['proven', 'back', 'printer_owed', 'held'], required: true },
    page: checkResult,
    bridge: checkResult,
    printer: checkResult,
    devices: { type: [new Schema({ id: { type: String, required: true }, bridge: checkResult, printer: checkResult }, { _id: false })], default: undefined },
    goneOn: Boolean,
    notMade: Boolean,
  },
  { _id: false },
)

const desktopRolloutSchema = new Schema<IDesktopRollout>(
  {
    version: { type: String, required: true },
    state: { type: String, enum: ['open', 'stopped'], default: 'open' },
    stoppedAt: Date,
    stoppedBy: { type: String, enum: ['failure', 'admin', 'back'] },
    stopReason: String,
    stoppedTill: Schema.Types.ObjectId,
    stoppedWho: String,
    backAsks: { type: [backAskSchema], default: undefined },
    backPresses: {
      type: [new Schema<IRolloutPress>({ id: { type: String, required: true }, desktopId: { type: Schema.Types.ObjectId, required: true }, at: { type: Date, required: true } }, { _id: false })],
      default: undefined,
    },
    backNotMade: {
      type: [new Schema<IRolloutBackNotMade>({ desktopId: { type: Schema.Types.ObjectId, required: true }, turn: { type: String, required: true }, at: { type: Date, required: true }, reason: String, to: String, over: Date }, { _id: false })],
      default: undefined,
    },
    firstTillId: Schema.Types.ObjectId,
    turn: { type: turnSchema, default: null },
    yeses: { type: [yesSchema], default: [] },
    passed: { type: [tillSchema], default: [] },
    failed: { type: [tillSchema], default: [] },
    crashes: {
      type: [new Schema<IRolloutCrash>({ desktopId: { type: Schema.Types.ObjectId, required: true }, at: Date, turn: String }, { _id: false })],
      default: [],
    },
    checks: { type: [checkSchema], default: undefined },
    skipped: { type: [tillSchema], default: [] },
    silentRefused: { type: [silentSchema], default: [] },
    waiting: {
      type: [new Schema({ desktopId: { type: Schema.Types.ObjectId, required: true }, since: { type: Date, required: true }, reason: String, back: Boolean }, { _id: false })],
      default: [],
    },
    verdicts: {
      type: [new Schema({ desktopId: { type: Schema.Types.ObjectId, required: true }, turn: String, verdict: String, at: Date }, { _id: false })],
      default: [],
    },
    printerAnswered: { type: Boolean, default: false },
    printerProof: {
      type: new Schema<IRolloutPrinterProof>(
        {
          by: { type: String, enum: ['shell', 'device_status'], required: true },
          desktopId: { type: Schema.Types.ObjectId, required: true },
          deviceId: String,
          turn: String,
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    deviceTillTook: { type: Boolean, default: false },
    deviceTook: { type: [tookSchema], default: undefined },
    tookBeforeRelease: { type: [String], default: undefined },
    failedBeforeRelease: { type: [Schema.Types.ObjectId], default: undefined },
    rev: { type: Number, default: 0 },
  },
  { timestamps: true },
)

desktopRolloutSchema.plugin(tenantPlugin)
/** One record per org and version: two tills asking at once create one (row 47). */
desktopRolloutSchema.index({ orgId: 1, version: 1 }, { unique: true })
/**
 * B56 mend 2 (F1): one turn per org, whatever its version. Only a record that keeps a turn is held by it (a record
 * whose turn is null has no `turn.name`), so of two tills that take a turn of two versions at once, one wins.
 * ⚠ Keyed `orgId: -1`: `tenantPlugin` already declares the plain `orgId: 1`, and a second index on the same key
 * clashes on its name and is reported a duplicate; the direction changes nothing for a unique key of one field.
 */
desktopRolloutSchema.index({ orgId: -1 }, { name: 'one_turn_per_org', unique: true, partialFilterExpression: { 'turn.name': { $exists: true } } })
/** The refusal at the device's turn, by the device alone (`api/lib/till-turn.ts`). */
desktopRolloutSchema.index({ 'turn.deviceIds': 1 })
desktopRolloutSchema.index({ 'yeses.deviceIds': 1 })
desktopRolloutSchema.index({ 'silentRefused.deviceIds': 1 })
desktopRolloutSchema.index({ 'turn.parts.deviceIds': 1 })

replicate(desktopRolloutSchema, { class: 'N' })

export const DesktopRollout = model<IDesktopRollout>('DesktopRollout', desktopRolloutSchema)
