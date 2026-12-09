import { mongoose } from 'db/connection'
import { LIVE_MOVE_STATES, Org, OrgMove, ServerNode } from 'db/models'
import { homeOf, type OrgHomeInfo } from 'db/home/home'
import { recordAuditEntry, systemActor } from '../audit-log.service.js'

/**
 * An organisation's old copy on a server (FR-20, block B42). After a move back, the server the org
 * left keeps its data as a read-only copy; its administrator may remove it there, once lgrai.app
 * confirms that the org lives elsewhere. This is lgrai.app's half: it answers a server where an org
 * lives (`orgHomeForNode`), and it records a server's word that it removed its copy
 * (`recordOldCopyRemoval`), which `tenureEnd` reads (`oldCopyRemovedAt`).
 */

const OBJECT_ID = /^[0-9a-f]{24}$/
const oid = (v: string) => new mongoose.Types.ObjectId(v)

/** Where an org lives, as lgrai.app tells a server its history names. */
export interface OrgHomeAnswer {
  orgId: string
  name: string
  /** `global`, the asking server (`this`), or any other server (`other`), which is never named. */
  home: 'global' | 'this' | 'other'
  state: OrgHomeInfo['state']
  epoch: number
  /** A move of the org is under way. */
  moving: boolean
}

interface AskingNode {
  _id: unknown
  orgIds?: unknown[]
}

/** The org's history names the server: it is one of the server's orgs, or one of the org's moves went from or to it. */
export async function historyNames(node: AskingNode, orgId: string): Promise<boolean> {
  if ((node.orgIds ?? []).some(id => String(id) === orgId)) return true
  const nodeId = String(node._id)
  return !!(await OrgMove.exists({ orgId, $or: [{ from: nodeId }, { to: nodeId }] }))
}

/**
 * Where an org lives, read fresh, for a server its history names. Any other server learns nothing,
 * not even that the org exists: `null`, which the route answers as it answers an unknown org. No data
 * of the org travels, only where it is.
 */
export async function orgHomeForNode(node: AskingNode, orgId: string): Promise<OrgHomeAnswer | null> {
  if (!OBJECT_ID.test(orgId) || !(await historyNames(node, orgId))) return null
  const org: any = await Org.findById(orgId, { name: 1 }).lean()
  if (!org) return null
  const [home, moving] = await Promise.all([
    homeOf(orgId, { fresh: true }),
    OrgMove.exists({ orgId, state: { $in: [...LIVE_MOVE_STATES] } }),
  ])
  const nodeId = String(node._id)
  return {
    orgId,
    name: String(org.name ?? ''),
    home: home.home === 'global' ? 'global' : home.home === nodeId ? 'this' : 'other',
    state: home.state,
    epoch: home.epoch,
    moving: !!moving,
  }
}

/** What a server says when its administrator removed its old copy of an org. The route bounds each field. */
export interface OldCopyRemovalReport {
  orgId: string
  /** The server's own id of the removal: a report repeated with it changes nothing. */
  removalId: string
  /** When, by the server's clock. Kept as said: nothing decides on it. */
  at: string
  /** Who, as the server names its administrator. */
  by: string
  /** How many documents of each collection the server removed. */
  documents: Array<{ name: string; count: number }>
}

export type OldCopyRemovalAnswer =
  | { ok: true; removalId: string; heardAt: Date }
  | { ok: false; status: 404 | 409; code: 'not_found' | 'lives_here' | 'moving' }

/**
 * A server the org's history names says that its administrator removed its old copy of the org. Kept on
 * the server's row (`oldCopyRemovals`), one per org: the same `removalId` again changes nothing, a new one
 * replaces it, and each new one is one entry in the org's audit trail. `heardAt` is lgrai.app's own clock.
 * Refused while the org lives on that server (`lives_here`) or while a move of it is under way (`moving`);
 * any other server learns nothing, as from `orgHomeForNode`.
 */
export async function recordOldCopyRemoval(node: AskingNode, report: OldCopyRemovalReport): Promise<OldCopyRemovalAnswer> {
  const { orgId, removalId } = report
  if (!OBJECT_ID.test(orgId) || !(await historyNames(node, orgId)) || !(await Org.exists({ _id: orgId }))) return { ok: false, status: 404, code: 'not_found' }
  const nodeId = String(node._id)
  if ((await homeOf(orgId, { fresh: true })).home === nodeId) return { ok: false, status: 409, code: 'lives_here' }
  if (await OrgMove.exists({ orgId, state: { $in: [...LIVE_MOVE_STATES] } })) return { ok: false, status: 409, code: 'moving' }

  const org = oid(orgId)
  const documents = report.documents.map(d => ({ name: d.name, count: d.count }))
  const entry = { orgId: org, removalId, heardAt: new Date(), at: report.at, by: report.by, documents }
  // Each step one atomic write: a new removal replaces the org's entry, or is the org's first.
  const replaced = await ServerNode.updateOne({ _id: nodeId, oldCopyRemovals: { $elemMatch: { orgId: org, removalId: { $ne: removalId } } } }, { $set: { 'oldCopyRemovals.$': entry } })
  const added = replaced.modifiedCount ? null : await ServerNode.updateOne({ _id: nodeId, 'oldCopyRemovals.orgId': { $ne: org } }, { $push: { oldCopyRemovals: entry } })
  if (!replaced.modifiedCount && !added?.modifiedCount) {
    const heard = await oldCopyRemovedAt(orgId, nodeId, removalId)
    return { ok: true, removalId, heardAt: heard ?? entry.heardAt }
  }
  await recordAuditEntry({
    orgId,
    actor: systemActor('old-copy-removed'),
    action: 'delete',
    module: 'admin',
    entityType: 'old_copy',
    entityId: removalId,
    entityName: `on ${nodeId}`,
    changes: [
      { field: 'copy', oldValue: `kept on ${nodeId}`, newValue: 'removed' },
      { field: 'removedAt', oldValue: null, newValue: report.at },
      { field: 'removedBy', oldValue: null, newValue: report.by },
      { field: 'documents', oldValue: null, newValue: documents },
    ],
  }, { keepOnGlobal: true })
  return { ok: true, removalId, heardAt: entry.heardAt }
}

/**
 * When lgrai.app heard that `nodeId` removed its old copy of the org (of that `removalId`, when one is
 * named), or null. `tenureEnd` compares it with the end of the server's last time as the org's home.
 */
export async function oldCopyRemovedAt(orgId: string, nodeId: string, removalId?: string): Promise<Date | null> {
  if (!OBJECT_ID.test(orgId)) return null
  const row: any = await ServerNode.findOne({ _id: nodeId }, { oldCopyRemovals: { $elemMatch: { orgId: oid(orgId) } } }).lean()
  const held = row?.oldCopyRemovals?.[0]
  if (!held?.heardAt || (removalId !== undefined && held.removalId !== removalId)) return null
  return new Date(held.heardAt)
}
