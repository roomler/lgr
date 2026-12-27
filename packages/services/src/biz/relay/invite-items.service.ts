import { config } from 'config'
import { Identity, Org, Outbox, User } from 'db/models'
import { paginateQuery } from '../../utils/pagination.js'
import { createAuditEntry } from '../audit-log.service.js'
import { ACCEPTED_FIRST, REVOKE_FIRST, refusal, revokeConfirmed, waitEnded, type RouteAnswer } from './invite-proposal.service.js'
import { CLOUD_TOO_OLD, CLOUD_UNREACHABLE, mailReasonOf } from './outbox-invite.js'
import { invitationOf, postRevoke } from './outbox-revoke.js'
import { GIVE_UP_DAYS, LEASE_MS, SEND_NOW_TIMEOUT_MS, readNodeToken } from './outbox-worker.js'

/**
 * FR-20.42 (B29, the server's half): on a LINKED server the invitations are the server's own `invite`
 * outbox items (`invite-proposal.service.ts` writes them). Its list reads them here, never the
 * invitation rows: a row such a server holds admits nobody.
 */

/** What this server knows of an invitation it proposed. The words are `settings.inviteResult`'s. */
export type ListedState = 'waiting' | 'active' | 'expired' | 'refused' | 'not_sent' | 'withdrawn' | 'joined' | 'join_refused' | 'join_waiting'

/** Why an item waits (`<reason>: <detail>` in its `lastError`), as the worker writes it. */
const WAIT_REASONS = new Set([CLOUD_UNREACHABLE, CLOUD_TOO_OLD, 'rate_limited', 'not_home', 'clone_alarm'])
const GAVE_UP = `Not sent in ${GIVE_UP_DAYS} days: `

function reasonOf(lastError: unknown): string | undefined {
  if (typeof lastError !== 'string') return undefined
  const reason = (lastError.startsWith(GAVE_UP) ? lastError.slice(GAVE_UP.length) : lastError).split(':')[0]
  return WAIT_REASONS.has(reason) ? reason : undefined
}

/**
 * One item as the list shows it:
 * - `waiting`: not answered yet, with its last reason when it has one;
 * - `active`: recorded by the cloud, with the expiry, whether the mail went (`mailReason`: why not, #1674), and the
 *   link (B40: never the link of a member's invitation, `existingMember`: whoever opens it takes that membership, so it
 *   goes only by mail);
 * - `expired`: recorded and past its expiry (the link is gone with it);
 * - `refused`: the cloud's refusal, by its code;
 * - `not_sent`: no answer in {@link GIVE_UP_DAYS} days, never sent again, with its last reason;
 * - `withdrawn`: by an administrator of this server.
 *
 * Ahead of them, what became of the join of an invitation the person accepted (the item's `join`, written by
 * `identity/member-join-take.service.ts`), unless the item is withdrawn:
 * - `joined`: a member here since `joinedAt`; `withoutRole` when the membership was made without one and,
 *   when `roleless` is given (the list reads it now), only while it still has none;
 * - `join_refused`: this server refused the join, by its `reason`;
 * - `join_waiting`: the join waits here since `waitingSince`, by its `reason`, until a person ends it. #1412: a member
 *   whose person holds memberships of other organisations here waits for those to accept (`member_others`), and
 *   `waitsFor` says which ({@link waitsForOf}). Mend 1 (F2): `ended` once the cloud has ended that acceptance
 *   (`invite-proposal.service.ts#waitEnded`): nobody waits any more, and the member can be invited again.
 *
 * #1412: a withdrawn member's item says when a renewal waits (`renewal`), and for what (`renewalReason`): the cloud's
 * confirmation of the withdrawal (`revoke_first`), or, the revoke answered `already_accepted`, the old join's refusal
 * here and the cloud taking it (`accepted_first`, mend 1).
 */
export function listedInvite(item: any, now: Date, name?: string, roleless?: boolean, waitsFor?: WaitsFor): Record<string, unknown> {
  const p = item.payload ?? {}
  const a = item.answer ?? {}
  const row = {
    id: item._id,
    targetEmail: p.targetEmail,
    assignRoleId: p.assignRoleId,
    ...(p.roleLabel ? { roleLabel: p.roleLabel } : {}),
    invitedBy: { iid: p.inviterIid, ...(name ? { name } : {}) },
    createdAt: item.createdAt,
  }
  const join = item.state === 'withdrawn' ? undefined : item.join
  if (join?.outcome === 'joined') return { ...row, state: 'joined', joinedAt: join.at, ...(join.withoutRole && roleless !== false ? { withoutRole: true } : {}) }
  if (join?.outcome === 'refused') return { ...row, state: 'join_refused', reason: join.reason }
  if (join?.outcome === 'waiting') {
    if (waitEnded(join, now)) return { ...row, state: 'join_waiting', reason: join.reason, waitingSince: join.at, ended: true }
    return { ...row, state: 'join_waiting', reason: join.reason, waitingSince: join.at, ...(waitsFor ? { waitsFor } : {}) }
  }
  switch (item.state) {
    case 'withdrawn':
      // `revoke`: whether the cloud, which may hold it, is still to be told (`owed`), was told (`done`), or never answered (`given_up`).
      return {
        ...row, state: 'withdrawn', ...(item.withdrawnAt ? { withdrawnAt: item.withdrawnAt } : {}), ...(item.revoke?.state ? { revoke: item.revoke.state } : {}),
        ...(item.renewal ? { renewal: true, renewalReason: item.revoke?.state === 'done' && !revokeConfirmed(item.revoke) ? ACCEPTED_FIRST : REVOKE_FIRST } : {}),
      }
    case 'sent': {
      const ended = new Date(a.expiresAt).getTime() <= now.getTime()
      return { ...row, state: ended ? 'expired' : 'active', expiresAt: a.expiresAt, mail: a.mail, ...mailReasonOf(a), ...(ended || p.existingMember === true ? {} : { link: a.link }) }
    }
    case 'failed':
      return typeof a.code === 'string'
        ? { ...row, state: 'refused', code: a.code }
        : { ...row, state: 'not_sent', reason: reasonOf(item.lastError) ?? CLOUD_UNREACHABLE }
    default: {
      const reason = reasonOf(item.lastError)
      return { ...row, state: 'waiting', ...(reason ? { reason } : {}) }
    }
  }
}

/**
 * Of the items whose join made the membership without a role, those whose membership still has none: read
 * now, in one query for them all. The item's record keeps the moment of the join and is not rewritten.
 */
async function stillRoleless(items: any[]): Promise<Set<string>> {
  const made = items.filter(i => i.state !== 'withdrawn' && i.join?.outcome === 'joined' && i.join.withoutRole)
  if (!made.length) return new Set()
  const orgIds = [...new Set(made.map(i => String(i.orgId)))]
  const members = await User.find({ _id: { $in: made.map(i => i._id) }, orgId: { $in: orgIds }, roleId: null }, { _id: 1 }).lean().exec()
  return new Set(members.map(m => String(m._id)))
}

/** #1412: the other organisations a member's join waits for: their names where the viewer may see them, and how many more. */
export interface WaitsFor {
  orgs: string[]
  others: number
  /**
   * #1412 mend 1: the member holds other memberships here that are not active. The wait counts them all the same (fail
   * closed: the local person goes only with every membership), but they are neither named nor counted, so the list
   * says only that the wait is for the person's other memberships, never that nobody is left.
   */
  inactive?: true
}

/**
 * #1412: for each member's item whose join waits for the member's other organisations here (`member_others`): the
 * organisations of the item's local person's other ACTIVE memberships. Read now, as the list is. A wait the cloud ended
 * (mend 1, `waitEnded`) waits for nobody and gets none.
 *
 * Which of them are NAMED follows FR-27's visibility of an organisation: a person sees the name of an organisation they
 * are an active member of (the one org list they get, `/auth/orgs`), never another's. So the viewer (the session's
 * person) is told the names of the organisations they belong to that are still to accept (each one's own list shows
 * them its join), and of the rest only how many: an administrator of one tenant learns no other tenant's name from a
 * member they share, only that the member's other memberships here have to agree too, which the wait cannot be
 * understood without. Mend 1 (N2): that count is a constant of the member's active memberships, the organisations the
 * viewer is no member of, whether or not they accepted: it never moves with another tenant's acceptance, which it
 * would otherwise tell. Other memberships that are not active still hold the wait (`decideTogether` counts every
 * membership: fail closed) and are only flagged (`inactive`); `{ orgs: [], others: 0 }` without it is nobody left.
 */
async function waitsForOf(items: any[], now: Date, viewerIid?: string): Promise<Map<string, WaitsFor>> {
  const out = new Map<string, WaitsFor>()
  const waiting = items.filter(i => i.state !== 'withdrawn' && i.join?.outcome === 'waiting' && i.join.reason === 'member_others' && !waitEnded(i.join, now))
  for (const i of waiting) {
    // Read across the organisations of one person, by their id: only names the viewer may see, and a count, leave here.
    const row: any = await User.findOne({ _id: i._id, orgId: i.orgId }, { identityId: 1 }).lean().exec()
    if (!row?.identityId) continue
    const others: any[] = await User.find({ identityId: row.identityId, _id: { $ne: i._id }, isActive: true }, { orgId: 1 }).lean().exec()
    const orgIds = [...new Set(others.map(o => String(o.orgId)))]
    const mine = viewerIid && orgIds.length
      ? [...new Set((await User.find({ identityId: viewerIid, isActive: true, orgId: { $in: orgIds } }, { orgId: 1 }).lean().exec()).map((m: any) => String(m.orgId)))]
      : []
    // Of the viewer's own organisations, those still to accept: a membership there whose item holds no join of the same
    // cloud person waiting for the same reason.
    const inMine = others.filter(o => mine.includes(String(o.orgId)))
    const theirs: any[] = inMine.length ? await Outbox.find({ _id: { $in: inMine.map(o => String(o._id)) }, kind: 'invite' }, { orgId: 1, state: 1, join: 1 }).lean().exec() : []
    const agreed = (o: any) => theirs.some(t => t._id === String(o._id) && String(t.orgId) === String(o.orgId) && t.state !== 'withdrawn'
      && t.join?.outcome === 'waiting' && t.join.reason === 'member_others' && t.join.iid === i.join.iid)
    const toAccept = [...new Set(inMine.filter(o => !agreed(o)).map(o => String(o.orgId)))]
    const named: any[] = toAccept.length ? await Org.find({ _id: { $in: toAccept } }, { name: 1 }).lean().exec() : []
    const inactive = await User.exists({ identityId: row.identityId, _id: { $ne: i._id }, isActive: { $ne: true } }).exec()
    out.set(String(i._id), { orgs: named.map(o => String(o.name ?? '')).filter(Boolean).sort(), others: orgIds.length - mine.length, ...(inactive ? { inactive: true as const } : {}) })
  }
  return out
}

/** The items as listed, each with the name of the person who asked, and a membership without a role said so while it has none. */
async function shown(items: any[], now: Date, viewerIid?: string): Promise<Array<Record<string, unknown>>> {
  const iids = [...new Set(items.map(i => i.payload?.inviterIid).filter((iid: unknown) => typeof iid === 'string' && /^[0-9a-f]{24}$/i.test(iid)))]
  const people = iids.length ? await Identity.find({ _id: { $in: iids } }, { firstName: 1, lastName: 1 }).lean().exec() : []
  const names = new Map(people.map((p: any) => [String(p._id), `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim()]))
  const roleless = await stillRoleless(items)
  const waits = await waitsForOf(items, now, viewerIid)
  return items.map(i => listedInvite(i, now, names.get(String(i.payload?.inviterIid)) || undefined, roleless.has(String(i._id)), waits.get(String(i._id))))
}

/** The list of a linked server: its org's invite items, newest first, in pages as every list. `viewerIid`: the session's person. */
export async function listInvitations(orgId: string, query: Record<string, unknown>, now = new Date(), viewerIid?: string) {
  const result = await paginateQuery(Outbox, { orgId, kind: 'invite' }, { page: query.page, size: query.size }, { sortBy: 'createdAt', sortOrder: 'desc' })
  const invites = await shown(result.items, now, viewerIid)
  return { ...result, items: invites, invites }
}

/** Who withdraws: their membership, and the person the cloud must know when it is told. */
export interface Withdrawer {
  id: string
  iid?: string
}

/**
 * A proposal may still be on its way when its item is withdrawn: one that a round or the route sent and
 * that is not answered yet. The revoke waits out the worker's lease, longer than any send may take, so
 * that it reaches the cloud after such a proposal, never before it (the cloud would answer that it holds
 * none, which ends the revoke, and then record the proposal).
 */
const REVOKE_AFTER_MS = LEASE_MS

/** Not answered yet: waiting, being sent, or given up unanswered (the cloud may have recorded it all the same). */
const UNANSWERED = { $or: [{ state: { $in: ['queued', 'sending'] } }, { state: 'failed', answer: { $exists: false } }] }

/**
 * `DELETE /api/org/:orgId/invite/:id` on a linked server: an item not answered yet is withdrawn, kept and
 * never sent again. One that was ever sent (`attempts`) may have been recorded without the answer
 * arriving: the worker's rounds ask the cloud to revoke it (`revokeOne`), in the name of the session's
 * person. One the cloud recorded needs the link ({@link revokeRecorded}); one it refused holds nothing to
 * withdraw (409 `invite_refused`); a withdrawn one is answered as it stands. One whose person joined here
 * is refused 409 `already_accepted`; one whose join waits here is withdrawn here alone, and the next round
 * refuses the join as `withdrawn`. `null`: this org has no invite item of that id.
 */
export async function withdrawInvitation(orgId: string, id: string, by: Withdrawer, opts: CallOptions = {}): Promise<RouteAnswer | null> {
  const now = opts.now ?? new Date()
  // An item moves on while it is read (a round takes it, the cloud answers it): read again and decide on what it is then.
  for (let look = 0; look < 3; look++) {
    const item: any = await Outbox.findOne({ _id: id, orgId, kind: 'invite' }).lean().exec()
    if (!item) return null
    if (item.state === 'withdrawn') {
      // #1412: a renewal that waits is withdrawn in its turn: the item stays as the withdrawal left it.
      if (item.renewal) {
        const after: any = await Outbox.findOneAndUpdate({ _id: item._id, kind: 'invite', state: 'withdrawn', 'renewal.at': item.renewal.at }, { $unset: { renewal: 1 } }, { new: true }).lean().exec()
        if (!after) continue
        createAuditEntry({ orgId, userId: by.id, action: 'revoke', module: 'admin', entityType: 'invite', entityId: id, entityName: after.payload?.targetEmail })
        return { status: 200, body: { invite: (await shown([after], now))[0] } }
      }
      return { status: 200, body: { invite: (await shown([item], now))[0] } }
    }
    // The person joined here: nothing is left to withdraw.
    if (item.join?.outcome === 'joined') return refusal(409, 'already_accepted')
    // The person accepted and the join waits here: lgrai.app holds the acceptance, so it is withdrawn here alone,
    // and the next round refuses the join as withdrawn, which tells lgrai.app.
    const joinWaits = item.join?.outcome === 'waiting'
    if (!joinWaits) {
      // Recorded, whether or not its expiry has passed by this server's clock: only the cloud can end it.
      if (item.state === 'sent') return revokeRecorded(item, by, now, opts)
      if (item.answer) return refusal(409, 'invite_refused')
      if (item.attempts > 0 && !by.iid) return refusal(403, 'inviter_unknown')
    }
    const withdrawn = { state: 'withdrawn', withdrawnAt: now, withdrawnBy: by.id }
    const owed = !joinWaits && item.attempts > 0
    const after: any = await Outbox.findOneAndUpdate(
      joinWaits
        ? { _id: item._id, kind: 'invite', state: item.state, 'join.outcome': 'waiting' }
        : { _id: item._id, kind: 'invite', ...UNANSWERED, attempts: item.attempts > 0 ? { $gt: 0 } : 0 },
      {
        $set: owed ? { ...withdrawn, revoke: { state: 'owed', byIid: by.iid, attempts: 0, nextAt: new Date(now.getTime() + REVOKE_AFTER_MS) } } : withdrawn,
        $unset: { leaseUntil: 1 },
      },
      { new: true },
    ).lean().exec()
    if (!after) continue
    createAuditEntry({ orgId, userId: by.id, action: 'revoke', module: 'admin', entityType: 'invite', entityId: id, entityName: after.payload?.targetEmail })
    return { status: 200, body: { invite: (await shown([after], now))[0] } }
  }
  return null
}

export interface CallOptions {
  now?: Date
  fetchImpl?: typeof fetch
  /** How long the route waits for the cloud's answer. */
  timeoutMs?: number
}

/**
 * An item the cloud recorded ends only by the cloud's revoke (message 2), asked at once in the name of
 * the session's person. It is withdrawn here when the cloud says nothing live remains under its id
 * (`revoked`, `unknown_proposal`); otherwise nothing changes: `already_accepted` and the cloud's other
 * refusals are passed on, and a cloud not reached is 503 `cloud_unreachable`, to be tried again.
 */
async function revokeRecorded(item: any, by: Withdrawer, now: Date, { fetchImpl = fetch, timeoutMs = SEND_NOW_TIMEOUT_MS }: CallOptions): Promise<RouteAnswer> {
  if (!by.iid) return refusal(403, 'inviter_unknown')
  const token = readNodeToken(config.outbox.tokenFile, now.getTime())
  if (!token) return refusal(503, 'cloud_unreachable')
  const v = await postRevoke(token, { proposalId: item._id, orgId: String(item.orgId), byIid: by.iid, ...invitationOf(item) }, { fetchImpl, timeoutMs })
  if (v.verdict === 'unreachable') return refusal(503, 'cloud_unreachable')
  if (v.verdict !== 'revoked') {
    const { status, ...answer } = v.answer
    const code = v.verdict === 'accepted' ? 409 : v.status
    // An answer the cloud gave as a success but this server does not understand revokes nothing.
    return { status: code >= 400 ? code : 502, body: { ...answer, id: item._id } }
  }
  const after: any = await Outbox.findOneAndUpdate(
    { _id: item._id, kind: 'invite', state: 'sent' },
    { $set: { state: 'withdrawn', withdrawnAt: now, withdrawnBy: by.id, revoke: { state: 'done', byIid: by.iid, attempts: 1, nextAt: now, answer: v.answer, doneAt: now } } },
    { new: true },
  ).lean().exec()
  // Withdrawn by another request meanwhile: answered as it stands.
  const shownItem = after ?? (await Outbox.findById(item._id).lean().exec())
  if (after) createAuditEntry({ orgId: String(item.orgId), userId: by.id, action: 'revoke', module: 'admin', entityType: 'invite', entityId: String(item._id), entityName: item.payload?.targetEmail })
  return { status: 200, body: { invite: (await shown([shownItem], now))[0] } }
}
