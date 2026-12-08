import { LIVE_MOVE_STATES, Org, OrgMove } from 'db/models'
import { homeOf, type OrgHomeInfo } from 'db/home/home'

/**
 * An organisation's old copy on a server (FR-20, block B42). After a move back, the server the org
 * left keeps its data as a read-only copy; its administrator may remove it there, once lgrai.app
 * confirms that the org lives elsewhere. This is lgrai.app's half: it answers a server where an org
 * lives (`orgHomeForNode`).
 */

const OBJECT_ID = /^[0-9a-f]{24}$/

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
