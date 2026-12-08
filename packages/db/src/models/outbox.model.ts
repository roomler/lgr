import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

/**
 * FR-20.86 (plan step P2-6) — a master's outbound work, queued until it can leave: today the mail
 * that global sends on the master's behalf (FR-20.59). Master only.
 *
 * - **A deterministic id** where the work has one (`digest:<orgId>:<date>:<userId>`): enqueueing the
 *   same work twice keeps one item, so a re-run digest queues nothing. Ad-hoc mail gets a random one.
 * - **Each item leaves once.** Global keeps a receipt per `(node, id)` for 60 days, so an item retried
 *   after an answer that never arrived is not sent again.
 * - ⚠ NODE STATE (`home/node-state.ts`), never the org's data: restored on another node, a queued
 *   mail would leave twice.
 * - **`invite`** (B29): a linked server's invitation, proposed to global (`relay/invite-proposal.service.ts`).
 *   Its id is the proposal's id, and its payload is message 1 as global takes it.
 */
export const OUTBOX_KINDS = ['mail', 'invite'] as const
export type OutboxKind = (typeof OUTBOX_KINDS)[number]
/** `withdrawn` (B29): an `invite` item its administrator withdrew before the cloud answered it. Never sent again. */
export const OUTBOX_STATES = ['queued', 'sending', 'sent', 'failed', 'withdrawn'] as const
export type OutboxState = (typeof OUTBOX_STATES)[number]

export interface OutboxRevoke {
  state: 'owed' | 'done' | 'given_up'
  byIid: string
  attempts: number
  nextAt: Date
  leaseUntil?: Date
  lastError?: string
  answer?: Record<string, unknown>
  doneAt?: Date
}

export interface IOutbox extends Omit<Document, '_id'> {
  _id: string
  orgId: Types.ObjectId
  kind: OutboxKind
  /** What the relay sends. A mail's attachments are base64 here, and capped (`config.relay`). */
  payload: Record<string, unknown>
  state: OutboxState
  attempts: number
  nextAt: Date
  /** While `sending`: a worker holds it until then. A crashed worker's item is taken again after. */
  leaseUntil?: Date
  lastError?: string
  doneAt?: Date
  /**
   * B29, an `invite` item: the cloud's answer that settled it (`relay/outbox-invite.ts`). Recorded: its
   * `status` 200, `state: 'recorded'`, the invitation's `inviteId`, its `expiresAt`, whether the `mail`
   * went and the `link`. Refused: its `status`, `code` and what came with it (`already_invited` names
   * the other invitation and its expiry). None while it waits, nor when it was given up unanswered.
   */
  answer?: Record<string, unknown>
  /** B29, a `withdrawn` invite item: when, and by whom (their membership). */
  withdrawnAt?: Date
  withdrawnBy?: string
  /**
   * B29, a withdrawn invite item the cloud may hold (it was ever sent, or it was recorded): the cloud is
   * asked to revoke it (message 2, `relay/outbox-revoke.ts`) in the name of `byIid`. `owed` while it is
   * to be asked (due at `nextAt`; a round holds it until `leaseUntil`), then `done` with the cloud's
   * `answer` (revoked, it had none, or it was accepted already), or `given_up` after 45 days unanswered.
   */
  revoke?: OutboxRevoke
  createdAt: Date
  updatedAt: Date
}

const outboxSchema = new Schema<IOutbox>(
  {
    _id: { type: String, required: true, maxlength: 200 },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    kind: { type: String, enum: OUTBOX_KINDS, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    state: { type: String, enum: OUTBOX_STATES, default: 'queued' },
    attempts: { type: Number, default: 0 },
    nextAt: { type: Date, required: true },
    leaseUntil: Date,
    lastError: { type: String, maxlength: 1000 },
    doneAt: Date,
    answer: Schema.Types.Mixed,
    withdrawnAt: Date,
    withdrawnBy: String,
    revoke: Schema.Types.Mixed,
  },
  { timestamps: true, collection: 'outbox', minimize: false },
)

outboxSchema.index({ state: 1, nextAt: 1 })

replicate(outboxSchema, { class: 'N' })

export const Outbox = model<IOutbox>('Outbox', outboxSchema)
