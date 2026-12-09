/**
 * B42: a move to this server waits while an administrator removes this server's old copy of the organization. The
 * removal fences the home row here and then deletes the org's data under that fence (old-copy-removal.service), so a
 * move that went on meanwhile would find the row frozen and be refused for good. This file needs the models only: the
 * move worker calls it, and neither the worker nor the removal service is imported here.
 */
import { NodeState } from 'db/models'

/**
 * The phases of an open removal, one list for the removal's own requests (old-copy-removal.service) and for a move
 * here. A move also waits on a `removed` one until its fence is lifted (`liftedAt`).
 */
export const OPEN_OLD_COPY_PHASES = ['requested', 'confirmed', 'removing'] as const

const ON = 'old_copy_removal'
const DETAIL = "an administrator is removing this server's old copy of the organization; the move goes on when that has ended"

/**
 * True while a removal of the org's old copy is open here. The move's record (`moveKey`) then says that the move waits,
 * and keeps the time the wait began while the wait stays the same; its phase is not touched. Nothing is written when no
 * removal is open: the move's next phase replaces its record, and the note with it. `orgId` has the shape of an id, as
 * the worker checks before it asks.
 */
export async function waitsForOldCopyRemoval(moveKey: string, orgId: string, now = new Date()): Promise<boolean> {
  const open = await NodeState.exists({
    _id: { $regex: `^old-copy:${orgId}:` },
    $or: [{ 'value.phase': { $in: [...OPEN_OLD_COPY_PHASES] } }, { 'value.phase': 'removed', 'value.liftedAt': { $exists: false } }],
  })
  if (!open) return false
  const row = await NodeState.findById(moveKey, { 'value.waiting': 1 }).lean()
  const was = (row?.value as { waiting?: { on?: unknown; since?: unknown } } | undefined)?.waiting
  const since = was?.on === ON && was.since instanceof Date ? was.since : now
  await NodeState.updateOne({ _id: moveKey }, { $set: { 'value.waiting': { on: ON, since, detail: DETAIL } } }, { upsert: true })
  return true
}
