import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Product, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'

/**
 * #1224 — "Filter by price tags" on the Products list: `priceTags` matches an article with a PRICE carrying any of the
 * tags, a price slot's (`priceTiers.tags`: a sales slot carries its own name, „Цена 4") or an older tag price's
 * (`tagPrices.tag`). Never the article's own tags, which "Filter by product tags" reads.
 *
 * Everything that reads the list's filter honours it, through the one builder (`resolveProductListFilter`): the list, "all
 * that match" for the order dialogs (whose body schema must name it), the export, and Update Prices.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let orgId: string
let token: string
let foreignSku: string

async function call(method: string, path: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
  const bytes = new Uint8Array(await res.arrayBuffer())
  let json: any = null
  try { json = JSON.parse(new TextDecoder().decode(bytes)) } catch { /* a file */ }
  return { status: res.status, json, bytes }
}

/** The SKUs the list answers for a query, every page, in SKU order. */
async function skus(query: string): Promise<string[]> {
  const r = await call('GET', `/warehouse/product?size=0&sortBy=sku&sortOrder=asc&${query}`)
  expect(r.status).toBe(200)
  return (r.json.products as any[]).map((p) => p.sku)
}

const tier = (name: string, finalPrice: number, tags: string[] = []) => ({ name, finalPrice, percent: 0, manualOverride: true, tags })

/**
 *   PT-1  Болт М8       „Цена 4" carries the tag „Цена 4"
 *   PT-2  Гайка М8      a tag price „loyal"
 *   PT-3  Шайба М8      the PRODUCT tag „Цена 4", no price carries it
 *   PT-4  Болт М10      „Цена 4" and „Цена 5" each carry their own name; the product tag „DIN 933"
 *   PT-5  Анкер         no tag anywhere
 *   PT-6  Болт стар     „Цена 4" carries it, but the article is deactivated
 * and another organisation's article whose „Цена 4" carries the tag.
 */
beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'price-tags' } as any)
  orgId = String(org._id)
  await createTestWarehouse(org._id, { name: 'Main', code: 'M', isDefault: true } as any)
  const make = (sku: string, name: string, over: Record<string, unknown>) =>
    createTestProduct(org._id, { sku, name, tags: [], sellingPrice: 10, purchasePrice: 5, ...over } as any)
  await make('PT-1', 'Болт М8', { priceTiers: [tier('Цена 1', 9), tier('Цена 4', 8, ['Цена 4'])] })
  await make('PT-2', 'Гайка М8', { tagPrices: [{ name: 'Loyal', tag: 'loyal', price: 7 }] })
  await make('PT-3', 'Шайба М8', { tags: ['Цена 4'] })
  await make('PT-4', 'Болт М10', { tags: ['DIN 933'], priceTiers: [tier('Цена 4', 8, ['Цена 4']), tier('Цена 5', 7, ['Цена 5'])] })
  await make('PT-5', 'Анкер', {})
  await make('PT-6', 'Болт стар', { isActive: false, priceTiers: [tier('Цена 4', 8, ['Цена 4'])] })
  const other = await createTestOrg({ slug: 'price-tags-other' } as any)
  foreignSku = (await createTestProduct(other._id, { sku: 'PT-X', sellingPrice: 10, tagPrices: [{ name: 'Loyal', tag: 'loyal', price: 7 }], priceTiers: [tier('Цена 4', 8, ['Цена 4'])] } as any)).sku
  const admin = await createTestUser(org._id, { role: 'admin', username: 'price-tags', email: 'admin@price-tags.test' } as any)
  token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(admin._id).exec())!))
}, 120_000)

afterAll(async () => { await teardownTestDB() }, 60_000)

describe('GET /warehouse/product?priceTags', () => {
  it('lists the articles with a price that carries the tag: a slot\'s, never the article\'s own tag', async () => {
    expect(await skus('priceTags=Цена 4&isActive=true')).toEqual(['PT-1', 'PT-4'])
    expect(await skus('tags=Цена 4&isActive=true')).toEqual(['PT-3'])
  })

  it('an older tag price counts, and several tags are any of them (CSV)', async () => {
    expect(await skus('priceTags=loyal')).toEqual(['PT-2'])
    expect(await skus('priceTags=loyal,Цена 5')).toEqual(['PT-2', 'PT-4'])
  })

  it('follows the Status filter like every other filter, and never lists another organisation\'s article', async () => {
    expect(await skus('priceTags=Цена 4')).toEqual(['PT-1', 'PT-4', 'PT-6'])
    expect(await skus('priceTags=Цена 4&isActive=false')).toEqual(['PT-6'])
    expect(await skus('priceTags=Цена 4')).not.toContain(foreignSku)
  })

  it('ANDs with the search (one word or several, each its own `$or`) and with the product tags', async () => {
    expect(await skus('priceTags=Цена 4&isActive=true&search=болт')).toEqual(['PT-1', 'PT-4'])
    expect(await skus('priceTags=Цена 4&isActive=true&search=болт м10')).toEqual(['PT-4'])
    expect(await skus('priceTags=Цена 4&isActive=true&search=гайка')).toEqual([])
    expect(await skus('priceTags=Цена 4&tags=DIN 933')).toEqual(['PT-4'])
  })

  it('counts and pages the filtered answer', async () => {
    const r = await call('GET', '/warehouse/product?priceTags=Цена 4&page=0&size=2&sortBy=sku&sortOrder=asc')
    expect(r.json.total).toBe(3)
    expect(r.json.products.map((p: any) => p.sku)).toEqual(['PT-1', 'PT-4'])
  })

  it('a price slot sorts the filtered list by its price', async () => {
    expect(await skus('priceTags=Цена 4,loyal&isActive=true&sortBy=tier_4')).toHaveLength(3)
  })
})

describe('everything that reads the list\'s filter honours it', () => {
  it('"all that match" for an order: the preview resolves the filter with the price tags', async () => {
    const r = await call('POST', '/invoicing/orders/from-products/preview', { filter: { priceTags: 'Цена 4', isActive: 'true' } })
    expect(r.status).toBe(200)
    expect(r.json.rows.map((row: any) => row.sku).sort()).toEqual(['PT-1', 'PT-4'])
  })

  it('the export of the filter carries only its articles', async () => {
    const r = await call('POST', '/warehouse/product/export', {
      format: 'xlsx', scope: 'filter', columns: ['sku'], labels: { sku: 'SKU', yes: 'Yes', no: 'No' }, locale: 'en',
      filter: { priceTags: 'Цена 4,loyal', isActive: 'true' }, sortBy: 'sku', sortOrder: 'asc',
    })
    expect(r.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(r.bytes.buffer as ArrayBuffer)
    const cells: unknown[] = []
    wb.worksheets[0]!.eachRow((row) => { cells.push((row.values as unknown[])[1]) })
    const at = cells.indexOf('SKU')
    expect(cells.slice(at + 1)).toEqual(['PT-1', 'PT-2', 'PT-4'])
  })

  it('Update Prices on the list\'s result changes exactly the articles the price tags name', async () => {
    const r = await call('POST', '/warehouse/bulk-pricing/update', { filter: { priceTags: 'loyal', isActive: 'true' }, prices: [{ key: 'sellingPrice', percent: 10 }] })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ matched: 1, productsUpdated: 1 })
    const prices = Object.fromEntries((await Product.find({ sku: /^PT-/ }, { sku: 1, sellingPrice: 1 }).lean().exec()).map((p: any) => [p.sku, p.sellingPrice]))
    expect(prices).toEqual({ 'PT-1': 10, 'PT-2': 11, 'PT-3': 10, 'PT-4': 10, 'PT-5': 10, 'PT-6': 10, 'PT-X': 10 })
  })
})
