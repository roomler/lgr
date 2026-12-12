import { mongoose } from 'db/connection'
import { Outbox, Role } from 'db/models'
import { normalizeEmail } from '../identity/email.js'
import { createAuditEntry } from '../audit-log.service.js'
import { ROLE_LABEL } from './invite-relay.service.js'
import { CLOUD_UNREACHABLE } from './outbox-invite.js'
import { sendNow } from './outbox-worker.js'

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
} as const

export function refusal(status: number, code: Exclude<keyof typeof WORDS, 'waiting'>): RouteAnswer {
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

  const role = await Role.findOne({ _id: req.assignRoleId, orgId: req.orgId }, { name: 1 }).lean<{ name?: string }>().exec()
  const roleLabel = fitRoleLabel(role?.name)
  const proposalId = new mongoose.Types.ObjectId().toHexString()
  const targetEmail = normalizeEmail(req.targetEmail)
  await Outbox.create({
    _id: proposalId,
    orgId: req.orgId,
    kind: 'invite',
    // Message 1 as the cloud takes it: the worker posts it as it stands.
    payload: {
      proposalId, orgId: req.orgId, inviterIid: req.inviter.iid, targetEmail, assignRoleId: req.assignRoleId,
      ...(roleLabel ? { roleLabel } : {}),
      ...(hours !== undefined ? { expiresInHours: hours } : {}),
    },
    state: 'queued',
    // The route's own attempt goes first; the worker takes the item after a minute should that never happen.
    nextAt: new Date(Date.now() + 60_000),
  })
  createAuditEntry({ orgId: req.orgId, userId: req.inviter.id, action: 'create', module: 'admin', entityType: 'invite', entityId: proposalId, entityName: targetEmail })

  // Sent at once, through the worker's own sender, for a few seconds at most.
  const outcome = await sendNow(proposalId)
  const item = await Outbox.findById(proposalId, { state: 1, answer: 1, lastError: 1 }).lean<{ state: string; answer?: Record<string, unknown>; lastError?: string }>().exec()
  return answerOf(proposalId, targetEmail, item, outcome === 'no_token')
}

/**
 * What the administrator is told of an item just sent: recorded (200), the cloud's refusal passed on
 * with what came with it, or waiting (202) with the reason when there is one. The item leaves on a later round.
 */
function answerOf(id: string, targetEmail: string, item: { state: string; answer?: Record<string, unknown>; lastError?: string } | null, noToken: boolean): RouteAnswer {
  const { status, ...answer } = item?.answer ?? {}
  if (item?.state === 'sent') {
    return { status: 200, body: { state: 'recorded', id, targetEmail, inviteId: answer.inviteId, expiresAt: answer.expiresAt, mail: answer.mail, link: answer.link } }
  }
  if (item?.state === 'failed' && typeof status === 'number') {
    // An answer the cloud gave as a success but this server does not understand is still not an invitation.
    return { status: status >= 400 ? status : 502, body: { ...answer, id, targetEmail } }
  }
  const reason = noToken ? CLOUD_UNREACHABLE : item?.lastError?.split(':')[0]
  return { status: 202, body: { state: 'waiting', code: 'waiting', message: WORDS.waiting, id, targetEmail, ...(reason ? { reason } : {}) } }
}
