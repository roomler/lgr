import { config, nodeRole } from 'config'
import { Identity, Invite, NodeState, User } from 'db/models'
import { logger } from '../../logger/logger.js'
import { fetchWithTimeout } from '../outbound-fetch.js'
import { readNodeToken } from '../relay/outbox-worker.js'
import { credentialFeedPass, credentialUpPass, dropDeadCredentials, forgetCredentialCursor } from './onprem-credentials.service.js'
import { forgetIdentity } from './session.service.js'
import { addressTurns } from './identity.service.js'
import { inTransaction } from '../transaction.js'

/**
 * FR-20.43, FR-20.44 (plan step P2-5) — the identity feed: what changes about a master's people on
 * lgrai.app reaches the master, which updates its copies and ends their sessions.
 *
 * - **Global** (`identityChangesFor`) answers `GET /api/node/v1/identity-changes` with the people who
 *   are members of the node's orgs and changed after a cursor (`updatedAt`, then `_id`), oldest
 *   first. Every Identity writer moves `updatedAt`, so nothing has to remember to emit an event; a
 *   daily pass from the start catches whatever a raw write could have missed. A person whose join of
 *   one of those orgs became `joined` after the cursor is given again, at that time (B29).
 * - ⚠ **Only who the person is**: email, names, `tokenVersion`, active (FR-20.44). Never a password
 *   hash, an OAuth link or a reset token. A test scans the payload.
 * - **The master** (`identityFeedTick`, every 30 s) applies them to the people it holds, and a
 *   changed `tokenVersion` or deactivation drops the person's cached session state at once
 *   (`forgetIdentity`): every session they hold here ends on its next request.
 * - A `tokenVersion` only ever goes up here. An Air-gapped master has no feed: it owns its people.
 * - **The people's local credentials** (FR-20.40, P2-4c) follow on the same tick, through their own
 *   feed (`onprem-credentials.service.ts`): sealed values, kept apart from who the person is. A
 *   `tokenVersion` bump or a deactivation here drops the credentials it ends.
 */

export interface IdentityChange {
  iid: string
  email: string
  firstName: string
  lastName: string
  tv: number
  active: boolean
}

const STATE_ID = 'identity-feed'
const PAGE = 200
const FULL_EVERY_MS = 24 * 60 * 60_000

function parseCursor(cursor: unknown): { at: Date; id: string } | null {
  const [iso, id] = typeof cursor === 'string' ? cursor.split('|') : []
  const at = new Date(iso ?? '')
  return Number.isFinite(at.getTime()) && /^[0-9a-f]{24}$/.test(id ?? '') ? { at, id } : null
}

/** A person as a server is told of them: who they are, never a credential. `PERSON_FIELDS` is all it reads. */
export const PERSON_FIELDS = 'email firstName lastName tokenVersion isActive'
export function identityChangeOf(r: { _id: unknown; email: string; firstName?: string; lastName?: string; tokenVersion?: number; isActive?: boolean }): IdentityChange {
  return { iid: String(r._id), email: r.email, firstName: r.firstName ?? '', lastName: r.lastName ?? '', tv: r.tokenVersion ?? 0, active: !!r.isActive }
}

/** A place in the feed: a time, then a person's id. The cursor is the place up to which the answer is complete. */
interface FeedKey {
  at: Date
  id: string
}
const FEED_FIELDS = 'email firstName lastName tokenVersion isActive updatedAt'
const byKey = (a: FeedKey, b: FeedKey): number => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const ownKey = (r: any): FeedKey => ({ at: new Date(r.updatedAt), id: String(r._id) })

/**
 * Global: the node's people changed after `after`, oldest first, at most `limit`. A person is at their
 * own time of change, or later at the time their join of one of the node's orgs became `joined` (B29:
 * by a server's acknowledgement, or by a reader that found the membership made). Until then global's
 * copy may not link them to the node, so a change made while the join was on its way (route 3 read the
 * person, route 4 came after) can lie behind the node's cursor. Such a person is given once more, as
 * they are now. The person is not written for it, and the feeds of other nodes, whose orgs that join
 * is not of, do not change.
 */
export async function identityChangesFor(node: any, after: unknown, limit = PAGE): Promise<{ items: IdentityChange[]; cursor: string | null; more: boolean }> {
  const orgIds: unknown[] = node.orgIds ?? []
  const from = parseCursor(after)
  // The joins first: an acknowledgement writes the copy before the state, so whoever is read as joined
  // here is linked by the time the node's people are read.
  const joined = from ? await joinedSince(orgIds, from) : new Map<string, Date>()
  const ids = await User.distinct('identityId', { orgId: { $in: orgIds }, identityId: { $exists: true } })
  const filter: Record<string, unknown> = { _id: { $in: ids } }
  if (from) filter.$or = [{ updatedAt: { $gt: from.at } }, { updatedAt: from.at, _id: { $gt: from.id } }]
  // ⚠ Clamped once and used for both: a limit above the page size used to fetch PAGE + 1 rows and
  // compare them with the unclamped limit, so `more` said false while there were more.
  const n = Math.min(Math.max(1, Number(limit) || PAGE), PAGE)
  const rows: any[] = await Identity.find(filter)
    .select(FEED_FIELDS)
    .sort({ updatedAt: 1, _id: 1 })
    .limit(n + 1)
    .lean()
  const own = rows.slice(0, n).map(r => ({ r, key: ownKey(r) }))
  const { page, more, cursor } = joined.size && from
    ? await withJoiners(rows, joined, ids, from, n)
    : { page: own, more: rows.length > n, cursor: own[own.length - 1]?.key }
  return {
    items: page.map(p => identityChangeOf(p.r)),
    cursor: cursor ? `${cursor.at.toISOString()}|${cursor.id}` : typeof after === 'string' && from ? after : null,
    more,
  }
}

/** Who joined one of these orgs at or after the cursor's time (`join.joinedAt`), and when: the latest. */
async function joinedSince(orgIds: unknown[], from: FeedKey): Promise<Map<string, Date>> {
  const joins: any[] = await Invite.find(
    { orgId: { $in: orgIds }, origin: 'node', 'join.state': 'joined', 'join.joinedAt': { $gte: from.at } },
    { 'join.identityId': 1, 'join.joinedAt': 1 },
  ).lean().exec()
  const out = new Map<string, Date>()
  for (const { join } of joins) {
    const id = String(join.identityId)
    const at = new Date(join.joinedAt)
    const seen = out.get(id)
    if (!seen || at > seen) out.set(id, at)
  }
  return out
}

/**
 * The page when people joined after the cursor: each person at the later of their own change and their
 * join's acknowledgement, in the feed's order. A person who changed later than the (n+1)th row of their
 * own times is past this page, so nothing beyond that row (the horizon) is given yet. The cursor is the
 * horizon when everyone placed at or before it is on the page, so that a page which gives nobody still
 * moves on: such a person changed no later than the horizon, so they are among the rows or the joiners
 * read. Otherwise it is the last one given.
 */
async function withJoiners(rows: any[], joined: Map<string, Date>, ids: unknown[], from: FeedKey, n: number) {
  const linked = new Set(ids.map(String))
  const fetched = new Set(rows.map(r => String(r._id)))
  const missing = [...joined.keys()].filter(id => linked.has(id) && !fetched.has(id))
  const extra: any[] = missing.length ? await Identity.find({ _id: { $in: missing } }).select(FEED_FIELDS).lean() : []
  const horizon = rows.length > n ? ownKey(rows[n]) : null
  const keyed = [...rows, ...extra]
    .map(r => {
      const own = ownKey(r)
      const at = joined.get(own.id)
      return { r, key: at && at > own.at ? { at, id: own.id } : own }
    })
    .filter(({ key }) => byKey(key, from) > 0 && (!horizon || byKey(key, horizon) <= 0))
    .sort((a, b) => byKey(a.key, b.key))
  const page = keyed.slice(0, n)
  const cursor: FeedKey | undefined = horizon && keyed.length <= n ? horizon : page[page.length - 1]?.key
  return { page, more: rows.length > n || keyed.length > n, cursor }
}

/**
 * What the feed changes on a person a master holds: the address, the names, a higher token version (it only
 * ever goes up here), active. The join of an invitation (`member-join-take.service.ts`) writes a person it
 * holds the same way.
 */
export function personChanges(
  local: { email?: string; firstName?: string; lastName?: string; tokenVersion?: number; isActive?: boolean },
  it: IdentityChange,
): Record<string, unknown> {
  const set: Record<string, unknown> = {}
  if (it.email && local.email !== it.email) set.email = it.email
  if (local.firstName !== it.firstName) set.firstName = it.firstName
  if (local.lastName !== it.lastName) set.lastName = it.lastName
  if ((local.tokenVersion ?? 0) < it.tv) set.tokenVersion = it.tv
  if (!!local.isActive !== it.active) set.isActive = it.active
  return set
}

/** After `set` changed a person here: their cached session state goes, and a bump or a deactivation ends their local credentials. */
export async function afterPersonChange(it: IdentityChange, set: Record<string, unknown>): Promise<void> {
  forgetIdentity(it.iid)
  // FR-20.40: a password change or a sign-out everywhere on lgrai.app, or a deactivation, ends the
  // person's local credentials here too.
  if (set.tokenVersion !== undefined || set.isActive === false) await dropDeadCredentials(it.iid, it.tv, it.active)
  // B40 (mend 4): a new address ends every link or code still open for the person, all mailed to the old one. #1411
  // (mend 4): and every provider link, and it is unproven here too: a change of address carries no proof across it
  // (`identity.service.ts#addressTurns`, `change`). The sessions end by the version lgrai.app sends with it (above).
  if (set.email !== undefined) {
    const address = String(set.email)
    await inTransaction(session => addressTurns(it.iid, { kind: 'change', address, sessions: 'carried' }, session))
  }
}

/** The master: apply changes to the people it holds. Returns how many changed. */
export async function applyIdentityChanges(items: readonly IdentityChange[]): Promise<number> {
  let changed = 0
  for (const it of items) {
    const local: any = await Identity.findById(it.iid).select('email firstName lastName tokenVersion isActive').lean()
    if (!local) continue
    const set = personChanges(local, it)
    if (!Object.keys(set).length) continue
    try {
      await Identity.updateOne({ _id: it.iid }, { $set: set })
    } catch (e: any) {
      // Two people swapping addresses can collide on the unique email for a moment: the rest
      // still applies, and the next pass completes it.
      if (e?.code !== 11000) throw e
      delete set.email
      if (Object.keys(set).length) await Identity.updateOne({ _id: it.iid }, { $set: set })
    }
    await afterPersonChange(it, set)
    changed++
  }
  return changed
}

/**
 * The master, after a move brought people here (FR-20.79): both feeds run from the beginning on
 * their next tick. What changed about those people on lgrai.app while the copy travelled was
 * skipped, since a feed applies only to people this master holds, and the cursors moved past it.
 */
export async function forgetFeedCursors(): Promise<void> {
  await NodeState.updateOne({ _id: STATE_ID }, { $set: { 'value.fullAt': null } }).exec()
  await forgetCredentialCursor()
}

let running = false

/** The master's scheduler tick: pull what changed since the cursor, a full pass once a day. */
export async function identityFeedTick(now = new Date(), fetchImpl: typeof fetch = fetch): Promise<number> {
  if (nodeRole() !== 'master' || running) return 0
  const token = readNodeToken(config.outbox.tokenFile, now.getTime())
  if (!token) return 0
  running = true
  try {
    const state: any = (await NodeState.findById(STATE_ID).lean())?.value ?? {}
    const full = !state.fullAt || now.getTime() - new Date(state.fullAt).getTime() > FULL_EVERY_MS
    let cursor: string | undefined = full ? undefined : state.cursor
    let changed = 0
    for (let page = 0; page < 50; page++) {
      const url = new URL('/api/node/v1/identity-changes', token.server)
      if (cursor) url.searchParams.set('after', cursor)
      url.searchParams.set('limit', String(PAGE))
      const res = await fetchWithTimeout(url, { headers: { authorization: `Bearer ${token.token}` } }, { timeoutMs: 20_000, fetchImpl })
      if (!res.ok) {
        logger.warn({ status: res.status }, 'the identity feed was refused this round')
        break
      }
      const body: any = await res.json()
      changed += await applyIdentityChanges(Array.isArray(body?.items) ? body.items : [])
      cursor = typeof body?.cursor === 'string' ? body.cursor : cursor
      const done = !body?.more
      await NodeState.updateOne(
        { _id: STATE_ID },
        { $set: { value: { cursor, fullAt: full && done ? now : state.fullAt ?? null } } },
        { upsert: true },
      )
      if (done) break
    }
    if (changed) logger.info({ changed }, 'Applied identity changes from lgrai.app')
    // After the people, so a credential set at a `tokenVersion` this master has just learned is live.
    // B39: a PIN set here goes up first, so that the feed's pass right after brings it back as lgrai.app's.
    await credentialUpPass(token, now, fetchImpl).catch(e => logger.warn({ err: String(e?.message ?? e) }, 'sending PINs set here to lgrai.app failed this round'))
    await credentialFeedPass(token, now, fetchImpl).catch(e => logger.warn({ err: String(e?.message ?? e) }, 'the credential feed failed this round'))
    return changed
  } catch (e: any) {
    logger.warn({ err: String(e?.message ?? e) }, 'the identity feed failed this round')
    return 0
  } finally {
    running = false
  }
}
