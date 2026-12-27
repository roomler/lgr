import { Schema, model, type Document, type Types } from 'mongoose'
import { replicate } from '../replication/declare.js'

export type InviteStatus = 'active' | 'expired' | 'revoked' | 'exhausted'
/** B29: a join waits for the server (`accepted`), was made there (`joined`), or not (`refused`, `ended`). */
export type InviteJoinState = 'accepted' | 'joined' | 'refused' | 'ended'

export interface IInvite extends Document {
  _id: Types.ObjectId
  code: string
  orgId: Types.ObjectId
  inviterId: Types.ObjectId
  targetEmail?: string
  maxUses?: number
  useCount: number
  status: InviteStatus
  /**
   * FR-27.4: the role the person starts with; none named is the org's default role. ⚠ FR-27 P3-9 (#529): there is no
   * legacy key (`assignRole`) any more: 0017 archived it and 0020 dropped the archive. Never add the path back.
   */
  assignRoleId?: Types.ObjectId
  expiresAt?: Date
  /**
   * FR-20.42 (B29): an invitation a linked server proposed, which global recorded and mailed. Absent on
   * an invitation made on global itself (every row before B29). `proposalId` is the server's id for it:
   * the key against a second copy, and the id the membership will have.
   */
  origin?: 'node'
  /** The server that proposed it (`ServerNode._id`). */
  nodeId?: string
  proposalId?: Types.ObjectId
  /** The person the server said invited, as global knows them; `inviterId` is global's copy of their membership. */
  inviterIdentityId?: Types.ObjectId
  /** The role's name as the server shows it: letters, digits and spaces, shown on global's page, never mailed. */
  roleLabel?: string
  /**
   * Whether global's mail went. Absent: global stopped before it knew, and a repeat answers `not_sent`. `relay_disabled`
   * (FR-20.132, #1674): never mailed, the org's mail through lgrai.app being off for the server; answered `not_sent`, with why.
   */
  mailOutcome?: 'sent' | 'not_sent' | 'relay_disabled'
  /**
   * B40: the invitation names a membership its server already holds, made there before B29 for a person global
   * never sanctioned. `proposalId` is that membership's id. Accepting it gives that membership its person and
   * makes none: the server points it at the person, and global's copy takes the link at the acknowledgement
   * (`apply.ts#bornMembership`).
   */
  existingMember?: boolean
  /**
   * B40: the `proposalId` this row had until a newer invitation of the same membership replaced it, once this one was
   * spent (revoked, expired unused, or its join refused or ended). One live invitation per membership: the newer
   * one holds the id now (`relay/invite-relay.service.ts#SPENT_MEMBER_ROW`). #1464 mend 1 (F2): or when the newer one
   * names this one as the invitation it renews (`replacesOfferId`) while it was live and untaken: it is revoked then.
   */
  replacedProposalId?: Types.ObjectId
  /**
   * #1464: the invitation's own id, which its server minted for its message 1, beside `proposalId` (for a member's
   * invitation the membership's id, shared by every invitation of it). A revoke that names one withdraws only that
   * invitation (`relay/invite-relay.service.ts#revokeInvite`). Kept when the row is replaced. Absent: recorded by a
   * cloud before #1464 (which drops it) or from a server before it: legacy, matched by `proposalId` alone even by a
   * message that names one (#1464 mend 1, F1), and never filled in afterwards. No index of its own: every lookup of it
   * names `orgId` too (the `{ orgId, status }` index) and runs only on a server's route 1 or 2.
   */
  offerId?: Types.ObjectId
  /**
   * B40 (mend 5), a member's invitation only: when each confirmation code was mailed at its acceptance, the last three
   * (`member-confirmation.service.ts`). The mail limit is one conditional update of this list.
   */
  confirmationsMailedAt?: Date[]
  /** B40 (mend 5): the sequence of the newest confirmation code mailed; only the code of this `seq` is ever tried. */
  confirmationSeq?: number
  /**
   * B29: the person who accepted a server's invitation, when, and where the join stands. Written on global by
   * the one conditional update of the acceptance, which also claims the use. Global makes no membership then:
   * the org's server makes it when it takes the join.
   */
  join?: {
    identityId: Types.ObjectId
    acceptedAt: Date
    state: InviteJoinState
    /** Why a join was `refused` (the server's code) or `ended` (global's): shown to the newcomer and the administrator. */
    reason?: string
    /** When global first raised `join_collision` for it: the alarm is raised once a join, not once a round. */
    alarmedAt?: Date
    /**
     * When it became `joined`: by the server's acknowledgement (route 4), or by a reader that found the
     * membership made (`settleJoin`). Global's copy links the person to the server's org by then, and the
     * identity feed carries the person from then on (`identity-feed.service.ts`).
     */
    joinedAt?: Date
    /**
     * B40 (mend 4), a member's invitation (`existingMember`) only: when the person proved, AT the acceptance, that
     * they read the invited mailbox (the one-time code mailed to `targetEmail`, `member-confirmation.service.ts`).
     * Only such a join is listed to the server as `addressProven: true`.
     */
    addressProvenAt?: Date
  }
  createdAt: Date
  updatedAt: Date
}

const inviteSchema = new Schema<IInvite>(
  {
    code: { type: String, required: true, unique: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    inviterId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    targetEmail: { type: String },
    maxUses: { type: Number },
    useCount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['active', 'expired', 'revoked', 'exhausted'],
      default: 'active',
    },
    assignRoleId: { type: Schema.Types.ObjectId, ref: 'Role' },
    expiresAt: { type: Date },
    origin: { type: String, enum: ['node'] },
    nodeId: { type: String },
    proposalId: { type: Schema.Types.ObjectId },
    inviterIdentityId: { type: Schema.Types.ObjectId, ref: 'Identity' },
    roleLabel: { type: String, maxlength: 120 },
    mailOutcome: { type: String, enum: ['sent', 'not_sent', 'relay_disabled'] },
    existingMember: { type: Boolean },
    replacedProposalId: { type: Schema.Types.ObjectId },
    offerId: { type: Schema.Types.ObjectId },
    confirmationsMailedAt: { type: [Date], default: undefined },
    confirmationSeq: { type: Number },
    // A single nested subdocument with no default: "no join" is the path's absence, which the acceptance's
    // update asks for (`join: {$exists: false}`).
    join: {
      type: new Schema(
        {
          identityId: { type: Schema.Types.ObjectId, ref: 'Identity' },
          acceptedAt: Date,
          state: { type: String, enum: ['accepted', 'joined', 'refused', 'ended'] },
          reason: { type: String },
          alarmedAt: Date,
          joinedAt: Date,
          addressProvenAt: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: true },
)

inviteSchema.index({ orgId: 1, status: 1 })
/** B29: one invitation per proposal, forever. Rows made on global have no `proposalId` and are not indexed. */
inviteSchema.index({ proposalId: 1 }, { unique: true, partialFilterExpression: { proposalId: { $exists: true } } })
/** B40 (mend 5): a person's joins, which count as memberships elsewhere (`identity.service.ts#activeMembershipsElsewhere`). */
inviteSchema.index({ 'join.identityId': 1 }, { partialFilterExpression: { 'join.identityId': { $exists: true } } })

replicate(inviteSchema, { class: 'G' })

export const Invite = model<IInvite>('Invite', inviteSchema)
