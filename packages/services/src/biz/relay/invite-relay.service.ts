import { nanoid } from 'nanoid'
import { config } from 'config'
import { Identity, Invite, MirrorState, Org, RelayReceipt, User } from 'db/models'
import { homeOf } from 'db/home/home'
import { inviteUrl, isEmailAddress, mailInvite } from '../invite-email.service.js'
import { normalizeEmail } from '../identity/email.js'
import { settleJoin } from '../identity/member-join.service.js'
import { relayEnabled } from './mail-relay.service.js'

/**
 * FR-20.42 (B29, the cloud's half): an invitation that an administrator made on a linked server.
 * The server proposes it; global checks the server, the organisation and the inviter, records it and
 * mails it from its own template and sender. Global only.
 *
 * What a server cannot make global do:
 * - act for an organisation that does not live on it now: the registration is read on every call
 *   (`NodeAuth`), a clone alarm refuses, and the org's home record is read fresh and must name this
 *   server, active, before anything of the org is read or written;
 * - invite in the name of someone global does not know as an active member there ({@link inviterOf});
 * - put a word of its own into the mail: the org's name is global's row, the inviter's name global's
 *   person, and the role is never judged and never mailed.
 *
 * FR-20.132 (#1674): "Mail" of the Servers page ({@link relayEnabled}) governs these mails too. Off for the org on this
 * server, a newcomer's invitation is recorded and NOT mailed: the answer says why (`mailReason`) and has its link, which
 * the administrator hands over, so a shop whose mail is off (the default at Control) still takes people on. A member's
 * (B40) is refused `relay_disabled`: its link is shown to nobody, so without the mail nobody would ever receive it.
 *
 * ⚠ No refusal here is 404: a 404 from these routes means the cloud does not have them, which is how
 * a server of a newer release tells an older cloud.
 */

export interface ProposeInviteBody {
  proposalId: string
  orgId: string
  inviterIid: string
  targetEmail: string
  assignRoleId?: string
  roleLabel?: string
  expiresInHours?: number
  /** B40: `proposalId` is the id of a membership the server holds already, whose person global never sanctioned. */
  existingMember?: boolean
  /**
   * B40, with `existingMember`: the person that membership names on the server, when it names one. Global refuses one it
   * knows (`member_person_known`): that person has their account here, and their membership is linked by the pages.
   */
  memberIid?: string
  /**
   * #1464: the invitation's own id, which the server minted for this message. `proposalId` is shared by every invitation
   * of one membership (B40), so a revoke names the invitation by this ({@link revokeInvite}), and a repeat is answered by
   * it ({@link repeatOf}). Absent from a server before #1464: such a message is handled as before.
   */
  offerId?: string
  /**
   * #1464 mend 1 (F2), a member's invitation only: the invitation this one renews, the `offerId` of the one before it,
   * which the server holds withdrawn or spent. Should the cloud hold THAT one live (B29's race: its revoke was answered
   * `unknown_proposal` and the proposal arrived after), this one replaces it ({@link strayToReplace}). Absent: as before.
   */
  replacesOfferId?: string
}

export type InviteRelayAnswer =
  | { status: 200; body: Record<string, unknown> }
  | { status: 403 | 409 | 422 | 429 | 503; body: { code: string; message: string; [k: string]: unknown } }

function refuse(status: 403 | 409 | 422 | 429 | 503, code: string, message: string, extra: Record<string, unknown> = {}): InviteRelayAnswer {
  return { status, body: { code, message, ...extra } }
}

/**
 * The server and the org it names, checked before anything of the org is read: no clone alarm, the
 * org is registered on this server, and its home record, read fresh, names this server, active. A
 * state of freezing, frozen or moving is not home.
 */
async function tenancyRefusal(node: any, orgId: string): Promise<InviteRelayAnswer | null> {
  if (node.cloneAlarm?.at) return refuse(409, 'clone_alarm', 'Another machine is connected as this server: nothing is relayed until an administrator registers the real one again.')
  if (!(node.orgIds ?? []).some((id: unknown) => String(id) === orgId)) return refuse(403, 'org_not_on_node', 'This server does not serve that organization.')
  const home = await homeOf(orgId, { fresh: true })
  if (home.home !== String(node._id) || home.state !== 'active') return refuse(409, 'not_home', 'That organization does not live on this server now.')
  return null
}

/**
 * Who global acts for when a server says that `iid` invited: an active person with an active
 * membership in the org, in global's copy of its people. The one place this is decided. The role is
 * never judged here: roles are the home's, and the server checked the permission.
 */
export async function inviterOf(orgId: string, iid: string): Promise<{ identityId: unknown; memberId: unknown; name: string } | null> {
  const person: any = await Identity.findOne({ _id: iid, isActive: true }, { firstName: 1, lastName: 1, email: 1 }).lean().exec()
  if (!person) return null
  const member: any = await User.findOne({ orgId, identityId: person._id, isActive: true }, { _id: 1 }).lean().exec()
  if (!member) return null
  const name = `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() || person.email
  return { identityId: person._id, memberId: member._id, name }
}

/** A role's name as a server shows it: letters of any script, digits and spaces, at most 120 characters. */
export const ROLE_LABEL = /^[\p{L}\p{M}\p{Nd} ]{1,120}$/u
/** An invitation a server proposes without saying how long it lasts. */
export const DEFAULT_EXPIRY_HOURS = 168

/**
 * The address is a member of the org in global's copy, whether that membership is active or ended:
 * by its person, or by the membership's own address (a member not yet linked to a person). `except`: the
 * membership the invitation names (B40), which is the one the address is for.
 */
async function isMemberAlready(orgId: string, address: string, except?: string): Promise<boolean> {
  const person: any = await Identity.findOne({ email: address }, { _id: 1 }).lean().exec()
  if (person && await User.exists({ orgId, identityId: person._id }).exec()) return true
  return !!(await User.exists({ orgId, email: address, ...(except ? { _id: { $ne: except } } : {}) }).collation({ locale: 'en', strength: 2 }).exec())
}

/**
 * The id a proposal names, against global's copy of the memberships. A new person's id is no membership, in
 * any org. B40: a membership the server held before B29 (`existingMember`) may be one, of THIS org and naming
 * no person; at the Control link level global has no copy of it at all. One that names a person has the
 * person global sanctioned already: there is nothing to give it, and the answer is `already_member`.
 *
 * ⚠ Global's copy can name no person while the server's membership names one global knows (a membership made for a
 * known person outside a join, whose link the mirror dropped). Accepting would give that person's membership to
 * whoever holds the address invited, so a flagged proposal names the person (`memberIid`), and one global knows is
 * refused, whatever the copy says or whether there is one: `member_person_known`.
 */
async function memberIdRefusal(body: ProposeInviteBody): Promise<InviteRelayAnswer | null> {
  if (body.existingMember === true && body.memberIid !== undefined) {
    if (!/^[0-9a-f]{24}$/.test(body.memberIid) || (await Identity.exists({ _id: body.memberIid }).exec())) {
      return refuse(409, 'member_person_known', 'That member\'s person has an account on lgrai.app already: they sign in with it, and their membership is linked from there.')
    }
  }
  // Mend 4: the check above runs only when the server names the person. A membership whose page named one (the mirror
  // dropped the link, `MirrorState.unlinkedMembers`) must be proposed with it: a proposal that leaves it out is refused.
  if (body.existingMember === true && body.memberIid === undefined && (await MirrorState.exists({ orgId: body.orgId, unlinkedMembers: body.proposalId }).exec())) {
    return refuse(409, 'member_person_untold', 'The organization\'s server holds a person for that membership and did not name them: nothing was recorded.')
  }
  const held: any = await User.findOne({ _id: body.proposalId }, { orgId: 1, identityId: 1 }).lean().exec()
  if (!held) return null
  if (body.existingMember !== true || String(held.orgId) !== body.orgId) return refuse(409, 'member_id_taken', 'That id is a membership already.')
  // Its person is a member here already: they sign in with their lgrai.app account.
  if (held.identityId != null) return refuse(409, 'already_member', 'That member is a member of the organization on lgrai.app already.')
  return null
}

/**
 * The org's live invitation for this address under another proposal: one a server proposed, still
 * active and not expired, or accepted with its join waiting for the server, past its expiry too. One
 * address has one live invitation per org. A join that no server took is settled first (B29,
 * `settleJoin`): once it has ended, it holds the address no longer.
 */
async function liveInvitationOf(orgId: string, address: string, proposalId: string, now: Date): Promise<any> {
  const live: any = await Invite.findOne(
    {
      orgId, targetEmail: address, origin: 'node', proposalId: { $ne: proposalId },
      $or: [{ status: 'active', expiresAt: { $gt: now } }, { 'join.state': 'accepted' }],
    },
    { _id: 1, proposalId: 1, expiresAt: 1, orgId: 1, join: 1 },
  ).lean().exec()
  if (live?.join?.state === 'accepted' && (await settleJoin(live, now))?.state !== 'accepted') {
    return liveInvitationOf(orgId, address, proposalId, now)
  }
  return live
}

/**
 * The server's mail budget (`config.relay`), which invitations share with relayed mail: both are
 * counted from global's receipts of what it mailed for the server, so either one spends the other's.
 */
async function mailBudgetRefusal(nodeId: string, now: Date): Promise<InviteRelayAnswer | null> {
  const [lastHour, lastDay] = await Promise.all([
    RelayReceipt.countDocuments({ nodeId, at: { $gte: new Date(now.getTime() - 3600_000) } }),
    RelayReceipt.countDocuments({ nodeId, at: { $gte: new Date(now.getTime() - 86_400_000) } }),
  ])
  if (lastHour < config.relay.mailPerHour && lastDay < config.relay.mailPerDay) return null
  const retryAfterSecs = lastHour >= config.relay.mailPerHour ? 3600 : 6 * 3600
  return refuse(429, 'rate_limited', `This server has had ${lastHour} mails in the last hour and ${lastDay} today sent through lgrai.app, its limit.`, { retryAfterSecs })
}

/**
 * An invitation's receipt: what makes it count against the server's mail budget. Its id cannot be a
 * relayed mail's (`<node>:<outbox id>`, which never holds a `/`), so the relay's dedupe never meets it.
 * `key`: the proposal's id, and for a member's invitation that replaced a spent one (B40) the row's id after it.
 */
async function spendMailBudget(nodeId: string, orgId: string, key: string, now: Date): Promise<void> {
  await RelayReceipt.create({ _id: `${nodeId}:invite/${key}`, nodeId, orgId, kind: 'mail', state: 'sent', at: now }).catch((e: any) => {
    if (e?.code !== 11000) throw e
  })
}

/** The org's mail through lgrai.app is off for this server: a member's refusal, and why a newcomer's was not mailed. */
const RELAY_DISABLED = 'relay_disabled'

/**
 * What route 1 answers for a recorded invitation, the first time and every time after. B40: never the link of one that
 * names a membership (`existingMember`): whoever opens it can take that membership, so it goes only by mail, to the
 * member's address, and never to the inviter, who could otherwise accept it with an account of their own at that address.
 */
function recorded(row: any, outcome: unknown = row.mailOutcome): InviteRelayAnswer {
  // `mail` keeps its two words, which every server knows: why it did not go stands beside it, and an older one drops it.
  const mail = outcome === 'sent' ? 'sent' : 'not_sent'
  const why = outcome === RELAY_DISABLED ? { mailReason: RELAY_DISABLED } : {}
  return { status: 200, body: { state: 'recorded', inviteId: String(row._id), expiresAt: row.expiresAt, mail, ...why, ...(row.existingMember === true ? {} : { link: inviteUrl(row.code) }) } }
}

/**
 * B40: a member's invitation that admits nobody any more and waits for no server: revoked, expired unused, or its join
 * refused or ended. A newer invitation of the same membership replaces it; a live one (active and unexpired, or
 * accepted with its join waiting or joined) is never replaced, so one membership has one live invitation at most.
 */
const SPENT_MEMBER_ROW = (now: Date) => ({
  existingMember: true,
  $or: [
    { status: 'revoked' },
    { useCount: 0, join: { $exists: false }, expiresAt: { $lte: now } },
    { 'join.state': { $in: ['refused', 'ended'] } },
  ],
})

/**
 * B40: the spent member's invitation of the org under this id that a new proposal of that membership replaces, or null.
 * #1412 mend 1 (F2): an accepted join that has waited its time is settled first (`settleJoin`): a server re-invites a
 * member once its recorded wait outlived the cloud's window, and no route 3 may have settled that join yet.
 */
async function spentToReplace(body: ProposeInviteBody, now: Date): Promise<any> {
  if (body.existingMember !== true) return null
  const before: any = await Invite.findOne({ proposalId: body.proposalId, orgId: body.orgId, existingMember: true, 'join.state': 'accepted' }, { orgId: 1, proposalId: 1, join: 1 }).lean().exec()
  if (before) await settleJoin(before, now)
  return Invite.findOne({ proposalId: body.proposalId, orgId: body.orgId, ...SPENT_MEMBER_ROW(now) }, { _id: 1, proposalId: 1 }).lean().exec()
}

/** #1464 mend 1 (F2): a row nobody used: active or expired, no use, no join. The condition of a revoke, and no join. */
const UNTAKEN = { status: { $in: ['active', 'expired'] }, useCount: { $lt: 1 }, join: { $exists: false } }

/**
 * #1464 mend 1 (F2): an invitation the cloud holds live although its server withdrew it (B29's race: its revoke was
 * answered `unknown_proposal` before the proposal arrived), and that the proposal renews by name (`replacesOfferId`).
 * Only the membership's current row of THIS org (`proposalId` and `orgId`), a member's, holding the `offerId` named, and
 * untaken ({@link UNTAKEN}). A name that is any other (an older offer, another membership's), a row accepted, or one
 * with no `offerId` finds nothing, and the proposal is answered as before.
 */
async function strayToReplace(body: ProposeInviteBody): Promise<any> {
  return body.existingMember === true ? strayNamed(body) : null
}

/**
 * #1464 mend 1 (F2), and #1484 for route 2: the row a message names as the invitation it renews (`replacesOfferId`), when
 * that row is the membership's current one of THIS org (`proposalId` and `orgId`), a member's, holding that `offerId`,
 * and untaken. The server names an invitation so only once it withdrew it or it was spent there, so the cloud holding
 * it live is a stray. A name equal to the message's own invitation names nothing.
 */
async function strayNamed(body: { proposalId: string; orgId: string; offerId?: string; replacesOfferId?: string }): Promise<any> {
  if (body.replacesOfferId === undefined || body.replacesOfferId === body.offerId) return null
  return Invite.findOne(
    { proposalId: body.proposalId, orgId: body.orgId, existingMember: true, offerId: body.replacesOfferId, ...UNTAKEN },
    { _id: 1, proposalId: 1, offerId: 1 },
  ).lean().exec()
}

/** The condition of an update of a stray ({@link strayNamed}): still that row, under the id, and still untaken. */
const strayStill = (stray: any) => ({ _id: stray._id, proposalId: stray.proposalId, offerId: stray.offerId, ...UNTAKEN })

/**
 * A proposal global already recorded under this id: the first answer when it is the same server, org
 * and address, and never a second row or mail. Anything else under the same id is a conflict. The mail
 * is `sent` only when the row says it went: global may have stopped between the row and the mail.
 * B40: a spent member's invitation of the org ({@link spentToReplace}) is no repeat: the new proposal replaces it.
 *
 * #1464: a proposal that names its invitation (`offerId`) is a repeat of THAT row only, the membership's current one or
 * one replaced since: a late retry of an old proposal is answered from its own row and never recorded again. A live row
 * under the id that holds another invitation (or none named) is not this one: `already_invited` for a member's (one
 * live invitation per membership), else `proposal_conflict`. Answered as a repeat, the row would keep an `offerId`
 * the server does not hold, and every revoke of it would be refused.
 *
 * Mend 1 (F1): a row with no `offerId` is legacy on both sides: a cloud before #1464 recorded it (it drops the field),
 * from a server of #1464 too, so a proposal naming an invitation is answered from it by the id alone, as before. The row
 * is never given the named `offerId`: it may be another invitation of the membership (a renewal the older cloud
 * recorded), whose revoke would then be refused. Mend 1 (F2): beside a live member's row that is the invitation this one
 * renews ({@link strayToReplace}) it is no repeat: the proposal replaces that row.
 */
async function repeatOf(node: any, body: ProposeInviteBody, now = new Date()): Promise<InviteRelayAnswer | null> {
  const sameAs = (row: any) => row.nodeId === String(node._id) && String(row.orgId) === body.orgId && row.targetEmail === normalizeEmail(body.targetEmail)
  if (body.offerId !== undefined) {
    const own: any = await Invite.findOne({
      orgId: body.orgId, offerId: body.offerId, $or: [{ proposalId: body.proposalId }, { replacedProposalId: body.proposalId }],
    }).lean().exec()
    if (own) return sameAs(own) ? recorded(own) : refuse(409, 'proposal_conflict', 'Another invitation was recorded under this id.')
  }
  // ⚠ In this order: read before it, the row may be the spent one that a twin of this proposal replaces in between, and this
  // one would be answered with an invitation that no longer stands.
  if (await spentToReplace(body, now)) return null
  const row: any = await Invite.findOne({ proposalId: body.proposalId }).lean().exec()
  if (!row) return null
  if (!sameAs(row)) return refuse(409, 'proposal_conflict', 'Another invitation was recorded under this id.')
  if (body.offerId !== undefined && row.offerId != null) {
    if (row.existingMember === true) {
      if (await strayToReplace(body)) return null
      return refuse(409, 'already_invited', 'That member has a live invitation of the organization already.', {
        inviteId: String(row._id), proposalId: String(row.proposalId), expiresAt: row.expiresAt,
      })
    }
    return refuse(409, 'proposal_conflict', 'Another invitation was recorded under this id.')
  }
  return recorded(row)
}

/**
 * Route 1's insert round: the spent or stray invitation under the id gives the id up, then the new row is inserted.
 * `row` when recorded (`replaced`: it took the id from another row); `answer` when the id holds a repeat or a refusal;
 * `again` (#1464 mend 2) when a request changed the row under the id meanwhile: the stray named was revoked or replaced
 * between its finding and its update, or the insert met a row its repeat check does not answer. {@link proposeInvite}
 * runs the round once more then, and only once.
 */
type Placed = { row: any; replaced: boolean } | { answer: InviteRelayAnswer } | { again: true; replaced: boolean }

async function placeInvite(node: any, body: ProposeInviteBody, fields: Record<string, unknown>, now: Date): Promise<Placed> {
  // B40: a spent member's invitation under this id gives the id up to this one, and keeps its own record
  // (`replacedProposalId`, and its `offerId`, by which a late revoke of it is answered: #1464). Conditional on still
  // being spent: one that changed meanwhile keeps the id, and the insert below answers from it, or goes round again.
  const replaced = await spentToReplace(body, now)
  if (replaced) {
    await Invite.updateOne(
      { _id: replaced._id, proposalId: replaced.proposalId, ...SPENT_MEMBER_ROW(now) },
      { $unset: { proposalId: 1 }, $set: { replacedProposalId: replaced.proposalId } },
    ).exec()
  }
  // #1464 mend 1 (F2): the live invitation this one renews ({@link strayToReplace}) is withdrawn, as its server holds
  // it, and replaced as a spent one is, in one update conditional on its being still untaken. Mend 2: an update that
  // matched nothing found the stray changed meanwhile, and the round goes again: revoked by a late route 2, it is spent
  // and replaced as such; replaced by another proposal, that one answers; accepted, it keeps the id and the insert is
  // answered `already_invited` (one live invitation per membership), never as a repeat.
  const stray = replaced ? null : await strayToReplace(body)
  if (stray) {
    const taken = await Invite.updateOne(
      strayStill(stray),
      { $unset: { proposalId: 1 }, $set: { replacedProposalId: stray.proposalId, status: 'revoked' } },
    ).exec()
    if (taken.matchedCount === 0) return { again: true, replaced: false }
  }
  try {
    return { row: await Invite.create({ code: nanoid(21), ...fields }), replaced: Boolean(replaced || stray) }
  } catch (e: any) {
    // The same proposal twice at once: the unique index let one in, and the other answers from its row. A row it does
    // not answer (one spent meanwhile, which a new proposal replaces) sends the round again.
    if (e?.code === 11000 && e?.keyPattern?.proposalId) {
      const raced = await repeatOf(node, body, now)
      return raced ? { answer: raced } : { again: true, replaced: Boolean(replaced || stray) }
    }
    throw e
  }
}

/** Route 1: record a server's proposal and mail it, or refuse it with a code. */
export async function proposeInvite(node: any, body: ProposeInviteBody, now = new Date()): Promise<InviteRelayAnswer> {
  if (body.roleLabel !== undefined && !ROLE_LABEL.test(body.roleLabel)) {
    return refuse(422, 'invalid_role_label', 'A role label is letters, digits and spaces, at most 120 characters.')
  }
  const tenancy = await tenancyRefusal(node, body.orgId)
  if (tenancy) return tenancy
  const repeat = await repeatOf(node, body, now)
  if (repeat) return repeat
  const targetEmail = String(body.targetEmail ?? '').trim()
  if (!isEmailAddress(targetEmail) || targetEmail.length > 254) return refuse(422, 'invalid_email', 'An invitation names one valid address.')
  const inviter = await inviterOf(body.orgId, body.inviterIid)
  if (!inviter) return refuse(403, 'inviter_unknown', 'The cloud does not know the inviter as an active member of that organization.')
  const address = normalizeEmail(targetEmail)
  if (await isMemberAlready(body.orgId, address, body.existingMember === true ? body.proposalId : undefined)) return refuse(409, 'already_member', 'That address is a member of the organization already.')
  const live = await liveInvitationOf(body.orgId, address, body.proposalId, now)
  if (live) {
    return refuse(409, 'already_invited', 'That address has an invitation of the organization already.', {
      inviteId: String(live._id), proposalId: String(live.proposalId), expiresAt: live.expiresAt,
    })
  }
  // The id names the membership the join will make, or (B40) the one the server holds already.
  const taken = await memberIdRefusal(body)
  if (taken) return taken
  const mailOn = relayEnabled(node, body.orgId, 'mail')
  if (!mailOn && body.existingMember === true) {
    return refuse(403, 'relay_disabled', "Mail through lgrai.app is off for this server, and a member's invitation goes only by mail: nothing was recorded. An admin of the organization turns it on, on lgrai.app's Servers page.")
  }
  const overBudget = await mailBudgetRefusal(String(node._id), now)
  if (overBudget) return overBudget

  // An insert, never an update keyed on the proposal: what is recorded is never rewritten by a request.
  const fields: Record<string, unknown> = {
    orgId: body.orgId,
    inviterId: inviter.memberId,
    targetEmail: address,
    maxUses: 1,
    useCount: 0,
    status: 'active',
    ...(body.assignRoleId ? { assignRoleId: body.assignRoleId } : {}),
    expiresAt: new Date(now.getTime() + (body.expiresInHours ?? DEFAULT_EXPIRY_HOURS) * 3600_000),
    origin: 'node',
    nodeId: String(node._id),
    proposalId: body.proposalId,
    inviterIdentityId: inviter.identityId,
    ...(body.roleLabel !== undefined ? { roleLabel: body.roleLabel } : {}),
    ...(body.existingMember === true ? { existingMember: true } : {}),
    ...(body.offerId !== undefined ? { offerId: body.offerId } : {}),
    // With the row, never after it: a repeat says the same whichever way the switch goes since.
    ...(mailOn ? {} : { mailOutcome: RELAY_DISABLED }),
  }
  // #1464 mend 2: a request that changed the row under the id meanwhile (a late revoke of the stray this one renews)
  // sends the insert round once more, as the rows now stand; a second such round is answered in our words, never a 500.
  const first = await placeInvite(node, body, fields, now)
  const placed = 'again' in first ? await placeInvite(node, body, fields, now) : first
  if ('answer' in placed) return placed.answer
  if ('again' in placed) {
    return refuse(503, 'proposal_busy', 'The invitation under this id changed while this one was being recorded: nothing was recorded, send it again.')
  }
  const row = placed.row
  // A row that took the id from another, in this round or the one before, is a renewal: its mail counts on its own.
  const renewal = placed.replaced || ('again' in first && first.replaced)
  // Spent before the mail: an invitation counts whether or not its mail went, or its server's mail is off.
  await spendMailBudget(String(node._id), body.orgId, renewal ? `${body.proposalId}/${String(row._id)}` : body.proposalId, now)
  if (!mailOn) return recorded(row)

  // Global's template: its org row's name and its person's name. The server's words never reach the mail.
  const org: any = await Org.findById(body.orgId, { name: 1, 'settings.locale': 1, 'settings.timezone': 1 }).lean().exec()
  const outcome = org ? await mailInvite(row, org, inviter.name) : null
  const mail = outcome?.sent ? 'sent' : 'not_sent'
  await Invite.updateOne({ _id: row._id }, { $set: { mailOutcome: mail } }).exec()
  return recorded(row, mail)
}

export interface RevokeInviteBody {
  proposalId: string
  orgId: string
  byIid: string
  /** #1464: the invitation it withdraws (its message 1's `offerId`). Absent from a server before #1464. */
  offerId?: string
  /**
   * #1484, read only beside `offerId`: the invitation the one withdrawn renews (its message 1's `replacesOfferId`). When
   * the cloud never held the one named and holds THAT one live and untaken as the membership's current row, it is a
   * stray its server withdrew, and is revoked ({@link strayNamed}). Absent from a server before #1484: as before.
   */
  replacesOfferId?: string
}

/**
 * Route 2: revoke an invitation a server proposed, with route 1's checks on the server, the org and the
 * person. It is found by its id and its org together, never by the server that proposed it: after a
 * move, the org's new server revokes what the old one proposed. An accepted one stays accepted.
 *
 * #1464: a revoke that names its invitation (`offerId`) withdraws that one only. Every invitation of one membership
 * has the membership's id (B40), so a revoke of an old one that reaches the cloud after its renewal was recorded would
 * otherwise cancel the renewal. Named: the membership's current row when it is that invitation, as before; an older one
 * (replaced since, so spent) is answered `revoked`, already done; one the cloud never held is `unknown_proposal` when
 * nothing of the membership is live (nothing to cancel), else refused `invite_not_current` and nothing changes.
 * A revoke that names none (a server before #1464, or an item it queued) is handled as before. Mend 1 (F1): so is a named
 * one while the membership's current row names none (a cloud before #1464 recorded it, from a server of #1464 too).
 *
 * #1484: a named one the cloud never held, whose `replacesOfferId` is the membership's current row, live and untaken,
 * revokes THAT row: the invitation the withdrawn one renews, which its server withdrew before it renewed it. Two ways
 * there: B29's stray (its revoke answered `unknown_proposal`, then the late proposal recorded) while the renewal's own
 * message 1 never arrived; and, after a cloud rollback, the stray an older cloud answered the renewal with as a repeat
 * (it reads `proposalId` alone). In one update conditional on the row being still that one and untaken; one taken
 * meanwhile, or any other row, is answered as before.
 */
export async function revokeInvite(node: any, body: RevokeInviteBody, now = new Date()): Promise<InviteRelayAnswer> {
  const tenancy = await tenancyRefusal(node, body.orgId)
  if (tenancy) return tenancy
  if (!(await inviterOf(body.orgId, body.byIid))) return refuse(403, 'inviter_unknown', 'The cloud does not know who revokes as an active member of that organization.')
  if (body.offerId === undefined) return (await revokeRow(body, {})) ?? unknownProposal()
  const named = await revokeRow(body, { offerId: body.offerId })
  if (named) return named
  // An older invitation of the membership: a row is replaced only once it is spent, or (mend 1, F2) revoked with it,
  // so nothing of it is live.
  if (await Invite.exists({ orgId: body.orgId, replacedProposalId: body.proposalId, offerId: body.offerId }).exec()) return { status: 200, body: { state: 'revoked' } }
  const current: any = await Invite.findOne({ proposalId: body.proposalId, orgId: body.orgId }, { _id: 1, offerId: 1 }).lean().exec()
  // Mend 1 (F1): a current row that names no invitation is legacy: revoked by the id alone, as before, while it names none.
  // #1490: a miss means that row (spent) gave the id up since it was read, to a message 1 that landed: the named one's own,
  // perhaps, so the NAMED row is tried once more here too, as below. Any other row is left as it is.
  if (current && current.offerId == null) {
    return (await revokeRow(body, { offerId: { $exists: false } })) ?? (await revokeRow(body, { offerId: body.offerId })) ?? unknownProposal()
  }
  // #1484: the live row is the invitation the named one renews, which its server withdrew: a stray, revoked.
  const stray = await strayNamed(body)
  if (stray && (await Invite.updateOne(strayStill(stray), { $set: { status: 'revoked' } }).exec()).matchedCount === 1) return { status: 200, body: { state: 'revoked' } }
  // No stray revoked (mend 1, F2: none found, or the one found changed before its update): the named invitation's own
  // message 1 may have landed since the first look, in the stray's place, so the NAMED row is tried once more in
  // both cases. Two rows are read again from here, and no other: the named one (`revokeRow`), and `current`, by its `_id`,
  // for whether it is spent now. The membership's row under the id is not looked up again: a message 1 whose insert
  // comes after this try is B29's own case (recorded live, healed by the next invitation).
  const landed = await revokeRow(body, { offerId: body.offerId })
  if (landed) return landed
  if (current && !(await Invite.exists({ _id: current._id, ...SPENT_MEMBER_ROW(now) }).exec())) {
    return refuse(409, 'invite_not_current', 'The cloud holds another live invitation under this id than the one named: nothing was revoked.')
  }
  return unknownProposal()
}

function unknownProposal(): InviteRelayAnswer {
  return refuse(409, 'unknown_proposal', 'The cloud has no invitation of that organization under this id.')
}

/**
 * Route 2's own row: the one under the id, of the org and of the invitation `named` (`{}`: whichever). Revoked when no
 * one used it; else `revoked` (done already) or `already_accepted`. Null when there is none.
 */
async function revokeRow(body: RevokeInviteBody, named: Record<string, unknown>): Promise<InviteRelayAnswer | null> {
  const done = await Invite.findOneAndUpdate(
    { proposalId: body.proposalId, orgId: body.orgId, ...named, status: { $in: ['active', 'expired'] }, useCount: { $lt: 1 } },
    { $set: { status: 'revoked' } },
  ).lean().exec()
  if (done) return { status: 200, body: { state: 'revoked' } }
  const row: any = await Invite.findOne({ proposalId: body.proposalId, orgId: body.orgId, ...named }, { status: 1 }).lean().exec()
  if (!row) return null
  if (row.status === 'revoked') return { status: 200, body: { state: 'revoked' } }
  return refuse(409, 'already_accepted', 'The invitation was accepted already: once the person arrives, deactivate them on the server.')
}
