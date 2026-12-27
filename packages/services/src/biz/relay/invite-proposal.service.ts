import { mongoose } from 'db/connection'
import { Identity, Outbox, Role, User } from 'db/models'
import { normalizeEmail } from '../identity/email.js'
import { JOIN_WAIT_MS } from '../identity/identity.service.js'
import { createAuditEntry } from '../audit-log.service.js'
import { ROLE_LABEL } from './invite-relay.service.js'
import { CLOUD_UNREACHABLE, mailReasonOf } from './outbox-invite.js'
import { invitationOf } from './outbox-revoke.js'
import { revokeOne, sendNow } from './outbox-worker.js'

/**
 * FR-20.42 (B29, the server's half): on a LINKED server an invitation is an outbox item of kind
 * `invite`, the proposal this server sends to the cloud (`POST /api/node/v1/relay/invites`, message 1).
 * The cloud records the invitation, mails it from its own sender and takes the acceptance. This server
 * writes no invitation row, no person and no membership. The item's id is the proposal's id: the cloud
 * keys the invitation by it, and the membership has it when the join arrives.
 *
 * The words of every code here are in the four locale files under `settings.inviteErrors.<code>`, which
 * the invitation dialog reads. ⚠ Not `identity.errors`: there `already_member` is the joiner's sentence.
 */

/** The longest invitation the cloud records (route 1 takes 1 to 720 hours). */
export const MAX_EXPIRY_HOURS = 720
const LABEL_MAX = 120

export interface RouteAnswer {
  status: number
  body: Record<string, unknown>
}

const WORDS = {
  one_address: 'On a server linked to lgrai.app an invitation names one address and is used once.',
  inviter_unknown: 'lgrai.app does not know you as an active member of this organization, so it cannot send an invitation in your name. Sign out and sign in again.',
  invalid_expiry: `An invitation lasts from 1 to ${MAX_EXPIRY_HOURS} hours.`,
  waiting: 'The invitation waits on this server and goes to lgrai.app as soon as it can be reached. lgrai.app then emails it.',
  cloud_unreachable: 'This server cannot reach lgrai.app now. Try again when it can.',
  invite_refused: 'lgrai.app refused this invitation, so there is nothing to withdraw.',
  already_accepted: 'The person accepted this invitation and is a member of this organization now, so there is nothing to withdraw.',
  renewal: 'The new invitation waits until lgrai.app confirms that the one before it is withdrawn, then goes. lgrai.app then emails it.',
  renewal_accepted: 'The invitation before it was accepted on lgrai.app before it was withdrawn. The new one goes once this server has refused that acceptance and lgrai.app took the refusal. lgrai.app then emails it.',
} as const

export function refusal(status: number, code: Exclude<keyof typeof WORDS, 'waiting' | 'renewal' | 'renewal_accepted'>): RouteAnswer {
  return { status, body: { code, message: WORDS[code] } }
}

/**
 * The role's name as the cloud takes a label (`ROLE_LABEL`: letters of any script, marks, digits and
 * spaces, at most 120). What does not fit is dropped, keeping the words either side of it apart, and
 * nothing left is no label. The cloud shows the label on its page and never in the mail.
 */
export function fitRoleLabel(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined
  const kept = name.replace(/[^\p{L}\p{M}\p{Nd} ]+/gu, ' ').replace(/ {2,}/g, ' ').trim()
  // At most 120 UTF-16 units, never half a character: the cloud's schema counts units, its rule characters.
  let label = ''
  for (const ch of kept) {
    if (label.length + ch.length > LABEL_MAX) break
    label += ch
  }
  label = label.trim()
  return label && ROLE_LABEL.test(label) ? label : undefined
}

export interface InvitationRequest {
  orgId: string
  /** The session: its membership, and the person (`iid`) the cloud must know as an active member. */
  inviter: { id: string; iid?: string }
  targetEmail?: string
  maxUses?: number
  /** Checked by the route: one this administrator may give. */
  assignRoleId: string
  expiresInHours?: number
}

/**
 * The invitation route on a linked server, after its permission and role checks, which stay the
 * route's own: one address and a role make one `invite` item, and nothing else is written.
 */
export async function proposeInvitation(req: InvitationRequest): Promise<RouteAnswer> {
  if (!req.targetEmail || (req.maxUses !== undefined && req.maxUses !== 1)) return refusal(422, 'one_address')
  if (!req.inviter.iid) return refusal(403, 'inviter_unknown')
  const hours = req.expiresInHours
  if (hours !== undefined && !(Number.isInteger(hours) && hours >= 1 && hours <= MAX_EXPIRY_HOURS)) return refusal(422, 'invalid_expiry')
  return queue(req, new mongoose.Types.ObjectId().toHexString(), normalizeEmail(req.targetEmail), req.assignRoleId)
}

/** B40: a membership of the org that this server made before B29, as the route found it. */
export interface HeldMember {
  id: string
  /** The address this server holds for the member: the only one the invitation goes to. */
  address: string
  /** The person the membership names, when it names one: the cloud refuses a person it knows (`member_person_known`). */
  iid?: string
  roleId?: string
}

/**
 * B40: the address this server holds for a member (their person's, else the membership's own), normalised, and the
 * person the membership names. The route invites at it, and the join's adoption checks it again (`member-join-take`).
 */
export async function addressOfMember(member: { identityId?: unknown; email?: string | null }): Promise<{ address: string; iid?: string }> {
  const person = member.identityId ? await Identity.findById(member.identityId, { email: 1 }).lean<{ email?: string }>().exec() : null
  return { address: normalizeEmail(person?.email ?? member.email ?? ''), ...(member.identityId ? { iid: String(member.identityId) } : {}) }
}

/** B40: a member of the org, with the address this server holds for them and the person it names. */
export async function heldMember(orgId: string, memberId: string): Promise<HeldMember | null> {
  const member = await User.findOne({ _id: memberId, orgId }, { identityId: 1, email: 1, roleId: 1 }).lean<{ _id: unknown; identityId?: unknown; email?: string; roleId?: unknown }>().exec()
  if (!member) return null
  return { id: String(member._id), ...(await addressOfMember(member)), ...(member.roleId ? { roleId: String(member.roleId) } : {}) }
}

/**
 * B40: what the plain path refuses of a request before it writes anything (one use, a known inviter, an expiry of 1 to
 * 720 hours, so never 0), or null. Mend 4 (F4): the route asks it BEFORE {@link memberItemFree} deletes a spent item,
 * so that a refused re-invitation leaves the member's item as it was.
 */
export function memberRequestRefusal(req: Omit<InvitationRequest, 'assignRoleId' | 'targetEmail'>): RouteAnswer | null {
  if (req.maxUses !== undefined && req.maxUses !== 1) return refusal(422, 'one_address')
  if (!req.inviter.iid) return refusal(403, 'inviter_unknown')
  const hours = req.expiresInHours
  if (hours !== undefined && !(Number.isInteger(hours) && hours >= 1 && hours <= MAX_EXPIRY_HOURS)) return refusal(422, 'invalid_expiry')
  return null
}

/**
 * B40: the invitation that gives its person to a membership this server made before B29, a person the cloud
 * never sanctioned. The route found the member, pinned the address, checked the request ({@link memberRequestRefusal})
 * and that no other item of the member stands ({@link memberItemFree}). Its `proposalId` is that membership's id, so
 * the join comes back to it and makes none (`member-join-verdict.ts`, adopt), and the cloud checks that its copy names
 * no person and that it does not know the person the membership names here (`memberIid`), which only the cloud can
 * tell. The member keeps their role, which the item names only for the cloud's page. A second at once fails on the
 * item's id. #1464 mend 1 (F2): `freed` is what {@link memberItemFree} said of the spent item it freed: the invitation
 * this one renews, named on the message ({@link messageOf}).
 */
export async function proposeForMember(req: Omit<InvitationRequest, 'assignRoleId' | 'targetEmail'>, member: HeldMember, freed: Freed = {}): Promise<RouteAnswer> {
  const refused = memberRequestRefusal(req)
  if (refused) return refused
  return queue(req, member.id, member.address, member.roleId, { existingMember: true, ...(member.iid ? { memberIid: member.iid } : {}) }, freed.replaces)
}

/**
 * #1412 mend 1 (F1): the cloud CONFIRMED the revoke: it revoked the invitation, or never recorded one under the id
 * (`outbox-revoke.ts`, verdict `revoked`). A revoke answered `already_accepted` is over too (nothing more to ask), but
 * confirms nothing: the person accepted the old invitation, and the cloud lists that join until this server refuses it.
 */
export function revokeConfirmed(revoke: any): boolean {
  return revoke?.state === 'done' && (revoke.answer?.state === 'revoked' || revoke.answer?.code === 'unknown_proposal')
}
const REVOKE_CONFIRMED = { $or: [{ 'revoke.answer.state': 'revoked' }, { 'revoke.answer.code': 'unknown_proposal' }] }
const REVOKE_UNCONFIRMED = { $nor: REVOKE_CONFIRMED.$or }

/**
 * #1412 mend 2: how long this server counts a join the cloud may list as still there: the cloud's {@link JOIN_WAIT_MS}
 * and one day. The day is the margin between two clocks: a master's clock moved forward (a correction, a wrong time
 * set) must not end, here, a join the cloud still lists, as the next round would then adopt it onto the item made in
 * its place. Past it, the cloud has ended the join (`not_taken`) or refuses it.
 */
export const JOIN_GONE_MS = JOIN_WAIT_MS + 86_400_000

/**
 * #1412 mend 1 (F2): a join recorded as waiting that the cloud has ended since. The cloud lists an accepted join for
 * {@link JOIN_WAIT_MS} from its acceptance, then ends it (`not_taken`), and the wait was recorded at or after the
 * acceptance (`join.at`, rewritten only by another join or reason): past that much from the record, nothing waits.
 * Mend 2 (N3): counted with the day's margin, {@link JOIN_GONE_MS}.
 */
export function waitEnded(join: any, now: Date): boolean {
  return join?.outcome === 'waiting' && new Date(join.at).getTime() <= now.getTime() - JOIN_GONE_MS
}

/**
 * #1412 mend 2 (F1): a revoke answered `already_accepted` so long ago that the join it named is gone from the cloud. The
 * person accepted before the revoke was answered (`revoke.doneAt`), so {@link JOIN_GONE_MS} after that answer the cloud
 * has ended that join (`not_taken`) or refuses it: it is listed no more, and no round can adopt it. A server that never
 * listed it (down, or past the 100 joins of a page) would otherwise keep the item for ever (`accepted_first`).
 */
export function acceptanceGone(revoke: any, now: Date): boolean {
  return revoke?.state === 'done' && !revokeConfirmed(revoke) && !!revoke.doneAt && new Date(revoke.doneAt).getTime() <= now.getTime() - JOIN_GONE_MS
}

/**
 * B40: the filter that still matches a member's item when it is spent, or null when it stands. Spent: the cloud refused
 * it (it recorded nothing); its join was refused here and the cloud took that refusal (the cloud's invitation is spent
 * with it); its join waited here until the cloud ended it (#1412 mend 1, {@link waitEnded}); recorded, and past its
 * expiry with no join; or withdrawn while the cloud holds nothing live of it (never sent, or its revoke confirmed,
 * {@link revokeConfirmed}). Standing: waiting or being sent, recorded and live, accepted (its join waits or joined),
 * unanswered for good (the cloud may have recorded it), or withdrawn while its revoke is owed, was never answered, or
 * was answered `already_accepted` (#1412 mend 1: that join is still to be refused here, and the refusal taken; mend 2:
 * unless no join of it was recorded here and the answer is {@link JOIN_GONE_MS} old, {@link acceptanceGone}).
 */
function spentItem(item: any, now: Date): Record<string, unknown> | null {
  // Mend 4 (F3): a join refused here is spent only once the cloud took that refusal (`join.ackedAt`). Until then the
  // cloud still lists the join as accepted, and an item made in its place would let the next round adopt it.
  // Mend 2 (ruling 2): a refusal whose acknowledgement was lost is never taken once the cloud has ended the join (it
  // acknowledges only joins it still lists): spent too once the refusal is JOIN_GONE_MS old, as the join was accepted
  // before it was recorded here ({@link JOIN_GONE_MS}).
  if (item.join?.outcome === 'refused') {
    if (item.join.ackedAt) return { 'join.outcome': 'refused', 'join.ackedAt': { $exists: true } }
    const gone = new Date(now.getTime() - JOIN_GONE_MS)
    return new Date(item.join.at).getTime() <= gone.getTime() ? { 'join.outcome': 'refused', 'join.ackedAt': { $exists: false }, 'join.at': { $lte: gone } } : null
  }
  if (waitEnded(item.join, now)) return { 'join.outcome': 'waiting', 'join.at': { $lte: new Date(now.getTime() - JOIN_GONE_MS) } }
  if (item.join) return null
  const noJoin = { join: { $exists: false } }
  // #1412 mend 2 (F1): accepted before the withdrawal, and no join of it ever recorded here, long enough ago that the
  // cloud lists it no more ({@link acceptanceGone}).
  if (item.state === 'withdrawn' && acceptanceGone(item.revoke, now)) {
    return { ...noJoin, state: 'withdrawn', 'revoke.state': 'done', ...REVOKE_UNCONFIRMED, 'revoke.doneAt': { $lte: new Date(now.getTime() - JOIN_GONE_MS) } }
  }
  if (item.state === 'failed' && typeof item.answer?.code === 'string') return { ...noJoin, state: 'failed', 'answer.code': item.answer.code }
  const expiresAt = item.answer?.expiresAt ? new Date(item.answer.expiresAt) : null
  if (item.state === 'sent' && expiresAt && expiresAt.getTime() <= now.getTime()) return { ...noJoin, state: 'sent', 'answer.expiresAt': { $lte: now } }
  if (item.state === 'withdrawn' && revokeConfirmed(item.revoke)) return { ...noJoin, state: 'withdrawn', 'revoke.state': 'done', ...REVOKE_CONFIRMED }
  if (item.state === 'withdrawn' && !item.revoke && !(item.attempts > 0)) return { ...noJoin, state: 'withdrawn', revoke: { $exists: false }, attempts: { $not: { $gt: 0 } } }
  return null
}

/** #1464 mend 1 (F2): what {@link memberItemFree} freed: the invitation the next one renews, when there was one. */
export interface Freed {
  replaces?: string
}

/**
 * B40: one item per member. Free when there is none, or when the one there is spent ({@link spentItem}): that one goes,
 * so that the member can be invited again after a refusal, an expiry or a withdrawal. Any other stands
 * (`member_invited`, null). The cloud keeps one invitation per membership as well: a new proposal replaces only its
 * spent one, and answers a live one as a repeat (`invite-relay.service.ts#SPENT_MEMBER_ROW`).
 *
 * #1464 mend 1 (F2): free, it says which invitation the next one renews ({@link renewedOf}), as the item is gone then.
 */
export async function memberItemFree(orgId: string, memberId: string, now = new Date()): Promise<Freed | null> {
  const before = await Outbox.findOne({ _id: memberId, kind: 'invite', orgId }, { state: 1, answer: 1, join: 1, revoke: 1, attempts: 1, 'payload.offerId': 1, 'payload.replacesOfferId': 1 }).lean().exec()
  if (!before) return {}
  const spent = spentItem(before, now)
  if (!spent) return null
  if ((await Outbox.deleteOne({ _id: memberId, kind: 'invite', orgId, ...spent }).exec()).deletedCount !== 1) return null
  const replaces = renewedOf(before)
  return replaces ? { replaces } : {}
}

/**
 * #1464 mend 1 (F2): the invitation a member's next one renews, the one before it as the cloud may hold it: the item's
 * own (`payload.offerId`), or, when the cloud holds nothing of the item, the one that item renewed in turn: the cloud
 * refused it (`failed` with a code), or (#1484 mend 1) it was withdrawn before it was ever sent (no attempt, so no
 * revoke owed). Named on the message as `replacesOfferId`: should the cloud still hold that one live (B29's race: its
 * revoke answered `unknown_proposal` before the proposal arrived), the new one replaces it there.
 *
 * ⚠ "No attempt" means "never sent" only because every send takes the item first (`outbox-worker.ts#claim`: `sending`
 * and `attempts` one more, in one acknowledged update, before the post), and nothing lowers `attempts` on an item.
 */
function renewedOf(item: any): string | undefined {
  const refused = item.state === 'failed' && typeof item.answer?.code === 'string'
  const neverSent = item.state === 'withdrawn' && !item.revoke && !(item.attempts > 0)
  const named = refused || neverSent ? item.payload?.replacesOfferId : invitationOf(item).offerId
  return typeof named === 'string' ? named : undefined
}

type Extra = { existingMember?: true; memberIid?: string }

/**
 * Message 1 as the cloud takes it: the worker posts it as it stands. #1464: each one names its invitation by an id of
 * its own (`offerId`), a renewal's too: `proposalId` is shared by every invitation of one membership (B40), and the
 * revoke names the invitation it withdraws by this (`outbox-revoke.ts#invitationOf`). A cloud before #1464 drops it.
 * Mend 1 (F2): a member's renewal names the invitation it renews too (`replaces`, sent as `replacesOfferId`), so that the
 * cloud replaces that one should it hold it live (`invite-relay.service.ts#strayToReplace`).
 */
async function messageOf(req: Pick<InvitationRequest, 'orgId' | 'inviter' | 'expiresInHours'>, proposalId: string, targetEmail: string, assignRoleId: string | undefined, extra: Extra, replaces?: string): Promise<Record<string, unknown>> {
  const hours = req.expiresInHours
  const role = assignRoleId ? await Role.findOne({ _id: assignRoleId, orgId: req.orgId }, { name: 1 }).lean<{ name?: string }>().exec() : null
  const roleLabel = fitRoleLabel(role?.name)
  return {
    proposalId, orgId: req.orgId, inviterIid: req.inviter.iid, targetEmail,
    ...(assignRoleId ? { assignRoleId } : {}),
    ...(roleLabel ? { roleLabel } : {}),
    ...(hours !== undefined ? { expiresInHours: hours } : {}),
    ...extra,
    offerId: new mongoose.Types.ObjectId().toHexString(),
    ...(replaces ? { replacesOfferId: replaces } : {}),
  }
}

/** One `invite` item, sent at once: message 1 as the cloud takes it, and what the administrator is told. */
async function queue(req: Pick<InvitationRequest, 'orgId' | 'inviter' | 'expiresInHours'>, proposalId: string, targetEmail: string, assignRoleId: string | undefined, extra: Extra = {}, replaces?: string): Promise<RouteAnswer> {
  await Outbox.create({
    _id: proposalId,
    orgId: req.orgId,
    kind: 'invite',
    payload: await messageOf(req, proposalId, targetEmail, assignRoleId, extra, replaces),
    state: 'queued',
    // The route's own attempt goes first; the worker takes the item after a minute should that never happen.
    nextAt: new Date(Date.now() + 60_000),
  })
  createAuditEntry({ orgId: req.orgId, userId: req.inviter.id, action: 'create', module: 'admin', entityType: 'invite', entityId: proposalId, entityName: targetEmail })
  return sentAndAnswered(proposalId, targetEmail, extra.existingMember === true)
}

/** The item sent at once, through the worker's own sender, for a few seconds at most, and what the administrator is told. */
async function sentAndAnswered(proposalId: string, targetEmail: string, member: boolean): Promise<RouteAnswer> {
  const outcome = await sendNow(proposalId)
  const item = await Outbox.findById(proposalId, { state: 1, answer: 1, lastError: 1 }).lean<{ state: string; answer?: Record<string, unknown>; lastError?: string }>().exec()
  return answerOf(proposalId, targetEmail, item, outcome === 'no_token', member)
}

// ── #1412: a member's invitation the cloud may still hold, renewed ─────────────────────────────────

/** The reason a renewal waits, on the route's answer (`settings.inviteResult.waitReasons.revoke_first`). */
export const REVOKE_FIRST = 'revoke_first'
/**
 * #1412 mend 1: the reason a renewal waits when the revoke was answered `already_accepted`
 * (`settings.inviteResult.waitReasons.accepted_first`): the old invitation's join is still to be listed, refused here
 * (`withdrawn`) and the refusal taken by the cloud.
 */
export const ACCEPTED_FIRST = 'accepted_first'

/**
 * #1412: the filter that still matches a member's item that stands only because the cloud may hold its invitation live,
 * or null: withdrawn while its revoke is owed or was never answered (`given_up`), or never answered for good (`failed`
 * with no answer: the cloud may have recorded it). Such an item can be renewed ({@link renewMemberItem}); any other that
 * stands (waiting, live, accepted) cannot.
 */
function renewableItem(item: any): Record<string, unknown> | null {
  // #1412 mend 1 (F1): withdrawn, and its revoke answered `already_accepted`: the old invitation's join is still to be
  // refused here and that refusal taken (until then the cloud lists it), with no join recorded yet or one refused and
  // not yet taken. Only then is it spent ({@link spentItem}); mend 2: a refusal never taken is spent too once it is
  // JOIN_GONE_MS old (the cloud ended the join), so the renewal kept here goes on the outbox's tick.
  if (item.state === 'withdrawn' && item.revoke?.state === 'done' && !revokeConfirmed(item.revoke)) {
    const unconfirmed = { state: 'withdrawn', 'revoke.state': 'done', ...REVOKE_UNCONFIRMED }
    if (!item.join) return { ...unconfirmed, join: { $exists: false } }
    if (item.join.outcome === 'refused' && !item.join.ackedAt) return { ...unconfirmed, 'join.outcome': 'refused', 'join.ackedAt': { $exists: false } }
    return null
  }
  if (item.join) return null
  const noJoin = { join: { $exists: false } }
  if (item.state === 'withdrawn' && (item.revoke?.state === 'owed' || item.revoke?.state === 'given_up')) return { ...noJoin, state: 'withdrawn', 'revoke.state': item.revoke.state }
  if (item.state === 'failed' && !item.answer) return { ...noJoin, state: 'failed', answer: { $exists: false } }
  return null
}

/**
 * #1412: a member's invitation renewed while the cloud may still hold the one before it. The two share one id (the
 * membership's: the join comes back to it), and a revoke names that id, so the order is what keeps them apart: the
 * revoke of the old one goes FIRST, and the new one is proposed only once the cloud said nothing live is left under the
 * id ({@link renewSpent}). The owed revoke still goes, and can never reach the
 * cloud after the new proposal, so it never cancels it; the cloud then lets the new proposal take the id of its spent
 * row (`invite-relay.service.ts#SPENT_MEMBER_ROW`).
 *
 * The request is kept on the item (`renewal`: message 1 of the new invitation, as the route made it), and a later one
 * replaces it. A revoke never answered is asked again (`revoke.armedAt`: its 45 days count from now); an item never
 * answered is withdrawn now, its revoke owed. Tried at once; otherwise the outbox's ticks finish it
 * (`outbox-worker.ts#outboxTick`: the revoke, then {@link renewSpentItems}, then the send). Null when the item
 * is not one of these (the route answers `member_invited`).
 */
export async function renewMemberItem(req: Omit<InvitationRequest, 'assignRoleId' | 'targetEmail'>, member: HeldMember, opts: { now?: Date; fetchImpl?: typeof fetch } = {}): Promise<RouteAnswer | null> {
  const now = opts.now ?? new Date()
  const refused = memberRequestRefusal(req)
  if (refused) return refused
  const item: any = await Outbox.findOne({ _id: member.id, kind: 'invite', orgId: req.orgId }).lean().exec()
  if (!item) return null
  const filter = renewableItem(item)
  if (!filter) return null
  const extra: Extra = { existingMember: true, ...(member.iid ? { memberIid: member.iid } : {}) }
  // #1464 mend 1 (F2): the renewal names the invitation it renews, the item's own.
  const renewal = { payload: await messageOf(req, member.id, member.address, member.roleId, extra, invitationOf(item).offerId), by: req.inviter.id, at: now }
  const armed = { state: 'owed', byIid: req.inviter.iid, attempts: 0, nextAt: now, armedAt: now }
  const set = item.state === 'failed'
    ? { state: 'withdrawn', withdrawnAt: now, withdrawnBy: req.inviter.id, revoke: armed, renewal }
    : item.revoke.state === 'given_up' ? { revoke: armed, renewal } : { renewal }
  const written = await Outbox.updateOne({ _id: member.id, kind: 'invite', orgId: req.orgId, ...filter }, { $set: set, $unset: { leaseUntil: 1 } }).exec()
  // Moved on meanwhile (a round took it, the cloud answered it): the route answers as for any item that stands.
  if (!written.matchedCount) return null
  createAuditEntry({ orgId: req.orgId, userId: req.inviter.id, action: 'create', module: 'admin', entityType: 'invite', entityId: member.id, entityName: member.address })
  // The revoke, at once when it is due: when the cloud confirms, the new invitation is proposed and sent in this request.
  if ((await revokeOne(now, opts.fetchImpl, member.id)) === 'done' && (await renewSpent(member.id, now))) {
    return sentAndAnswered(member.id, member.address, true)
  }
  // #1412 mend 1 (F1): a revoke answered `already_accepted` waits for the old join's refusal, not for the cloud.
  const after: any = await Outbox.findOne({ _id: member.id, kind: 'invite', orgId: req.orgId }, { revoke: 1 }).lean().exec()
  const accepted = after?.revoke?.state === 'done' && !revokeConfirmed(after.revoke)
  return { status: 202, body: { state: 'waiting', code: 'waiting', message: accepted ? WORDS.renewal_accepted : WORDS.renewal, id: member.id, targetEmail: member.address, reason: accepted ? ACCEPTED_FIRST : REVOKE_FIRST } }
}

/**
 * #1412: the renewal an item keeps ({@link renewMemberItem}) takes its place once the item is spent ({@link spentItem}:
 * its revoke confirmed, or its join refused and that refusal taken; mend 1: never on a revoke answered `already_accepted`): the item becomes the new invitation, queued, under the
 * same id, in one conditional replace of the item as read. True when it did.
 */
export async function renewSpent(id: string, now = new Date()): Promise<boolean> {
  const item: any = await Outbox.findOne({ _id: id, kind: 'invite', renewal: { $exists: true } }).lean().exec()
  if (!item) return false
  const spent = spentItem(item, now)
  if (!spent) return false
  const fresh = { _id: id, orgId: item.orgId, kind: 'invite', payload: item.renewal.payload, state: 'queued', attempts: 0, nextAt: now, createdAt: now, updatedAt: now }
  const r = await Outbox.replaceOne({ _id: id, kind: 'invite', ...spent, 'renewal.at': item.renewal.at }, fresh, { timestamps: false }).exec()
  return r.modifiedCount === 1
}

/** #1412: the items whose renewal waits, each put in place once spent (the outbox's tick). */
export async function renewSpentItems(now = new Date()): Promise<number> {
  // #1412 mend 2: the oldest renewals first, in a fixed order: one is never passed over for good by newer ones, and
  // each that waits leaves once it is spent (its revoke, its join's refusal, or the day past the cloud's wait).
  const waiting: any[] = await Outbox.find({ kind: 'invite', renewal: { $exists: true } }, { _id: 1 }).sort({ 'renewal.at': 1, _id: 1 }).limit(50).lean().exec()
  let renewed = 0
  for (const w of waiting) if (await renewSpent(String(w._id), now)) renewed++
  return renewed
}

/**
 * What the administrator is told of an item just sent: recorded (200), the cloud's refusal passed on
 * with what came with it, or waiting (202) with the reason when there is one. The item leaves on a later round.
 * B40: a member's invitation (`member`) is told without its link, whatever the cloud gave: whoever opens it takes that
 * membership, so it goes only by mail to the member's address.
 */
function answerOf(id: string, targetEmail: string, item: { state: string; answer?: Record<string, unknown>; lastError?: string } | null, noToken: boolean, member: boolean): RouteAnswer {
  const { status, link, ...answer } = item?.answer ?? {}
  if (item?.state === 'sent') {
    return { status: 200, body: { state: 'recorded', id, targetEmail, inviteId: answer.inviteId, expiresAt: answer.expiresAt, mail: answer.mail, ...mailReasonOf(answer), ...(member ? {} : { link }) } }
  }
  if (item?.state === 'failed' && typeof status === 'number') {
    // An answer the cloud gave as a success but this server does not understand is still not an invitation.
    return { status: status >= 400 ? status : 502, body: { ...answer, id, targetEmail } }
  }
  const reason = noToken ? CLOUD_UNREACHABLE : item?.lastError?.split(':')[0]
  return { status: 202, body: { state: 'waiting', code: 'waiting', message: WORDS.waiting, id, targetEmail, ...(reason ? { reason } : {}) } }
}
