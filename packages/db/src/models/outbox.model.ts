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
  /** #1412: asked again by a renewal ({@link OutboxRenewal}) after it was given up; its 45 days count from then. */
  armedAt?: Date
}

/**
 * #1412, a withdrawn member's `invite` item whose invitation the cloud may still hold: the invitation that renews it,
 * kept until the old one is spent (its revoke done, or its join's refusal taken), then put in its place under the same
 * id (`relay/invite-proposal.service.ts#renewSpent`). `payload` is message 1 of the new invitation, as the route made it.
 */
export interface OutboxRenewal {
  payload: Record<string, unknown>
  /** The membership that asked. */
  by: string
  at: Date
}

/**
 * B29, an `invite` item of a join this server decided (`identity/member-join-take.service.ts`): what became of
 * it. `joined` (when; `withoutRole` when the membership was made without one), `refused` (the reason, one of
 * `JOIN_REFUSALS`, and when) or `waiting` (the reason and since when, for a wait a person can end). Written when
 * the outcome is new or changes; a take writes it in its own transaction.
 */
export interface OutboxJoin {
  outcome: 'joined' | 'refused' | 'waiting'
  /** The cloud's id of the join. */
  joinId: string
  /** The person who accepted. */
  iid: string
  at: Date
  reason?: string
  withoutRole?: true
  /**
   * B40 (mend 4), a `refused` join: when the cloud took the acknowledgement of that refusal. Until then the cloud still
   * lists the join, and the item is not freed for a new invitation of the member (`invite-proposal.service.ts#spentItem`).
   */
  ackedAt?: Date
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
  /** B29, an `invite` item: what became of the join of its invitation, when this server decided one. */
  join?: OutboxJoin
  /** #1412, a withdrawn member's `invite` item: the invitation that renews it, once the old one is spent. */
  renewal?: OutboxRenewal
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
    join: Schema.Types.Mixed,
    renewal: Schema.Types.Mixed,
  },
  { timestamps: true, collection: 'outbox', minimize: false },
)

outboxSchema.index({ state: 1, nextAt: 1 })

replicate(outboxSchema, { class: 'N' })

export const Outbox = model<IOutbox>('Outbox', outboxSchema)
