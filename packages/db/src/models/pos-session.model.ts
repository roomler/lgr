import { Schema, model, type Document, type Types } from 'mongoose'
import { tenantPlugin } from '../plugins/tenant.plugin.js'
import { replicate } from '../replication/declare.js'

export interface IPOSSession extends Document {
  _id: Types.ObjectId
  orgId: Types.ObjectId
  warehouseId: Types.ObjectId
  cashierId: Types.ObjectId
  sessionNumber: string
  openedAt: Date
  closedAt?: Date
  status: string
  openingBalance: number
  /**
   * #473: the opening amount on the fiscal device, as „служебно въведени" (Н-18 чл. 33 ал. 1). Unset where
   * nothing is owed: no amount, no device that takes it, a session from before this existed. `pending` until
   * the device has it. `serviceInBefore`: the device's `ServIn` as an attempt went out, which is what tells
   * later whether one that lost its answer got there (`opening-float.ts`).
   */
  deviceFloat?: {
    state: 'pending' | 'registered'
    deviceNumber?: string
    serviceInBefore?: number
    registeredAt?: Date
    error?: string
  }
  closingBalance?: number
  expectedBalance?: number
  difference?: number
  cashCountLines?: { denomination: number; quantity: number }[]
  notes?: string
  currency: string
  totalSales: number
  totalReturns: number
  totalCash: number
  totalCard: number
  /** FR-9.2: mobile/voucher tenders, which were accepted per transaction but never summed. */
  totalOther: number
  /**
   * Cash on delivery: a courier owes it, so it is never in the drawer. The close shows it as
   * expected, nobody counts it, and it stays out of expected cash.
   */
  totalCashOnDelivery: number
  transactionCount: number
  /**
   * FR-9.1 — what the operator counted, per method, against what the system expected.
   * `closingBalance`/`expectedBalance`/`difference` keep their cash-only meaning for
   * backward compatibility with the legacy single-number close. A `cash_on_delivery` line carries
   * `expected` only: there is nothing at the till to count.
   */
  closingBreakdown?: { method: string; expected: number; counted?: number; difference?: number }[]
  /**
   * Whether the fiscal day was closed on the device. `skipped` = no device configured, or an
   * admin explicitly bypassed. `failed` = the device was reachable-but-broken; the session
   * is NOT closed in that case.
   */
  fiscalStatus?: 'closed' | 'skipped' | 'failed' | 'owed'
  fiscalError?: string
  /**
   * FR-9.11 (#1349): the session was closed by itself, at the org's time (`settings.cashRegister.autoClose`), because
   * nobody had. Nothing was counted: `closingBreakdown` holds `expected` only, and no difference is booked.
   */
  autoClosedAt?: Date
  /**
   * #1646: the numbers of the other fiscal devices its documents name, when the automatic close closed it on the device its
   * sales were made on: only stornos of it printed there. POS Sessions marks those LGR has no Z of since (`withOwedBeside`).
   */
  autoClosedBeside?: string[]
  /**
   * FR-9.11 (#1349): a close of this session ran a Z that may have printed (or did, and the close could not be recorded),
   * and the session is open again. Only a person who looked at the device closes it: the automatic close never runs a
   * second Z over it. Set by `reopenDeadClose`, a close whose Z got no answer, and a close whose record failed after its
   * Z; never cleared.
   */
  zInDoubtAt?: Date
  /**
   * FR-9.11 (#1349): the last close of this session failed, and its Z clearly never ran (the device refused it, or it was
   * never sent): `error` is the `fiscalError` it left. The automatic close skips every open session with
   * `fiscalStatus: 'failed'` unless this mark names that very error: one an older release left, or one whose Z may have
   * run, is a person's.
   */
  zNotRun?: { at: Date; error: string }
  /** FR-9.11 (#1349): the automatic close holds this session's claim (`closing_control`) since then. */
  autoCloseClaimedAt?: Date
  /**
   * FR-9.11 (#1349): the automatic close died in its Z, and a pass put the session back (`zInDoubtAt`). The next person to
   * press Close is told first, as one pressing on a dead close is (`CLOSE_INTERRUPTED`), then it is cleared.
   */
  closeInterruptedUntold?: boolean
  /**
   * FR-9.11 (#1349, fourth review): the automatic close left this session open for a person, and why (`reason`:
   * `device_refused`, the device answered and refused the Z; `z_not_run`, the Z did not run on a device that is online
   * and did not refuse it: `bad_input`, `unsupported`, a Tremol NAK; `error`, the words; `device_ambiguous` (#1646), its
   * sales are not on one device: no failure, and each pass looks again). POS Sessions shows it on an
   * open session; a close that completes clears it, and so does a person's close that records a failure of its own.
   */
  autoCloseLeft?: { reason: string; at: Date; error?: string }
  /**
   * FR-9.11 (#1349, seventh and eighth reviews): a person's close could not be recorded, and the session is open again,
   * `fiscalStatus: 'failed'` with no `zNotRun`, so the automatic close never takes it (`autoClosable`). Either LGR
   * printed no Z for it (`withoutFiscal`: a manager's close without a fiscal report; `zOnDevice`: the printer gate off,
   * the Z on the device by hand; neither: a session with no device, where nothing prints), or the session carries a Z
   * LGR printed, in this close or an earlier one, that could not be recorded (`zPrinted`: the fiscal day is closed on
   * the device; set on the first failure too, ninth review). `error` is the fixed sentence the session says (never what
   * the database threw: that is logged). POS Sessions shows it on an open session, by those flags; a close that
   * completes clears it, and so does a close that records a failure of its own, unless the session carries LGR's Z
   * (`zPrinted` stays, `session-close.ts#release`).
   */
  closeNotRecorded?: { at: Date; error?: string; zOnDevice?: boolean; withoutFiscal?: boolean; zPrinted?: boolean }
  /**
   * FR-9.12 (#1349): the Z this session's close could not run, because its device did not answer then
   * (`fiscalStatus: 'owed'`). It runs once, first in the device's next turn, and its answer lands here as a close's
   * does (`zReport`, `zReportNumber`, `fiscalClosedAt`, `fiscalStatus: 'closed'`). `attemptedAt`: an attempt went
   * out, and what the device said before it (`counterBefore`, `registersBefore`) says later whether it printed;
   * `attemptId` is that attempt's own, none on one of a version before 2026-12-24 (`owed-z.ts#isTry`).
   * `unknown`: it may have printed and the device cannot say: a manager settles it in POS Sessions.
   */
  zOwed?: {
    deviceId: Types.ObjectId
    deviceNumber?: string
    state: 'owed' | 'unknown' | 'printed' | 'settled'
    since: Date
    counterBefore?: number
    /** What the device's cash registers held before the attempt (cash + ServIn + ServOut): a Z zeroes them. */
    registersBefore?: number
    attemptedAt?: Date
    attemptId?: string
    error?: string
    printedAt?: Date
    settledBy?: Types.ObjectId
  }
  zReportNumber?: string
  /**
   * The Z's own answer, as its driver returned it: the raw text and what it read of it. The device's words,
   * kept for a person to hold against LGR's. A driver with no figures leaves none.
   */
  zReport?: { raw?: string; closure?: string; fmTotal?: number; turnover?: { group: string; amount: number }[] }
  fiscalClosedAt?: Date
  /** The device actually used — a warehouse may have more than one. */
  fiscalDeviceId?: Types.ObjectId
  /**
   * The session's own figures as its close printed them, after the Z-report (`session-report.ts`),
   * kept for a reprint; when it printed, or why it did not.
   */
  report?: Record<string, unknown>
  reportPrintedAt?: Date
  reportError?: string
  journalEntryId?: Types.ObjectId
  batchMovementId?: Types.ObjectId
  // ── Idempotency (FR-20.37, #155) ──
  /** The `Idempotency-Key` that opened the session, and the hash of that request. */
  clientKey?: string
  requestHash?: string
  /** The key and request hash that closed it, so a retried close returns the close. */
  closeClientKey?: string
  closeRequestHash?: string
  /** A close running its Z holds the session until then (`closing_control`). Past it, the process died. */
  closeLeaseUntil?: Date
  /**
   * FR-9.11 (#1349, eighteenth review): this close has not sent its Z (nor will a person's Z be on the device by hand): set
   * by the claim of a close that may print LGR's Z, removed by the last write before the Z command, and by a close whose
   * Z is the device's by hand (the printer gate off). A dead close that still carries it goes back plainly
   * (`reopenDeadClose`): never `zInDoubtAt`, and the automatic close may take it again. Without it (sent, by hand, without
   * a fiscal report, or an older pod's close) a dead close may have printed.
   * Nineteenth review: it holds this claim's lease (the value of `closeLeaseUntil`, renewed with it), so it is the record
   * of this claim alone. An older pod's claim, renewal or reopen leaves the two unequal, and that dead close is in doubt:
   * a record left behind never says "not sent" of a Z an older pod's close may have printed.
   */
  closeZUnsent?: Date
  /**
   * FR-20.135 (#1281): the keys of sales the till cancelled because no answer to them ever came. A request with one makes no
   * sale in this session (`cash-register/cancel-sale.ts`). `done`: the till was told that there is none, and the trail says so.
   */
  refusedSales?: { key: string; at: Date; by: Types.ObjectId; done?: Date }[]
  createdAt: Date
  updatedAt: Date
}

const posSessionSchema = new Schema<IPOSSession>(
  {
    warehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
    cashierId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    sessionNumber: { type: String, required: true },
    openedAt: { type: Date, default: Date.now },
    closedAt: Date,
    status: {
      type: String,
      required: true,
      default: 'open',
      enum: ['opening_control', 'open', 'closing_control', 'closed'],
    },
    openingBalance: { type: Number, required: true },
    deviceFloat: {
      type: new Schema(
        {
          state: { type: String, enum: ['pending', 'registered'], required: true },
          deviceNumber: String,
          serviceInBefore: Number,
          registeredAt: Date,
          error: String,
        },
        { _id: false },
      ),
      required: false,
    },
    closingBalance: Number,
    expectedBalance: Number,
    difference: Number,
    currency: { type: String, default: 'EUR' },
    totalSales: { type: Number, required: true, default: 0 },
    totalReturns: { type: Number, required: true, default: 0 },
    totalCash: { type: Number, required: true, default: 0 },
    totalCard: { type: Number, required: true, default: 0 },
    // Sessions predating this field read as 0, which is exactly right.
    totalOther: { type: Number, required: true, default: 0 },
    totalCashOnDelivery: { type: Number, required: true, default: 0 },
    transactionCount: { type: Number, required: true, default: 0 },
    closingBreakdown: [{
      method: { type: String, required: true },
      expected: { type: Number, required: true },
      counted: Number,
      difference: Number,
    }],
    fiscalStatus: { type: String, enum: ['closed', 'skipped', 'failed', 'owed'] },
    fiscalError: String,
    autoClosedAt: Date,
    autoClosedBeside: { type: [String], default: undefined },
    zInDoubtAt: Date,
    zNotRun: { type: new Schema({ at: Date, error: String }, { _id: false }), default: undefined },
    autoCloseClaimedAt: Date,
    closeInterruptedUntold: Boolean,
    autoCloseLeft: { type: new Schema({ reason: String, at: Date, error: String }, { _id: false }), default: undefined },
    closeNotRecorded: { type: new Schema({ at: Date, error: String, zOnDevice: Boolean, withoutFiscal: Boolean, zPrinted: Boolean }, { _id: false }), default: undefined },
    zOwed: {
      type: new Schema(
        {
          deviceId: { type: Schema.Types.ObjectId, ref: 'FiscalDevice', required: true },
          deviceNumber: String,
          state: { type: String, enum: ['owed', 'unknown', 'printed', 'settled'], required: true },
          since: { type: Date, required: true },
          counterBefore: Number,
          registersBefore: Number,
          attemptedAt: Date,
          attemptId: String,
          error: String,
          printedAt: Date,
          settledBy: { type: Schema.Types.ObjectId, ref: 'User' },
        },
        { _id: false },
      ),
      required: false,
    },
    zReportNumber: String,
    zReport: {
      type: new Schema(
        {
          raw: String,
          closure: String,
          fmTotal: Number,
          turnover: { type: [new Schema({ group: String, amount: Number }, { _id: false })], default: undefined },
        },
        { _id: false },
      ),
      required: false,
    },
    fiscalClosedAt: Date,
    fiscalDeviceId: { type: Schema.Types.ObjectId, ref: 'FiscalDevice' },
    cashCountLines: [{
      denomination: { type: Number, required: true },
      quantity: { type: Number, required: true },
    }],
    notes: String,
    journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    batchMovementId: { type: Schema.Types.ObjectId, ref: 'StockMovement' },
    report: Schema.Types.Mixed,
    reportPrintedAt: Date,
    reportError: String,
    clientKey: String,
    requestHash: String,
    closeClientKey: String,
    closeRequestHash: String,
    closeLeaseUntil: Date,
    closeZUnsent: Date,
    refusedSales: {
      type: [new Schema({ key: { type: String, required: true }, at: { type: Date, required: true }, by: { type: Schema.Types.ObjectId, ref: 'User' }, done: Date }, { _id: false })],
      default: undefined,
    },
  },
  { timestamps: true },
)

posSessionSchema.plugin(tenantPlugin)
posSessionSchema.index({ orgId: 1, cashierId: 1, openedAt: -1 })
// The audit page's search by numbers finds a session by its number (`audit-log-search.ts`), not by reading every report.
posSessionSchema.index({ orgId: 1, sessionNumber: 1 })
// FR-23: every `/send`, `/payments` and `/receipt` asks for whoever's open session, and with none open
// the index above fetches every session they ever had, each with its stored report.
posSessionSchema.index({ orgId: 1, cashierId: 1, openedAt: -1 }, { name: 'open_session_of_cashier', partialFilterExpression: { status: 'open' } })
// FR-9.12: every turn on a device asks whether a Z is owed on it, so the question is an index's.
posSessionSchema.index({ 'zOwed.deviceId': 1 }, { name: 'z_owed_on_device', partialFilterExpression: { fiscalStatus: 'owed' } })
// #1646: whether LGR has a Z of a device since a slip (`other-devices.ts`): without it, every session of the org is read.
posSessionSchema.index({ orgId: 1, fiscalDeviceId: 1, fiscalClosedAt: 1 })
posSessionSchema.index(
  { orgId: 1, clientKey: 1 },
  { unique: true, partialFilterExpression: { clientKey: { $type: 'string' } } },
)

replicate(posSessionSchema, { class: 'R' })

export const POSSession = model<IPOSSession>('POSSession', posSessionSchema)
