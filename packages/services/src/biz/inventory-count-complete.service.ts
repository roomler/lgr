import { InventoryCount } from 'db/models'
import { getRepos } from '../context.js'
import { confirmMovement } from './warehouse.service.js'
import { createNumberedMovement } from './movement-number.js'
import { keepLease, takeLease } from './hot-path-key.js'
import { createAuditEntry } from './audit-log.service.js'
import { priceCountLines } from './inventory-count-pricing.js'
import { articleRepeatedRefusal } from './inventory-count-lines.js'

/**
 * Completing an inventory count: its adjustment movement booked for the lines that differ, the count marked completed
 * and linked to it. ONE body for `POST /warehouse/inventory-count/:id/complete` and the Products import (#1225), which
 * books a stock change from its file as a count it creates and completes here.
 */

export interface CountRefusal {
  statusCode: 400 | 404 | 409 | 422
  body: Record<string, unknown>
}

/** What an edit, a delete or a second completion is told while a completion holds the count. */
export const countBusy = (count: any) => ({ code: 'count_busy', message: `${count?.countNumber || 'This count'} is being completed right now — try again in a moment` })

export async function completeInventoryCount(orgId: string, id: string, user: { id: string }, opts: { correlationId?: string } = {}): Promise<{ refusal: CountRefusal } | { completed: any }> {
  const r = getRepos()

  const found = await r.inventoryCounts.findOne({ id, orgId } as any)
  if (!found) return { refusal: { statusCode: 404, body: { message: 'Inventory count not found' } } }
  if (found.status === 'completed') return { refusal: { statusCode: 400, body: { message: 'Already completed' } } }

  // ⚠ One completion of a count at a time. It reads "not completed", books the adjustment and only then writes
  // "completed": with nothing held between, a second request in that gap (the list's button clicked again while
  // a large count was still being booked) booked the adjustment again, and the stock was corrected twice. Two
  // at the very same moment used to be kept apart only by colliding on the adjustment's number.
  if (!await takeLease(InventoryCount, orgId, id)) {
    const now = await r.inventoryCounts.findOne({ id, orgId } as any)
    if (!now) return { refusal: { statusCode: 404, body: { message: 'Inventory count not found' } } }
    if (now.status === 'completed') return { refusal: { statusCode: 400, body: { message: 'Already completed' } } }
    return { refusal: { statusCode: 409, body: countBusy(found) } }
  }
  // Booking a large count takes longer than one lease: renewed for as long as this runs.
  const stopRenewing = keepLease(InventoryCount, id)
  try {
    // The count as it stands under the hold.
    const doc = await r.inventoryCounts.findOne({ id, orgId } as any)
    if (!doc) return { refusal: { statusCode: 404, body: { message: 'Inventory count not found' } } }
    // FR-33.13: a count saved before the rule, or past the routes, is refused before anything is booked.
    const repeated = await articleRepeatedRefusal(orgId, doc.lines)
    if (repeated) return { refusal: { statusCode: 422, body: repeated as any } }

    // FR-27.11.C.4: priced again now, at the average cost the adjustment is booked against.
    const priced = await priceCountLines(orgId, doc.warehouseId, doc.lines as any[])
    ;(doc as any).lines = priced
    // Build adjustment lines for products with non-zero variance
    const varianceLines = priced.filter(line => line.variance !== 0)

    let adjustmentMovementId: string | undefined
    if (varianceLines.length > 0) {
      const totalAmount = varianceLines.reduce((s, l) => s + Math.abs(l.varianceCost), 0)

      const movement = await createNumberedMovement(r, orgId, {
        type: 'adjustment',
        status: 'draft',
        date: new Date(),
        toWarehouseId: doc.warehouseId,
        lines: varianceLines.map(l => {
          const absCost = l.varianceCost !== 0 && l.variance !== 0
            ? Math.abs(l.varianceCost / l.variance)
            : 0
          return {
            productId: l.productId,
            quantity: l.variance,
            unitCost: absCost,
            totalCost: Math.abs(l.varianceCost),
          }
        }),
        totalAmount,
        notes: `Inventory count adjustment for ${doc.countNumber}`,
        // FR-04 (#11): back-link makes the pair bidirectional AND tells the movement
        // confirm endpoint this adjustment already has its count (no auto-creation).
        inventoryCountId: doc.id,
        createdBy: user.id,
      })

      await confirmMovement(movement.id, r)
      adjustmentMovementId = movement.id
    } else {
      // No variance — update lastCountDate on stock levels: one write for the count, not a read and a
      // write per line (FR-29.5).
      const counted = [...new Set((doc.lines ?? []).map((l: any) => String(l.productId)).filter(Boolean))]
      if (counted.length) {
        await r.stockLevels.updateMany({ orgId, warehouseId: doc.warehouseId, productId: { $in: counted } } as any, { lastCountDate: new Date() } as any)
      }
    }

    const completed = await r.inventoryCounts.updateInOrg(id, orgId, {
      lines: priced,
      status: 'completed',
      completedAt: new Date(),
      completedBy: user.id,
      ...(adjustmentMovementId ? { adjustmentMovementId } : {}),
    } as any)

    createAuditEntry({ orgId, userId: user.id, action: 'complete', module: 'warehouse', entityType: 'inventory_count', entityId: id, entityName: doc.countNumber, ...(opts.correlationId ? { correlationId: opts.correlationId } : {}) })

    const { leaseUntil: _held, ...answer } = (completed ?? {}) as any
    return { completed: completed ? answer : null }
  } finally {
    // The hold goes when the completion ends. Completed, nothing takes one on this count again; failed, the
    // count is given back at once and the completion can be asked for again without waiting the hold out.
    stopRenewing()
    await InventoryCount.updateOne({ _id: id, orgId }, { $unset: { leaseUntil: 1 } }).exec().catch(() => undefined)
  }
}
