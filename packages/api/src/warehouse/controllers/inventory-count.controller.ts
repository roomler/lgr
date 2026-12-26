import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { getRepos } from 'services/context'
import { nextCountNumber } from 'services/biz/count-number'
import { dateLeavesNumberYear } from 'services/biz/number-year-lock'
import { completeInventoryCount, countBusy } from 'services/biz/inventory-count-complete.service'
import { createAuditEntry, diffChanges } from 'services/biz/audit-log.service'
import { clientCreate, clientUpdate } from 'services/biz/server-owned'
import { buildSearchFilter } from 'services/biz/search.utils'
import { priceCountLines } from 'services/biz/inventory-count-pricing'
import { articleRepeatedRefusal, warehouseLockedRefusal } from 'services/biz/inventory-count-lines'
import { grantOf } from 'services/biz/access/evaluate'
import { seesCosts } from 'config/access'

/** FR-27.11.C.1: a count's lines without their cost for a role that does not see the costs. */
const withoutCost = (user: any, lines: any[]) => (seesCosts(grantOf(user)) ? lines : lines.map(({ varianceCost: _cost, ...l }) => l))

/**
 * What an edit or a delete asks of a count: not completed, and not held by a completion under way (`leaseUntil`,
 * taken by `POST /:id/complete`). In the write's own filter, so one that the completion overtook finds nothing.
 * An edit that landed while a completion booked was overwritten by it; a delete left the adjustment without its
 * count (#713).
 */
const openCount = (now = new Date()) => ({
  status: { $ne: 'completed' },
  $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lt: now } }],
})
const heldNow = (count: any) => !!count?.leaseUntil && new Date(count.leaseUntil).getTime() > Date.now()

// A PUT never carries `orgId`: a document does not move between orgs (FR-20.7). `updateInOrg`
// drops it too; this answers 422 instead of ignoring it. What else a body may not choose (the
// fields the server sets) is refused in the handlers: `services/biz/server-owned.ts`.
// FR-32.18 (#797): a create declares its body as an object. Its values are the model's to judge: the document goes
// through `clientCreate` and the model's validators, and a value the model refuses answers 422 naming the field.
const createBody = t.Object({}, { additionalProperties: true })
const updateBody = t.Object({ orgId: t.Optional(t.Never()) }, { additionalProperties: true })

export const inventoryCountController = new Elysia({ prefix: '/org/:orgId/warehouse/inventory-count' })
  .use(AppAuthService)
  .get('/', async ({ params: { orgId }, query, user }) => {
    const r = getRepos()

    const filter: Record<string, any> = { orgId }
    if (query.search) {
      const searchFilter = buildSearchFilter(query.search as string, ['countNumber'])
      Object.assign(filter, searchFilter)
    }
    if (query.productId) filter['lines.productId'] = query.productId

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10
    const sortBy = (query.sortBy as string) || 'createdAt'
    const sortOrder = (query.sortOrder as string) === 'asc' ? 1 : -1

    const result = await r.inventoryCounts.findAll(filter, { page, size, sort: { [sortBy]: sortOrder } })

    // Lookup warehouse names
    const whIds = new Set<string>()
    for (const ic of result.items) if (ic.warehouseId) whIds.add(ic.warehouseId)
    const warehouses = whIds.size > 0 ? await r.warehouses.findMany({ orgId, id: { $in: [...whIds] } } as any) : []
    const whMap = new Map(warehouses.map(w => [w.id, w]))

    const inventoryCounts = result.items.map(ic => {
      // FR-04 (#11): when filtered to one product, surface that product's line figures so
      // the product page's counts tab can show System / Counted / ±Variance per document.
      const productLine = query.productId
        ? ic.lines?.find(l => String(l.productId) === String(query.productId))
        : undefined
      return {
        ...ic,
        number: ic.countNumber,
        warehouseName: whMap.get(ic.warehouseId)?.name || '',
        itemCount: ic.lines?.length || 0,
        varianceCount: ic.lines?.filter(l => l.variance !== 0).length || 0,
        ...(productLine
          ? {
              productSystemQty: productLine.systemQuantity,
              productCountedQty: productLine.countedQuantity,
              productVariance: productLine.variance,
            }
          : {}),
      }
    })

    // FR-27.11.C.1: no line's cost for a role that does not see the costs.
    const shown = seesCosts(grantOf(user as any)) ? inventoryCounts : inventoryCounts.map((ic: any) => (Array.isArray(ic.lines) ? { ...ic, lines: withoutCost(user, ic.lines) } : ic))
    return { inventoryCounts: shown, total: result.total, page: result.page, size: result.size, totalPages: result.totalPages }
  }, { isSignIn: true })
  .get('/:id', async ({ params, user }) => {
    const r = getRepos()

    const doc = await r.inventoryCounts.findByIdInOrg(params.id, params.orgId)
    if (!doc) return { inventoryCount: null }

    // Lookup product names for lines
    const productIds = new Set<string>()
    for (const l of doc.lines) if (l.productId) productIds.add(l.productId)
    const products = productIds.size > 0
      ? await r.products.findMany({ orgId: params.orgId, id: { $in: [...productIds] } } as any)
      : []
    const productMap = new Map(products.map(p => [p.id, p]))

    const lines = doc.lines.map(l => ({
      ...l,
      productName: productMap.get(l.productId)?.name || '',
      productSku: productMap.get(l.productId)?.sku || '',
      // FR-33.2: the form's line filter reads the barcode too.
      productBarcode: productMap.get(l.productId)?.barcode || '',
      // FR-33.11: the Unit column of an edit page, without a second read of the catalogue.
      productUnit: productMap.get(l.productId)?.unit || '',
    }))

    return { inventoryCount: { ...doc, lines: withoutCost(user, lines) } }
  }, { isSignIn: true })
  .post('/', async ({ params, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const data = clientCreate('InventoryCount', body, { orgId: params.orgId, createdBy: user.id, status: 'in_progress' })
    // FR-33.13: one line per article.
    const repeated = await articleRepeatedRefusal(params.orgId, data.lines)
    if (repeated) return status(422, repeated)
    // FR-27.11.C.4: priced here, from the stock level's average cost; the body's figure is ignored.
    const lines = await priceCountLines(params.orgId, data.warehouseId, data.lines)
    // Last, so a body that is refused above takes no number.
    const countNumber = await nextCountNumber(params.orgId, data.date)
    const item = await r.inventoryCounts.create({ ...data, lines, orgId: params.orgId, createdBy: user.id, countNumber } as any)

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'create', module: 'warehouse', entityType: 'inventory_count', entityId: item.id, entityName: countNumber })

    return { inventoryCount: item && { ...(item as any), lines: withoutCost(user, (item as any).lines ?? []) } }
  }, { isSignIn: true, body: createBody })
  .put('/:id', async ({ params, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const existing = await r.inventoryCounts.findByIdInOrg(params.id, params.orgId)
    if (!existing) return status(404, { message: 'Not found' })
    // A completed count has already booked its adjustment movement — editing it would
    // silently diverge from the stock it corrected. Corrections = a new count.
    if (existing && existing.status === 'completed') {
      return status(409, {
        message: `Inventory count ${(existing as any).countNumber} is completed and linked to movement ${(existing as any).adjustmentMovementId || '—'}. Create a new count to correct it.`,
      })
    }
    if (heldNow(existing)) return status(409, countBusy(existing))
    // #1406: its date stays in its number's year (`number-year-lock.ts`). A count holds its `IC` number from the moment
    // it is made; a completed one is not edited at all (above).
    const held = existing as { countNumber?: unknown; date?: unknown }
    const leaves = await dateLeavesNumberYear(params.orgId, held.countNumber, held.date, (body as { date?: unknown }).date)
    if (leaves) return status(422, leaves)
    // FR-27.11.C.4: priced here, from the stock level's average cost; the body's figure is ignored.
    const update: any = clientUpdate('InventoryCount', body, existing)
    // FR-33.14: a count with lines keeps its warehouse. FR-33.13: one line per article.
    const locked = warehouseLockedRefusal(existing, update)
    if (locked) return status(422, locked)
    if (Array.isArray(update.lines)) {
      const repeated = await articleRepeatedRefusal(params.orgId, update.lines)
      if (repeated) return status(422, repeated)
    }
    if (Array.isArray(update.lines)) update.lines = await priceCountLines(params.orgId, update.warehouseId ?? (existing as any).warehouseId, update.lines)
    const item = await r.inventoryCounts.updateInOrg(params.id, params.orgId, update, openCount(), { validate: true })
    if (!item) {
      // A completion took the count between the read above and this write.
      const now = await r.inventoryCounts.findByIdInOrg(params.id, params.orgId)
      if (!now) return status(404, { message: 'Not found' })
      if (now.status === 'completed') {
        return status(409, { message: `Inventory count ${(now as any).countNumber} is completed and linked to movement ${(now as any).adjustmentMovementId || '—'}. Create a new count to correct it.` })
      }
      return status(409, countBusy(now))
    }

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'update', module: 'warehouse', entityType: 'inventory_count', entityId: params.id, entityName: (existing as any)?.countNumber, changes: existing ? diffChanges(existing as any, item as any) : undefined })

    return { inventoryCount: item && { ...(item as any), lines: withoutCost(user, (item as any).lines ?? []) } }
  }, { isSignIn: true, body: updateBody })
  .delete('/:id', async ({ params, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()
    const existing = await r.inventoryCounts.findByIdInOrg(params.id, params.orgId)
    if (!existing) return status(404, { message: 'Not found' })
    // Deleting a completed count would orphan its adjustment movement (the stock change
    // stays!) — the ledger would show a correction whose document no longer exists.
    if (existing && existing.status === 'completed') {
      return status(409, {
        message: `Inventory count ${(existing as any).countNumber} is completed and linked to movement ${(existing as any).adjustmentMovementId || '—'} — it can no longer be deleted.`,
      })
    }
    if (heldNow(existing)) return status(409, countBusy(existing))
    if (!(await r.inventoryCounts.deleteInOrg(params.id, params.orgId, openCount()))) {
      // A completion took the count between the read above and this delete.
      const now = await r.inventoryCounts.findByIdInOrg(params.id, params.orgId)
      if (!now) return status(404, { message: 'Not found' })
      if (now.status === 'completed') {
        return status(409, { message: `Inventory count ${(now as any).countNumber} is completed and linked to movement ${(now as any).adjustmentMovementId || '—'} — it can no longer be deleted.` })
      }
      return status(409, countBusy(now))
    }

    createAuditEntry({ orgId: params.orgId, userId: user.id, action: 'delete', module: 'warehouse', entityType: 'inventory_count', entityId: params.id, entityName: (existing as any)?.countNumber })

    return { success: true }
  }, { isSignIn: true })
  // The completion's body is `services/biz/inventory-count-complete.service.ts`, which the Products import (#1225) runs too.
  .post('/:id/complete', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const done = await completeInventoryCount(orgId, id, user)
    if ('refusal' in done) return status(done.refusal.statusCode, done.refusal.body)
    const answer = done.completed
    return { inventoryCount: answer && { ...answer, lines: withoutCost(user, answer.lines ?? []) } }
  }, { isSignIn: true })

