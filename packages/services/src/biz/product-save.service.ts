import type { IProduct } from 'dal'
import { keepStoredCosts } from 'config/access'
import { getRepos } from '../context.js'
import { createAuditEntry, diffChanges, recordAuditEntry } from './audit-log.service.js'
import { grantOf, type AccessCaller } from './access/evaluate.js'

/**
 * Saving an article that exists: ONE path for `PUT /warehouse/product/:id` (the product form's Save) and the Products
 * import (#1225), so what a save keeps holds for both:
 *   - a role writes no figure it cannot see (`keepStoredCosts`: the cost figures, a price level it is not given; the
 *     slots merge by name);
 *   - the write goes through the repository's update, whose hooks keep the lowered mirrors and the search field;
 *   - an `update` entry in the audit trail with each field's before and after;
 *   - the tags it was saved with join the org's tag vocabulary.
 */

/** The tags an article was saved with, into the org's product tag vocabulary (what the tag fields offer next). */
export async function recordProductTags(orgId: string, tags: string[] | undefined): Promise<void> {
  if (!tags?.length) return
  const r = getRepos()
  for (const value of tags) {
    const existing = await r.tags.findOne({ orgId, type: 'product', value } as any)
    if (!existing) await r.tags.create({ orgId, type: 'product', value } as any)
  }
}

export interface ProductUpdateOptions {
  /** The article as stored, read in the org (the caller has checked it is there). */
  existing: IProduct
  /** The audit entry joins a batch (the import's), under its parent entry. */
  correlationId?: string
  /** The fields the audit entry compares; absent, every field of the saved article (the form's whole save). */
  auditFields?: string[]
  /** Write the audit entry before answering: a batch of thousands writes its entries as it goes, not all at once. */
  awaitAudit?: boolean
}

export async function updateProductAs(
  orgId: string,
  id: string,
  body: Record<string, unknown>,
  user: AccessCaller & { id: string },
  opts: ProductUpdateOptions,
): Promise<IProduct | null> {
  const grant = grantOf(user)
  // FR-27.6: a role that read the product without its costs keeps the stored ones: its body has none to send,
  // and the tiers it sends come back with the cost slot and every margin as stored.
  const product = await getRepos().products.updateInOrg(id, orgId, keepStoredCosts(grant, body, opts.existing as any) as any)
  if (!product) return null

  const entry = {
    orgId, userId: user.id, action: 'update', module: 'warehouse', entityType: 'product', entityId: id, entityName: (product as any).name,
    changes: diffChanges(opts.existing as any, product as any, opts.auditFields),
    ...(opts.correlationId ? { correlationId: opts.correlationId } : {}),
  }
  if (opts.awaitAudit) await recordAuditEntry(entry)
  else createAuditEntry(entry)

  await recordProductTags(orgId, body.tags as string[] | undefined)
  return product
}
