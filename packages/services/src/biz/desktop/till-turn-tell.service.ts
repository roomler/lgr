import { Desktop } from 'db/models'

/** How long an admin's request to update is delivered (`UPDATE_REQUEST_TTL_MS`, `api/websocket/desktop.ts`). */
const ADMIN_ASK_DELIVERED_MS = 120_000

/**
 * The tills told that the turn is free (`desktop:update` with `by: 'turn'`): the shell's listener asks at once. A row
 * whose admin's request is still being delivered keeps it (mend 2): a turn's notice never turns *Update now* into a
 * plain notice.
 */
export async function markUpdateRequested(orgId: string, desktopIds: string[], at = new Date()): Promise<void> {
  if (!desktopIds.length) return
  await Desktop.updateMany(
    {
      orgId, _id: { $in: desktopIds }, status: 'active',
      $or: [{ updateRequestedBy: { $ne: 'admin' } }, { updateRequestedAt: { $lt: new Date(at.getTime() - ADMIN_ASK_DELIVERED_MS) } }],
    },
    { $set: { updateRequestedAt: at, updateRequestedBy: 'turn' } },
  )
}
