import { mongoose } from 'db/connection'
import { DocFile, Product, ProductGroupMap, StockLevel } from 'db/models'
import { refLeaves } from 'db/plugins/reference-guard'

/**
 * Delete on a product (owner, 2026-12-23, #1564): one that nothing uses is removed for good, any other is deactivated
 * (`isActive: false`), so the records that name it still read it. Until then every delete deactivated, and a shop that
 * tidied its list kept thousands of articles nobody could see.
 *
 * What uses it is found from the schemas, not listed by hand, as a contact's is (`contact-usage.service.ts`): each
 * model's `ref: 'Product'` paths, so a model added later counts the day it is added. Two models do not count, as they
 * mean nothing without the product and are removed with it:
 * - its stock levels, unless one holds a positive or reserved quantity: goods on a shelf are written off by a
 *   document, never by a delete. A level at or below zero that no movement explains is an import's leftover;
 * - its books-group mapping.
 *
 * A filed document's stored analysis names products as text, outside any schema, and counts too: it is what an import
 * not yet booked will book.
 *
 * ⚠ The look and the removal are two steps, as a contact's are: a document naming the product in that same instant is
 * not caught. Its stock is: the levels are read again inside the transaction.
 */

/** Removed with the product, so no reason to keep it. */
const GOES_WITH_IT: ReadonlySet<string> = new Set([StockLevel.modelName, ProductGroupMap.modelName])
/** Where a filed document's analysis keeps a product's id, as text. */
const ANALYSIS_PATHS = [
  'analysis.mapped.lines.productId', 'analysis.diagnostics.perLine.productId', 'analysis.extraMovements.lines.productId',
] as const

/** Whether any record of the org names the product, other than those removed with it. */
export async function productIsUsed(orgId: string, productId: string): Promise<boolean> {
  const org = new mongoose.Types.ObjectId(orgId)
  const id = new mongoose.Types.ObjectId(productId)
  const looks: Promise<unknown>[] = [
    DocFile.exists({ orgId: org, $or: ANALYSIS_PATHS.map(p => ({ [p]: productId })) }).exec(),
  ]
  for (const name of mongoose.modelNames()) {
    if (GOES_WITH_IT.has(name)) continue
    const model = mongoose.model(name)
    const paths = new Set(refLeaves(model.schema).filter(l => l.ref === Product.modelName).map(l => l.path.filter(s => s !== '*').join('.')))
    if (!paths.size) continue
    looks.push(model.exists({ ...(model.schema.path('orgId') ? { orgId: org } : {}), $or: [...paths].map(p => ({ [p]: id })) }).exec())
  }
  return (await Promise.all(looks)).some(Boolean)
}

/** Removes the product for good when nothing uses it. False: it is used or has stock, and nothing was written. */
export async function removeUnusedProduct(orgId: string, productId: string): Promise<boolean> {
  if (await productIsUsed(orgId, productId)) return false
  const ofProduct = { orgId, productId }
  const session = await mongoose.startSession()
  try {
    return await session.withTransaction(async () => {
      const held = await StockLevel.exists({ ...ofProduct, $or: [{ quantity: { $gt: 0 } }, { reservedQuantity: { $gt: 0 } }] }).session(session).exec()
      if (held) return false
      await StockLevel.deleteMany(ofProduct, { session }).exec()
      await ProductGroupMap.deleteMany(ofProduct, { session }).exec()
      const { deletedCount } = await Product.deleteOne({ _id: productId, orgId }, { session }).exec()
      return deletedCount === 1
    })
  } finally {
    await session.endSession()
  }
}
