import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost } from './helpers/api'
import { okJson } from './helpers/bills'

/**
 * #1224 — the Products list's "Filter by price tags" and Update Prices (owner, 2026-12-14): the list narrowed by the
 * tags its prices carry, then every article of that result changed by the ticked price's percentage, and nothing else.
 *
 * Three articles of this spec's own (`E2E-UP-<stamp>-1..3`, found by that prefix), each sold at 10:
 *   1. its „Цена 4" slot carries the tag „Цена 4" (a sales slot carries its own name, as the seed's tiers do);
 *   2. an older tag price, tagged „loyal";
 *   3. neither: the price tags leave it out of the result, and the run leaves it as it is.
 * What it pins, as the person at the list sees it: the filter is in the address and lists the two; the dialog counts
 * them over the list's own filter (the filter travels, never ids), says what will change before it does, and the run
 * raises exactly the ticked price by exactly its percentage on those two. The arithmetic, the rounding and the margins
 * are `unit/price-update.test.ts`'s and `integration/bulk-pricing.flow.test.ts`'s.
 * #1231: a confirmed run whose answer is lost, pressed again, is the same run under the same key: applied once.
 * Serial: the cases share the articles.
 */
test.describe.configure({ mode: 'serial' })
test.use({ viewport: { width: 1600, height: 900 } })

const stamp = Date.now().toString(36)
const prefix = `E2E-UP-${stamp}`
const skuOf = (n: number) => `${prefix}-${n}`
const SELLING = 10
const TIER_4 = 8
const LOYAL = 7

let admin: Awaited<ReturnType<typeof apiLogin>>
const products: string[] = []

test.beforeAll(async () => {
  admin = await apiLogin()
  const prices = [
    { priceTiers: [{ name: 'Цена 4', finalPrice: TIER_4, percent: 0, manualOverride: true, tags: ['Цена 4'] }] },
    { tagPrices: [{ name: 'Loyal', tag: 'loyal', price: LOYAL }] },
    {},
  ]
  for (const [i, own] of prices.entries()) {
    const { product } = await okJson(await apiPost(admin, '/warehouse/product', {
      sku: skuOf(i + 1), name: `E2E update prices ${i + 1} ${stamp}`, category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 5, sellingPrice: SELLING, taxRate: 20, ...own,
    }))
    products.push(product._id || product.id)
  }
})

// The articles deactivate.
test.afterAll(async () => {
  for (const id of products) await apiDelete(admin, `/warehouse/product/${id}`).catch(() => null)
})

const rows = (page: any) => page.locator('.v-data-table').first().locator('tbody tr')

/** A tag typed into a tag filter: Enter makes it a chip, as with any tag field. */
async function addTag(page: any, testId: string, tag: string) {
  const input = page.getByTestId(testId).locator('input[type="text"]')
  await input.click()
  await input.fill(tag)
  await page.keyboard.press('Enter')
  await expect(page.getByTestId(testId).locator('.v-chip').filter({ hasText: tag })).toBeVisible()
}

/** The answer of the next Update Prices request, and the body it was sent with. */
function nextUpdate(page: any) {
  return page.waitForResponse((r: any) => r.request().method() === 'POST' && /\/warehouse\/bulk-pricing\/update$/.test(r.url()))
    .then(async (r: any) => ({ sent: r.request().postDataJSON(), status: r.status(), body: await r.json() }))
}

test('filter by price tags, then raise the selling price of every article of the result by 10 %', async ({ page }) => {
  await loginForApp(page)
  await page.goto(`/inventory/products?q=${prefix}`)
  await expect(rows(page)).toHaveCount(3, { timeout: 15000 })

  // The tags a price carries, not the article's own: the slot's „Цена 4" and the older tag price's „loyal".
  await addTag(page, 'filter-price-tags', 'Цена 4')
  await addTag(page, 'filter-price-tags', 'loyal')
  await expect.poll(() => new URL(page.url()).searchParams.get('priceTags')).toBe('Цена 4,loyal')
  await expect(rows(page)).toHaveCount(2, { timeout: 15000 })
  await expect(rows(page).filter({ hasText: skuOf(1) })).toHaveCount(1)
  await expect(rows(page).filter({ hasText: skuOf(2) })).toHaveCount(1)

  // Nothing ticked: the dialog takes the whole result, every page of it.
  await page.getByTestId('products-update-prices').click()
  const dialog = page.getByTestId('update-prices-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('update-prices-scope-result')).toContainText('(2)')
  await expect(dialog.getByTestId('update-prices-apply')).toBeDisabled()

  // The tick's row is as wide as the dialog: its box is what is pressed, not the empty middle of the row.
  await dialog.getByTestId('update-prices-tick-sellingPrice').locator('input').check()
  await dialog.getByTestId('update-prices-percent-sellingPrice').locator('input').fill('10')

  // Apply counts over the server, writing nothing: the list's filter is what travels, with the one price ticked.
  const counted = nextUpdate(page)
  await dialog.getByTestId('update-prices-apply').click()
  const dry = await counted
  expect(dry.status).toBe(200)
  expect(dry.sent).toMatchObject({ filter: { search: prefix, priceTags: 'Цена 4,loyal' }, prices: [{ key: 'sellingPrice', percent: 10 }], dryRun: true })
  expect(dry.sent.productIds).toBeUndefined()
  expect(dry.body).toMatchObject({ dryRun: true, matched: 2, productsUpdated: 2, pricesAdjusted: 2, skipped: 0 })
  await expect(dialog.getByTestId('update-prices-preview')).toHaveText('Articles that will change: 2. Prices that will change: 2.')
  await expect(dialog.getByTestId('update-prices-summary')).toContainText('+10 %')
  // Counting changed nothing yet.
  expect((await apiGet(admin, `/warehouse/product/${products[0]}`)).product.sellingPrice).toBe(SELLING)

  const ran = nextUpdate(page)
  await dialog.getByTestId('update-prices-confirm').click()
  const real = await ran
  expect(real.status).toBe(200)
  expect(real.sent.dryRun).toBeUndefined()
  expect(real.body).toMatchObject({ dryRun: false, matched: 2, productsUpdated: 2, pricesAdjusted: 2, skipped: 0 })
  await expect(dialog).toHaveCount(0)

  // The two of the result sell at 11; the third, outside the price tags, still at 10. The unticked prices stay.
  const [one, two, three] = await Promise.all(products.map(async (id) => (await apiGet(admin, `/warehouse/product/${id}`)).product))
  expect([one.sellingPrice, two.sellingPrice, three.sellingPrice]).toEqual([11, 11, SELLING])
  expect(one.priceTiers.find((t: any) => t.name === 'Цена 4')?.finalPrice).toBe(TIER_4)
  expect(two.tagPrices.find((t: any) => t.tag === 'loyal')?.price).toBe(LOYAL)
  expect([one.purchasePrice, two.purchasePrice, three.purchasePrice]).toEqual([5, 5, 5])
})

test('#1231: the answer is lost after the server changed the prices; pressing again applies the run once', async ({ page }) => {
  await loginForApp(page)
  await page.goto(`/inventory/products?q=${prefix}&priceTags=${encodeURIComponent('Цена 4,loyal')}`)
  await expect(rows(page)).toHaveCount(2, { timeout: 15000 })

  // The first confirmed run reaches the server, which changes the prices, and its answer is lost on the way back, as a
  // proxy that gave up loses it (502). Each run's key is kept.
  const keys: string[] = []
  await page.route(/\/warehouse\/bulk-pricing\/update$/, async (route: any) => {
    if (route.request().postDataJSON()?.dryRun) return route.continue()
    keys.push(route.request().headers()['idempotency-key'])
    const response = await route.fetch()
    if (keys.length === 1) return route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad Gateway</html>' })
    return route.fulfill({ response })
  })

  await page.getByTestId('products-update-prices').click()
  const dialog = page.getByTestId('update-prices-dialog')
  await dialog.getByTestId('update-prices-tick-sellingPrice').locator('input').check()
  await dialog.getByTestId('update-prices-percent-sellingPrice').locator('input').fill('10')
  const counted = nextUpdate(page)
  await dialog.getByTestId('update-prices-apply').click()
  expect((await counted).sent.dryRun).toBe(true)

  await dialog.getByTestId('update-prices-confirm').click()
  // The dialog stays, says it failed, and that pressing again finishes the run without changing a price twice.
  await expect(dialog.getByTestId('update-prices-retry-safe')).toBeVisible({ timeout: 15000 })
  // The server did change them: 11 → 12.1.
  expect((await apiGet(admin, `/warehouse/product/${products[0]}`)).product.sellingPrice).toBe(12.1)

  const again = nextUpdate(page)
  await dialog.getByTestId('update-prices-confirm').click()
  const second = await again
  expect(second.status).toBe(200)
  // The first run's outcome, under the first run's key: nothing applied a second time.
  expect(second.body).toMatchObject({ dryRun: false, matched: 2, productsUpdated: 2, pricesAdjusted: 2, skipped: 0 })
  expect(keys).toHaveLength(2)
  expect(keys[0]).toMatch(/^[0-9a-f]{32}$/)
  expect(keys[1]).toBe(keys[0])
  await expect(dialog).toHaveCount(0)

  const [one, two, three] = await Promise.all(products.map(async (id) => (await apiGet(admin, `/warehouse/product/${id}`)).product))
  expect([one.sellingPrice, two.sellingPrice, three.sellingPrice]).toEqual([12.1, 12.1, SELLING])
})
