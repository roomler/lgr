import { Elysia, t } from 'elysia'
import { AnObject } from 'services/http/body-schemas'
import { AppAuthService } from '../auth/app-auth.service.js'
import { getRepos } from 'services/context'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { removeUnusedProduct } from 'services/biz/product-delete.service'
import { recordProductTags, updateProductAs } from 'services/biz/product-save.service'
import { importProducts, readImportUpload } from 'services/biz/product-import.service'
import { resolveProductListFilter } from 'services/biz/product-list-query'
import { lookupProductCode } from 'services/biz/product-code-lookup'
import { QuickProductError, createQuickProduct } from 'services/biz/quick-product.service'
import { createWithSku, peekNextSku } from 'services/biz/product-sku.service'
import { findProductsByTierPrice, tierForSortKey } from 'services/biz/product-tier-sort'
import { allowLongRequest } from '../../lib/long-request.js'
import { findProductsByStockColumn, stockColumnForSortKey } from 'services/biz/product-stock-sort'
import { can, grantOf } from 'services/biz/access/evaluate'
import { exportProducts } from 'services/biz/product-export.service'
import { keepStoredCosts, redactProduct, redactProducts } from 'config/access'
import { PRODUCT_CODE_MAX, PRODUCT_TARIFF_CODE_MAX } from 'config/constants'
import { PRODUCT_EXPORT_LIMITS } from 'config/product-export'
import { LIST_SORTS, chooseListSort } from 'config/list-sorts'
import { listProjection } from 'config/list-rows'
import { PRODUCT_SEARCH_INDEX } from 'services/biz/search.utils'

/** What an article is (`PRODUCT_TYPES`). One list for the create and the update route. */
const PRODUCT_TYPE = t.Union([
  t.Literal('goods'),
  t.Literal('service'),
  t.Literal('raw_material'),
  t.Literal('finished_product'),
])

/** The body of the Products export (`config/product-export#ProductExportRequest`). */
const PRODUCT_EXPORT_BODY = t.Object({
  format: t.Union([t.Literal('xlsx'), t.Literal('pdf')]),
  scope: t.Union([t.Literal('selected'), t.Literal('filter'), t.Literal('all')]),
  productIds: t.Optional(t.Array(t.String({ maxLength: 64 }), { maxItems: PRODUCT_EXPORT_LIMITS.xlsx })),
  // The list's query keys, as `GET /warehouse/product` takes them (a tag list may be a list).
  filter: t.Optional(t.Record(t.String(), t.Union([t.String(), t.Number(), t.Boolean(), t.Array(t.String())]))),
  // How the list shows its rows, for every scope (they select nothing); null = not given.
  sortBy: t.Optional(t.Union([t.String({ maxLength: 64 }), t.Null()])),
  sortOrder: t.Optional(t.Union([t.Literal('asc'), t.Literal('desc'), t.Null()])),
  warehouseId: t.Optional(t.Union([t.String({ pattern: '^([0-9a-fA-F]{24})?$' }), t.Null()])),
  columns: t.Array(t.String({ maxLength: 64 }), { minItems: 1, maxItems: 100 }),
  labels: t.Record(t.String(), t.String({ maxLength: 300 })),
  meta: t.Optional(t.Array(t.Object({ label: t.String({ maxLength: 200 }), value: t.String({ maxLength: 500 }) }), { maxItems: 20 })),
  title: t.Optional(t.String({ maxLength: 200 })),
  locale: t.Optional(t.String({ maxLength: 10 })),
})

const EXPORT_REFUSAL = { code: 'permission_required', capabilities: ['products.export'], message: 'Not part of your role: products.export' } as const

/** The filter fields of the Products list's plain query: the org, and the active switch (FR-22.48). */
const PLAIN_LIST_FIELDS = new Set(['orgId', 'isActive'])

/**
 * FR-30.2: the index a declared sort is served by, for a query that filters on nothing but the org and the active
 * switch. Any other filter (a category, a tag, an id list) is left to the planner, which may read a narrower index.
 */
function sortIndexOf(key: string, filter: Record<string, unknown>): string | undefined {
  const served = LIST_SORTS.products.keys[key]?.served
  if (!served || !('index' in served)) return undefined
  return Object.keys(filter).every((f) => PLAIN_LIST_FIELDS.has(f)) ? served.index : undefined
}

export const productController = new Elysia({ prefix: '/org/:orgId/warehouse/product' })
  .use(AppAuthService)
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    // FR-22.48 / FR-28.3: the list's filters, resolved to one query by `resolveProductListFilter` (the same builder
    // the order preview of FR-28.16 resolves "all that match the filter" with). A caller who may not read bills is
    // refused the supplier filters.
    const resolved = await resolveProductListFilter(orgId, query as Record<string, unknown>, user)
    if (resolved.refusal) return status(resolved.refusal.statusCode, resolved.refusal.body)
    const { filter } = resolved

    const page = Math.max(0, Number(query.page) || 0)
    const size = query.size !== undefined ? Number(query.size) : 10
    // FR-30.2: a sort the list declares (`config/list-sorts`), else the list's default.
    const chosen = chooseListSort('products', query.sortBy, query.sortOrder)
    const sortOrder = chosen.order

    // A price tier's column (`tier_1`) sorts by that tier's price, and a stock column by the figure
    // its cell shows; a plain find can do neither.
    const tier = tierForSortKey(chosen.key)
    const stockColumn = stockColumnForSortKey(chosen.key)
    const plain = LIST_SORTS.products.keys[chosen.key] ? chosen : chooseListSort('products', undefined, undefined)
    // FR-30.7: `fields=list` (the grid, the pickers) answers rows: a slot's name and price, not its filters.
    const select = listProjection('products', query.fields)
    const sortIndex = sortIndexOf(plain.key, filter as Record<string, unknown>)
    const result = tier
      ? await findProductsByTierPrice(r.products, filter, tier, sortOrder, page, size, select)
      : stockColumn
        ? await findProductsByStockColumn(r.products, orgId, filter, stockColumn, (query.warehouseId as string) || undefined, sortOrder, page, size, select)
        : await r.products.findAll(
          filter,
          // FR-30.12: a type-ahead reads one row more than it shows: `count=none` counts nothing, `count=when-more` only
          // when more follow (the line search's "Show all N results").
          { page, size, sort: { [plain.field]: plain.order }, ...(query.count === 'none' ? { count: false as const } : query.count === 'when-more' ? { count: 'when-more' as const } : {}) },
          // FR-30.11: a search reads the search field's index, which the planner passed over for the sort's. Only when the
          // search reads that field alone (`indexedSearch`): a supplier's code or an article without the field is read
          // from documents, which those keys cannot answer.
          // FR-30.2: the plain list (the org and the active switch, no other filter) reads the page through the index
          // its sort declares. The search index answers "active" from its keys too, so the planner may pick it (or keep
          // it cached for this shape) and sort every active article in memory.
          { select, ...(resolved.indexedSearch ? { hint: PRODUCT_SEARCH_INDEX } : sortIndex ? { index: sortIndex } : {}) },
        )
    // FR-27.6: the cost figures only for a role that holds `products.costs`; absent, not blanked.
    const items = redactProducts(grantOf(user as any), result.items as any[])
    return { ...result, products: items, items }
  }, { isSignIn: true })
  .post(
    '/',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      // Sanitize customPrices: convert empty strings to undefined for ObjectId/Date fields
      if (body.customPrices) {
        body.customPrices = body.customPrices.map((cp: any) => ({
          ...cp,
          contactId: cp.contactId || undefined,
          validFrom: cp.validFrom || undefined,
          validTo: cp.validTo || undefined,
        }))
      }

      // FR-27.6: a role without the cost figures sets none.
      const grant = grantOf(user as any)
      // No SKU (or a blank one): the next of the org's series, whose counter every door shares (`product-sku.service`).
      const fields = { ...keepStoredCosts(grant, body, null), orgId } as any
      const product = await createWithSku(orgId, body.sku, sku => r.products.create({ ...fields, sku }))

      createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'warehouse', entityType: 'product', entityId: product.id, entityName: (product as any).name })

      await recordProductTags(orgId, body.tags)

      return { product: redactProduct(grant, product as any) }
    },
    {
      isSignIn: true,
      body: t.Object({
        sku: t.Optional(t.String()),
        barcode: t.Optional(t.String()),
        name: t.String({ minLength: 1 }),
        tariffCode: t.Optional(t.String({ maxLength: PRODUCT_TARIFF_CODE_MAX })),
        code: t.Optional(t.String({ maxLength: PRODUCT_CODE_MAX })),
        description: t.Optional(t.String()),
        category: t.String({ minLength: 1 }),
        type: PRODUCT_TYPE,
        unit: t.String({ minLength: 1 }),
        purchasePrice: t.Optional(t.Number()),
        sellingPrice: t.Optional(t.Number()),
        currency: t.Optional(t.String()),
        taxRate: t.Optional(t.Number()),
        trackInventory: t.Optional(t.Boolean()),
        isActive: t.Optional(t.Boolean()),
        minStockLevel: t.Optional(t.Number()),
        maxStockLevel: t.Optional(t.Number()),
        reorderLevel: t.Optional(t.Number()),
        reorderQuantity: t.Optional(t.Number()),
        tags: t.Optional(t.Array(t.String())),
        costingMethod: t.Optional(t.Union([t.Literal('wac'), t.Literal('fifo'), t.Literal('lifo'), t.Literal('fefo'), t.Literal('standard'), t.Null()])),
        standardCost: t.Optional(t.Union([t.Number(), t.Null()])),
        categoryId: t.Optional(t.Union([t.String(), t.Null()])),
        customPrices: t.Optional(t.Array(AnObject)),
        tagPrices: t.Optional(t.Array(AnObject)),
        categoryPrices: t.Optional(t.Array(AnObject)),
        priceTiers: t.Optional(t.Array(AnObject)),
      }),
    },
  )
  // FR-22.30: „+ Нов продукт „…"" from a document line, and the New Product button beside its search: the next SKU (or
  // the one typed), the org's tier template under what the form set, „Общи" unless a category is chosen. 409
  // `product_exists` (with the article) for a name the catalog already has. See services/biz/quick-product.service.ts.
  // Since 2026-12-14 the line's dialog is the product form, and this schema names each of its fields
  // (`integration/product-form-fields.flow.test.ts` holds the two to each other): one it does not name never arrives.
  .post(
    '/quick',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      try {
        const grant = grantOf(user as any)
        const product = await createQuickProduct(orgId, user, keepStoredCosts(grant, body, null) as typeof body)
        await recordProductTags(orgId, body.tags)
        return { product: redactProduct(grant, product as any) }
      } catch (e: any) {
        if (e instanceof QuickProductError) return status(e.statusCode, { code: e.code, message: e.message, ...(e.details || {}) })
        throw e
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 300 }),
        unit: t.Optional(t.String({ minLength: 1 })),
        categoryId: t.Optional(t.Union([t.String(), t.Null()])),
        category: t.Optional(t.String()),
        taxRate: t.Optional(t.Number({ minimum: 0, maximum: 100 })),
        purchasePrice: t.Optional(t.Number({ minimum: 0 })),
        sellingPrice: t.Optional(t.Number({ minimum: 0 })),
        sku: t.Optional(t.String()),
        barcode: t.Optional(t.String()),
        tariffCode: t.Optional(t.String({ maxLength: PRODUCT_TARIFF_CODE_MAX })),
        code: t.Optional(t.String({ maxLength: PRODUCT_CODE_MAX })),
        description: t.Optional(t.String()),
        type: t.Optional(PRODUCT_TYPE),
        isActive: t.Optional(t.Boolean()),
        trackInventory: t.Optional(t.Boolean()),
        minStockLevel: t.Optional(t.Number()),
        maxStockLevel: t.Optional(t.Number()),
        costingMethod: t.Optional(t.Union([t.Literal('wac'), t.Literal('fifo'), t.Literal('lifo'), t.Literal('fefo'), t.Literal('standard'), t.Null()])),
        standardCost: t.Optional(t.Union([t.Number(), t.Null()])),
        tags: t.Optional(t.Array(t.String())),
        priceTiers: t.Optional(t.Array(AnObject)),
      }),
    },
  )
  // FR-33.11: the article a typed or scanned code names, by the till's rule (exact barcode, else exact SKU, else the
  // one active article the search finds): `{ product, matchedBy }`, or `{ product: null, matchedBy: null }` when the
  // code names none or several. Under the read rule of `GET /warehouse/product`, so a count role needs no till rights.
  .get('/lookup', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const code = typeof query.code === 'string' ? query.code.trim() : ''
    const hit = code ? await lookupProductCode(orgId, code, query) : null
    if (!hit) return { product: null, matchedBy: null }
    return { product: redactProduct(grantOf(user), hit.product), matchedBy: hit.matchedBy }
  }, { isSignIn: true })
  // The Products page's Export (owner, 2026-12-10; `config/product-export`, `services/biz/product-export.service.ts`):
  // the ticked, the filtered or every active article, in the list's order, the chosen columns, as xlsx or pdf.
  .post('/export', async ({ params: { orgId }, body, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    if (!can(user, 'products.export')) return status(403, EXPORT_REFUSAL)
    const done = await exportProducts(orgId, body, user)
    if ('refusal' in done) return status(done.refusal.statusCode, done.refusal.body)
    const { bytes, contentType, filename } = done.file
    return new Response(bytes, { headers: { 'content-type': contentType, 'content-disposition': `attachment; filename="${filename}"` } })
  }, { isSignIn: true, body: PRODUCT_EXPORT_BODY })
  // The Products page's Import (owner, 2026-12-14, #1225; `config/product-import`, `services/biz/product-import.service.ts`):
  // the Export's Excel file back, any of its columns in any order, matched by SKU. `dryRun` answers what it would
  // change and writes nothing; without it the ticked fields are saved through the form's path, and a quantity per
  // warehouse is booked as a completed inventory count. Multipart: `file` and `options` (JSON), read by hand.
  // A file of every article with every row changed is a minute's work (25,000 rows: 59 s, measured): past Elysia's 30 s.
  .post('/import', async ({ params: { orgId }, body, request, server, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    allowLongRequest(server, request)
    const upload = await readImportUpload(body, request)
    if ('refusal' in upload) return status(upload.refusal.statusCode, upload.refusal.body)
    const done = await importProducts(orgId, upload, user)
    if ('refusal' in done) return status(done.refusal.statusCode, done.refusal.body)
    return done.summary
  }, { isSignIn: true })
  // The SKU an article created without one gets next, without drawing it: what the new-article form shows.
  .get('/next-sku', async ({ params: { orgId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    return peekNextSku(orgId)
  }, { isSignIn: true })
  .get('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const product = await r.products.findOne({ id, orgId } as any)
    if (!product) return status(404, { message: 'Product not found' })

    return { product: redactProduct(grantOf(user as any), product as any) }
  }, { isSignIn: true })
  .put(
    '/:id',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      const existing = await r.products.findOne({ id, orgId } as any)
      if (!existing) return status(404, { message: 'Product not found' })

      // Sanitize customPrices: convert empty strings to undefined for ObjectId/Date fields
      if (body.customPrices) {
        body.customPrices = body.customPrices.map((cp: any) => ({
          ...cp,
          contactId: cp.contactId || undefined,
          validFrom: cp.validFrom || undefined,
          validTo: cp.validTo || undefined,
        }))
      }

      // The save keeps what the role may not see, audits and records the tags: `services/biz/product-save.service.ts`,
      // the path the Products import (#1225) saves each article through too.
      const product = await updateProductAs(orgId, id, body as Record<string, unknown>, user, { existing })
      if (!product) return status(404, { message: 'Product not found' })

      return { product: redactProduct(grantOf(user as any), product as any) }
    },
    {
      isSignIn: true,
      body: t.Object({
        sku: t.Optional(t.String()),
        barcode: t.Optional(t.String()),
        name: t.Optional(t.String()),
        tariffCode: t.Optional(t.String({ maxLength: PRODUCT_TARIFF_CODE_MAX })),
        code: t.Optional(t.String({ maxLength: PRODUCT_CODE_MAX })),
        description: t.Optional(t.String()),
        category: t.Optional(t.String()),
        // ⚠ A field this schema does not name never reaches the handler: Elysia drops it and answers 200. `type` was
        // missing here from the first commit, so the form's Type select never saved on an existing article.
        type: t.Optional(PRODUCT_TYPE),
        unit: t.Optional(t.String()),
        purchasePrice: t.Optional(t.Number()),
        sellingPrice: t.Optional(t.Number()),
        currency: t.Optional(t.String()),
        taxRate: t.Optional(t.Number()),
        trackInventory: t.Optional(t.Boolean()),
        minStockLevel: t.Optional(t.Number()),
        maxStockLevel: t.Optional(t.Number()),
        tags: t.Optional(t.Array(t.String())),
        costingMethod: t.Optional(t.Union([t.Literal('wac'), t.Literal('fifo'), t.Literal('lifo'), t.Literal('fefo'), t.Literal('standard'), t.Null()])),
        standardCost: t.Optional(t.Number()),
        isActive: t.Optional(t.Boolean()),
        categoryId: t.Optional(t.Union([t.String(), t.Null()])),
        customPrices: t.Optional(t.Array(AnObject)),
        tagPrices: t.Optional(t.Array(AnObject)),
        categoryPrices: t.Optional(t.Array(AnObject)),
        priceTiers: t.Optional(t.Array(AnObject)),
      }),
    },
  )
  .delete('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const existing = await r.products.findOne({ id, orgId } as any)
    if (!existing) return status(404, { message: 'Product not found' })

    // Owner, 2026-12-23 (#1564): a product nothing uses goes for good, any other is deactivated.
    if (await removeUnusedProduct(orgId, id)) {
      createAuditEntry({ orgId, userId: user.id, action: 'delete', module: 'warehouse', entityType: 'product', entityId: id, entityName: (existing as any).name })
      return { message: 'Product deleted', deleted: true }
    }

    await r.products.updateInOrg(id, orgId, { isActive: false, deactivatedAt: new Date() } as any)

    createAuditEntry({ orgId, userId: user.id, action: 'deactivate', module: 'warehouse', entityType: 'product', entityId: id, entityName: (existing as any).name })

    return { message: 'Product deactivated', deleted: false }
  }, { isSignIn: true })
