import { Identity, User } from 'db/models'
import { homeOf } from 'db/home/home'
import { isEmailAddress } from '../invite-email.service.js'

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
}

export type InviteRelayAnswer =
  | { status: 200; body: Record<string, unknown> }
  | { status: 403 | 409 | 422 | 429 | 501; body: { code: string; message: string; [k: string]: unknown } }

function refuse(status: 403 | 409 | 422 | 429 | 501, code: string, message: string, extra: Record<string, unknown> = {}): InviteRelayAnswer {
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

/** Route 1: record a server's proposal and mail it, or refuse it with a code. */
export async function proposeInvite(node: any, body: ProposeInviteBody): Promise<InviteRelayAnswer> {
  const tenancy = await tenancyRefusal(node, body.orgId)
  if (tenancy) return tenancy
  const targetEmail = String(body.targetEmail ?? '').trim()
  if (!isEmailAddress(targetEmail) || targetEmail.length > 254) return refuse(422, 'invalid_email', 'An invitation names one valid address.')
  const inviter = await inviterOf(body.orgId, body.inviterIid)
  if (!inviter) return refuse(403, 'inviter_unknown', 'The cloud does not know the inviter as an active member of that organization.')
  return refuse(501, 'not_built', 'Recording an invitation is not built yet.')
}
