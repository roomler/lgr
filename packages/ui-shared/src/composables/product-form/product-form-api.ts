import { httpClient } from '../useHttpClient'

/**
 * The calls of the product form (`useProductForm`) and of the New Product dialog of a document line
 * (`components/product-form/NewProductDialog.vue`), under the tab's org (`orgUrl`, `/org/<id>`). The form is ui-shared's:
 * the Products page and every document line render it, so its calls are here and not in one module's `api/`. Each
 * function takes the body its route's schema declares and gives the answer its handler returns.
 */

/** A category the form offers (`GET /warehouse/product-category`). */
export interface ProductFormCategory {
  _id: string
  name: string
}

/** The org's product categories, every one: `size: 0` (the route's own page is 100). */
export async function listFormCategories(orgUrl: string): Promise<ProductFormCategory[]> {
  const { data } = await httpClient.get(`${orgUrl}/warehouse/product-category`, { params: { size: 0 } })
  return data.productCategories
}

/**
 * The VAT rate the org's documents preselect (`GET /org/:orgId`, `orgForClient`), or null when the org has none set.
 * A new article starts at it instead of 0 % (FR-22 B-3).
 */
export async function orgDefaultVatRate(orgUrl: string): Promise<number | null> {
  const { data } = await httpClient.get(orgUrl)
  const rate = data.org?.settings?.taxConfig?.defaultVatRate
  return typeof rate === 'number' ? rate : null
}

/**
 * The SKU the next article created without one gets (`GET /warehouse/product/next-sku`), the org's series as the
 * sequences page configures it. A look: it draws nothing, so the article saved may get a later one if another was made
 * meanwhile.
 */
export async function peekNextSku(orgUrl: string): Promise<{ next: string; prefix: string; pad: number; counter: number }> {
  const { data } = await httpClient.get(`${orgUrl}/warehouse/product/next-sku`)
  return data
}

/**
 * An article made from a document line (`POST /warehouse/product/quick`, FR-22.30): the whole product form since the
 * New Product dialog shows it (owner, 2026-12-14). The server refuses a name the catalog already has with 409
 * `product_exists` and the article it has, and puts an article sent without a category in „Общи".
 */
export async function createProductFromLine(orgUrl: string, body: Record<string, unknown>): Promise<{ product: any }> {
  const { data } = await httpClient.post(`${orgUrl}/warehouse/product/quick`, body)
  return data
}
