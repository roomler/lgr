import { mongoose } from 'db/connection'
import { Org, Product, ProductCategory, defaultVatRateOf } from 'db/models'
import { getRepos } from '../context.js'
import { logger } from '../logger/logger.js'
import { createAuditEntry } from './audit-log.service.js'
import { findSeparatorTwins } from './doc-import/matching.js'
import { DEFAULT_CATEGORY, newProductDoc } from './doc-import/persist-movement.js'
import { createWithSku } from './product-sku.service.js'

/**
 * „+ Нов продукт „…"" on a document line (FR-22.30, #3), and the New Product button beside a line's product search.
 *
 * The article search found nothing, so the user creates the article without leaving the document. It is born as an
 * imported article is (`newProductDoc` — doc-import's creator): the next SKU of the org's series (`product-sku.service`),
 * the price tiers of the org's tier template. Only what the import hard-codes for regal comes from the org instead: its
 * currency and its default VAT rate.
 *
 * Since 2026-12-14 the line's dialog is the Products page's own form (owner: "the same tabs … with same form and
 * fields"), and it sends every field of it: a SKU typed (else the next of the series), the codes, the description, the
 * type, the tags, the inventory settings and the price tiers the person set. What the form sends stands over what an
 * imported article is born with; what it leaves out keeps the import's value.
 *
 * The category defaults to „Общи", where every catalog-new article lands until it is
 * recategorised (`assign-din-tags`). An org that has no such category gets it — the API refuses an
 * article without a category, and the acme-corp demo has no categories at all.
 *
 * ⚠ Never a second copy. A name the catalog already has (or has but for separators, the doc-import
 * twins) is refused with the existing article, which the line can take instead: a fork splits an
 * article's stock across two rows that nothing reconciles (358 twin groups at regal).
 */

export class QuickProductError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'QuickProductError'
  }
}

/** The product form's fields besides the name, unit, category, rate and prices: each stored as the form sent it. */
export const QUICK_PRODUCT_FORM_FIELDS = [
  'barcode', 'tariffCode', 'code', 'description', 'type', 'isActive', 'trackInventory', 'minStockLevel', 'maxStockLevel',
  'costingMethod', 'standardCost', 'tags', 'priceTiers',
] as const

export interface QuickProductInput {
  name: string
  unit?: string
  /** A category of the org; absent (or null) → „Общи". */
  categoryId?: string | null
  /**
   * The category's NAME, as the product form sends it beside the id: not read. The article takes the name of the
   * category it lands in, so the two never disagree.
   */
  category?: string
  /** Absent → the org's default VAT rate. */
  taxRate?: number
  purchasePrice?: number
  sellingPrice?: number
  /** Kept as typed; absent or blank → the next SKU of the org's series. */
  sku?: string
  barcode?: string
  tariffCode?: string
  code?: string
  description?: string
  type?: string
  isActive?: boolean
  trackInventory?: boolean
  minStockLevel?: number
  maxStockLevel?: number
  costingMethod?: string | null
  standardCost?: number | null
  tags?: string[]
  /** The slots as the form set them; absent → the org's tier template. */
  priceTiers?: Array<Record<string, unknown>>
}

/** The form's fields the request carries: only those, so an absent one keeps what an imported article is born with. */
function formFieldsOf(input: QuickProductInput): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of QUICK_PRODUCT_FORM_FIELDS) if (input[key] !== undefined) out[key] = input[key]
  return out
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** „Общи", the org's landing category — made the first time it is needed. */
async function defaultCategory(orgId: string): Promise<{ _id: unknown; name: string }> {
  const lower = DEFAULT_CATEGORY.toLocaleLowerCase('bg')
  const found: any = await ProductCategory.findOne({ orgId, $or: [{ nameLower: lower }, { name: DEFAULT_CATEGORY }] } as any).lean().exec()
  if (found) return found
  try {
    const created: any = await ProductCategory.create({ orgId, name: DEFAULT_CATEGORY } as any)
    logger.info({ orgId }, `quick-product: created the default category „${DEFAULT_CATEGORY}"`)
    return created.toObject()
  } catch (e: any) {
    // A concurrent create made it first.
    if (e?.code !== 11000) throw e
    return (await ProductCategory.findOne({ orgId, name: DEFAULT_CATEGORY } as any).lean().exec()) as any
  }
}

export async function createQuickProduct(
  orgId: string,
  actor: { id: string },
  input: QuickProductInput,
): Promise<any> {
  const name = String(input.name || '').replace(/\s+/g, ' ').trim()
  if (!name) throw new QuickProductError(422, 'name_required', 'The article needs a name')

  const r = getRepos()
  const existing: any = await Product.findOne({ orgId, nameLower: name.toLocaleLowerCase('bg') } as any)
    .select('_id').lean().exec()
  if (existing) {
    throw new QuickProductError(409, 'product_exists', `„${name}" is already in the catalog`, {
      product: await r.products.findOne({ id: String(existing._id), orgId } as any),
    })
  }
  const twins = await findSeparatorTwins(orgId, name)
  if (twins.length) {
    throw new QuickProductError(409, 'product_exists',
      `„${name}" differs from ${twins.map(t => `${t.sku} „${t.name}"`).join(', ')} only in separators — pick that article`,
      { product: twins.length === 1 ? await r.products.findOne({ id: String(twins[0]._id), orgId } as any) : undefined, twins: twins.length },
    )
  }

  let category: { _id: unknown; name: string }
  if (input.categoryId) {
    const picked: any = mongoose.Types.ObjectId.isValid(input.categoryId)
      ? await ProductCategory.findOne({ orgId, _id: input.categoryId } as any).lean().exec()
      : null
    if (!picked) throw new QuickProductError(422, 'category_not_found', 'Category not found')
    category = picked
  } else {
    category = await defaultCategory(orgId)
  }

  const org: any = await Org.findById(orgId, { settings: 1 }).lean().exec()
  // The org is read as stored: one that never saved a default rate has the model's, not zero.
  const taxRate = input.taxRate !== undefined && input.taxRate !== null ? num(input.taxRate) : defaultVatRateOf(org)
  const currency = org?.settings?.baseCurrency || 'EUR'
  const cost = Math.max(0, num(input.purchasePrice))
  const selling = input.sellingPrice !== undefined && input.sellingPrice !== null ? Math.max(0, num(input.sellingPrice)) : undefined

  // A SKU typed in the form, kept as typed; else the next of the org's series: one atomic counter for every door, a SKU
  // typed ahead of it skipped.
  const created: any = await createWithSku(orgId, input.sku, sku => Product.create({
    ...newProductDoc(orgId, { name, unit: input.unit || 'pcs', cost, selling, tiers: {} }, {
      sku, categoryName: category.name, categoryId: category._id, currency, taxRate,
    }),
    ...formFieldsOf(input),
  }))
  const id = String(created._id)
  createAuditEntry({ orgId, userId: actor.id, action: 'create', module: 'warehouse', entityType: 'product', entityId: id, entityName: name })
  return r.products.findOne({ id, orgId } as any)
}
