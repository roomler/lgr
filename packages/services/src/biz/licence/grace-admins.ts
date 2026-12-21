import { mongoose } from 'db/connection'
import { GRACE_HOME_MAX_ADMINS, Identity, LicenceGrace, OrgHome, ServerNode } from 'db/models'
import { logger } from '../../logger/logger.js'
import { personOfOrg, sanctionedPeople } from '../replication/sanctioned.js'

/**
 * #1445 (FR-20.55, B38 follow-up): what an org's home server says of the org over its uplink, kept for the grace mail.
 *
 * At link level Control global's `User`, `Role` and `Org` rows of an org homed on a server are as old as the move
 * (FR-20.42: the roles are the home's, and nothing replicates them back below Full). So the server says, in its
 * `health` frame (`orgAdmins`, built by `node/master-health.ts#orgAdminsOf`, sent by the supervisor when it changes and
 * once an hour), for each org homed on it: the identity ids of its active Administrators, and the org's name, language
 * and time zone. Global keeps them on the org's `LicenceGrace` row (node state, class `N`: none of the org's data is
 * written), with the moment received and the server that sent them, and the grace mail resolves the addresses through
 * its own `Identity`.
 *
 * ⚠ **Only what it may say:** an org that is on the node's `orgIds` AND whose home (`org_homes.home`) is this node; ids
 * that are ObjectIds of existing identities, at most {@link GRACE_HOME_MAX_ADMINS}; the name, language and time zone
 * only in their shapes. Anything else in an entry (an address, a name of a person) is never read, so never kept.
 *
 * ⚠ **Only the org's own people** (mend 1 of #1456): an id is kept only when global sanctions that person as one of
 * the org's, by the rule the mirror's apply reads (`replication/sanctioned.ts`, FR-20.63): global's own `User` row of
 * the org names them (the move's copy), or a join global recorded does (B29). A server cannot make global mail a
 * stranger by naming any identity: anyone else is dropped (logged as a count, never the ids), and a list that keeps
 * nobody sends the mail to the billing contact, as no list does.
 */

/** The most orgs one frame is read for: a server homes a handful. */
export const GRACE_HOME_MAX_ORGS = 100

/**
 * A list older than this still counts (nothing newer is known, and global's own rows are older still), but the
 * operator's licences page flags it: a linked server sends its list at least once an hour, so a list a week old means
 * the server has not linked for a week, and an admin it made or removed since is not in it. Seven days is a quarter of
 * the grace: an operator who sees the flag has three weeks left to ask the org who its admins are.
 */
export const GRACE_LIST_STALE_DAYS = 7
export const GRACE_LIST_STALE_MS = GRACE_LIST_STALE_DAYS * 86_400_000

const OBJECT_ID = /^[0-9a-f]{24}$/
const LOCALE = /^[a-z]{2}(?:[-_][A-Za-z0-9]{2,8})?$/

/** A time zone the mail's clock can read, or undefined. */
function zone(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v || v.length > 64) return undefined
  try {
    new Intl.DateTimeFormat('en', { timeZone: v })
    return v
  } catch {
    return undefined
  }
}

function text(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim().slice(0, max)
  return t || undefined
}

/** One org of a frame, in the shape kept, or null when it is not one. */
function entryOf(o: any): { orgId: string; identityIds: string[]; name?: string; locale?: string; timezone?: string } | null {
  if (!o || typeof o !== 'object' || typeof o.orgId !== 'string' || !OBJECT_ID.test(o.orgId)) return null
  if (!Array.isArray(o.identityIds)) return null
  const ids: string[] = o.identityIds.filter((i: unknown): i is string => typeof i === 'string' && OBJECT_ID.test(i))
  const identityIds = [...new Set(ids)].slice(0, GRACE_HOME_MAX_ADMINS)
  const name = text(o.name, 200)
  const locale = typeof o.locale === 'string' && LOCALE.test(o.locale) ? o.locale : undefined
  const timezone = zone(o.timezone)
  return { orgId: o.orgId, identityIds, ...(name ? { name } : {}), ...(locale ? { locale } : {}), ...(timezone ? { timezone } : {}) }
}

/**
 * Keeps what the server `nodeId` said of the orgs homed on it (`frame.orgAdmins`), each on the org's `LicenceGrace`
 * row. A frame without the field (a server before #1445, or its API did not answer) changes nothing. Returns how many
 * orgs it kept.
 */
export async function recordHomeFacts(nodeId: string, list: unknown, at = new Date()): Promise<number> {
  if (!Array.isArray(list)) return 0
  const entries = new Map<string, NonNullable<ReturnType<typeof entryOf>>>()
  for (const o of list.slice(0, GRACE_HOME_MAX_ORGS)) {
    const e = entryOf(o)
    if (e && !entries.has(e.orgId)) entries.set(e.orgId, e)
  }
  if (!entries.size) return 0
  const node: any = await ServerNode.findOne({ _id: nodeId, status: 'active' }, { orgIds: 1 }).lean()
  if (!node) return 0
  const listed = new Set((node.orgIds ?? []).map(String))
  const ids = [...entries.keys()].filter(id => listed.has(id))
  if (!ids.length) return 0
  // The org's home, never the node's list: `orgIds` outlive a move back to global.
  const homed = new Set((await OrgHome.find({ orgId: { $in: ids }, home: nodeId }, { orgId: 1 }).lean()).map((h: any) => String(h.orgId)))
  const kept = ids.filter(id => homed.has(id)).map(id => entries.get(id)!)
  if (!kept.length) return 0
  const named = [...new Set(kept.flatMap(e => e.identityIds))]
  const [known, people] = named.length
    ? await Promise.all([
      Identity.find({ _id: { $in: named } }, { _id: 1 }).lean().then(rows => new Set(rows.map((i: any) => String(i._id)))),
      sanctionedPeople(kept.map(e => new mongoose.Types.ObjectId(e.orgId)), named.map(id => new mongoose.Types.ObjectId(id))),
    ])
    : [new Set<string>(), new Set<string>()]
  for (const e of kept) {
    const ofOrg = e.identityIds.filter(id => known.has(id) && people.has(personOfOrg(e.orgId, id)))
    const dropped = e.identityIds.length - ofOrg.length
    if (dropped) logger.warn({ nodeId, orgId: e.orgId, dropped, kept: ofOrg.length }, 'A server named admins of its org that global does not know as its people; they are not kept')
    const fromHome = {
      nodeId,
      at,
      identityIds: ofOrg.map(id => new mongoose.Types.ObjectId(id)),
      ...(e.name ? { name: e.name } : {}),
      ...(e.locale ? { locale: e.locale } : {}),
      ...(e.timezone ? { timezone: e.timezone } : {}),
    }
    await LicenceGrace.updateOne({ _id: new mongoose.Types.ObjectId(e.orgId) }, { $set: { fromHome } }, { upsert: true })
  }
  return kept.length
}

/** What the grace mail and the operator read of a row's `fromHome`: only while its sender is the org's home. */
export interface HomeFacts {
  nodeId: string
  at: Date
  identityIds: unknown[]
  name?: string
  locale?: string
  timezone?: string
}

/** The row's `fromHome`, when the server that said it is the org's home now; otherwise none. */
export function homeFactsOf(fromHome: HomeFacts | undefined | null, home: string): HomeFacts | undefined {
  return fromHome && fromHome.nodeId === home ? fromHome : undefined
}

/** Whether a list received at `at` is older than {@link GRACE_LIST_STALE_DAYS} at `now`. */
export function graceListStale(at: Date | string, now = new Date()): boolean {
  return now.getTime() - new Date(at).getTime() > GRACE_LIST_STALE_MS
}

/** #1445: the operator's view of one org's grace mail (`/admin/licences`). */
export interface GraceMailView {
  /** Its home server is linked at Full: the mail reads global's `User` rows, never a list (none is awaited). */
  full: boolean
  /** The admins its home server last sent: how many, when, and whether that is older than the flag's days. */
  list: { at: Date; admins: number; stale: boolean } | null
  /** The last day's mail: its day, how it went, and whose addresses it took. */
  lastMail: { day: string; status: string; reason: string | null; source: string | null; listAt: Date | null } | null
}

interface GraceRow {
  _id: unknown
  fromHome?: HomeFacts
  lastMail?: { day: string; status: string; reason?: string; source?: string; listAt?: Date }
}

/**
 * #1445: what the grace mail reads of each org, for the operator's licences page: the list its home server last sent
 * (only while that server is the org's home; flagged `stale` past {@link GRACE_LIST_STALE_DAYS}, still used) and the
 * last day's mail. Never the identity ids or an address. Orgs with neither are not in the map.
 */
export async function graceMailViews(orgIds: readonly unknown[], now = new Date()): Promise<Map<string, GraceMailView>> {
  const [rows, homes] = await Promise.all([
    LicenceGrace.find({ _id: { $in: orgIds } }, { fromHome: 1, lastMail: 1 }).lean<GraceRow[]>(),
    OrgHome.find({ orgId: { $in: orgIds } }, { orgId: 1, home: 1 }).lean<Array<{ orgId: unknown; home: string }>>(),
  ])
  const homeOf = new Map(homes.map(h => [String(h.orgId), String(h.home)]))
  const servers = [...new Set([...homeOf.values()].filter(h => h !== 'global'))]
  const fullServers = new Set(servers.length
    ? (await ServerNode.find({ _id: { $in: servers }, linkLevel: 'full' }, { _id: 1 }).lean()).map((n: any) => String(n._id))
    : [])
  const out = new Map<string, GraceMailView>()
  for (const row of rows) {
    const home = homeOf.get(String(row._id))
    const told = home && home !== 'global' ? homeFactsOf(row.fromHome, home) : undefined
    const list = told ? { at: told.at, admins: told.identityIds.length, stale: graceListStale(told.at, now) } : null
    const m = row.lastMail
    const lastMail = m ? { day: m.day, status: m.status, reason: m.reason ?? null, source: m.source ?? null, listAt: m.listAt ?? null } : null
    if (list || lastMail) out.set(String(row._id), { full: !!home && fullServers.has(home), list, lastMail })
  }
  return out
}
