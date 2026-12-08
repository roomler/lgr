import { Identity, Outbox } from 'db/models'
import { paginateQuery } from '../../utils/pagination.js'
import { CLOUD_TOO_OLD, CLOUD_UNREACHABLE } from './outbox-invite.js'
import { GIVE_UP_DAYS } from './outbox-worker.js'

/**
 * FR-20.42 (B29, the server's half): on a LINKED server the invitations are the server's own `invite`
 * outbox items (`invite-proposal.service.ts` writes them). Its list reads them here, never the
 * invitation rows: a row such a server holds admits nobody.
 */

/** What this server knows of an invitation it proposed. The words are `settings.inviteResult`'s. */
export type ListedState = 'waiting' | 'active' | 'expired' | 'refused' | 'not_sent' | 'withdrawn'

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
 * - `active`: recorded by the cloud, with the expiry, whether the mail went, and the link;
 * - `expired`: recorded and past its expiry (the link is gone with it);
 * - `refused`: the cloud's refusal, by its code;
 * - `not_sent`: no answer in {@link GIVE_UP_DAYS} days, never sent again, with its last reason;
 * - `withdrawn`: by an administrator of this server.
 */
export function listedInvite(item: any, now: Date, name?: string): Record<string, unknown> {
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
  switch (item.state) {
    case 'withdrawn':
      return { ...row, state: 'withdrawn', ...(item.withdrawnAt ? { withdrawnAt: item.withdrawnAt } : {}) }
    case 'sent': {
      const ended = new Date(a.expiresAt).getTime() <= now.getTime()
      return { ...row, state: ended ? 'expired' : 'active', expiresAt: a.expiresAt, mail: a.mail, ...(ended ? {} : { link: a.link }) }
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

/** The list of a linked server: its org's invite items, newest first, in pages as every list. */
export async function listInvitations(orgId: string, query: Record<string, unknown>, now = new Date()) {
  const result = await paginateQuery(Outbox, { orgId, kind: 'invite' }, { page: query.page, size: query.size }, { sortBy: 'createdAt', sortOrder: 'desc' })
  const iids = [...new Set(result.items.map((i: any) => i.payload?.inviterIid).filter((iid: unknown) => typeof iid === 'string' && /^[0-9a-f]{24}$/i.test(iid)))]
  const people = iids.length ? await Identity.find({ _id: { $in: iids } }, { firstName: 1, lastName: 1 }).lean().exec() : []
  const names = new Map(people.map((p: any) => [String(p._id), `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim()]))
  const invites = result.items.map((i: any) => listedInvite(i, now, names.get(String(i.payload?.inviterIid)) || undefined))
  return { ...result, items: invites, invites }
}
