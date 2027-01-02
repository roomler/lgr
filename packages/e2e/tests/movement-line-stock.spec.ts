import { test, expect, type Page, type Request } from '@playwright/test'
import { signInForUx, uxApi } from './helpers/ux-budget'
import { openSelect } from './helpers/vuetify'

/**
 * #1833: the movement form asks for the stock of all its lines in one request, not one for each line. A movement of a
 * hundred lines sent a hundred, and its „Наличност" was whole after 14 s. The walk counts the requests as the browser
 * sends them, and compares every figure with what the stock levels list answers for the article.
 *
 * Every test makes its own articles and its own second warehouse, and books only those. The warehouse is switched off
 * afterwards, and its name sorts last, so no other spec's picker meets it among the rows it draws.
 */

type Api = Awaited<ReturnType<typeof uxApi>>
interface World { api: Api; main: any; second: any; articles: any[]; stamp: string }

const ARTICLES = 8
const today = () => new Date().toISOString().split('T')[0]
const worlds: World[] = []

async function world(tag: string): Promise<World> {
  const api = await uxApi()
  const stamp = `${tag}-${Date.now().toString(36)}`
  const own = (await api.get('/warehouse/warehouse?size=100')).warehouses
  const main = own.find((w: any) => w.isDefault) || own[0]
  const { warehouse: second } = await api.post('/warehouse/warehouse', { code: `LS-${stamp}`, name: `я наличности ${stamp}`, type: 'warehouse' })
  const articles = await Promise.all(Array.from({ length: ARTICLES }, async (_, i) => (await api.post('/warehouse/product', {
    sku: `E2E-LS-${stamp}-${i}`, name: `E2E наличност ${stamp} ${i}`, category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 2, sellingPrice: 4, taxRate: 20,
  })).product))
  const w = { api, main, second, articles, stamp }
  worlds.push(w)
  // The last article has no level anywhere; the one before it only in our second warehouse.
  await receipt(w, main, articles.slice(0, -2).map((a, i) => ({ a, quantity: i + 1.5, cost: 2 + i })))
  await receipt(w, second, articles.slice(0, -1).map((a, i) => ({ a, quantity: 500 + i, cost: 30 + i })))
  return w
}

async function receipt(w: World, into: any, goods: { a: any; quantity: number; cost: number }[]) {
  const { stockMovement } = await w.api.post('/warehouse/movement', {
    type: 'receipt', date: today(), toWarehouseId: into._id, totalAmount: 0,
    lines: goods.map(g => ({ productId: g.a._id, quantity: g.quantity, unitCost: g.cost, totalCost: g.quantity * g.cost })),
  })
  expect((await w.api.post(`/warehouse/movement/${stockMovement._id}/confirm`)).stockMovement?.status).toBe('completed')
}

/** A draft dispatch of `lines` lines, the articles in turn. */
async function draft(w: World, lines: number): Promise<string> {
  const { stockMovement } = await w.api.post('/warehouse/movement', {
    type: 'dispatch', date: today(), fromWarehouseId: w.main._id, totalAmount: 0,
    lines: Array.from({ length: lines }, (_, i) => ({ productId: w.articles[i % ARTICLES]._id, quantity: 1, unitCost: 1, totalCost: 1 })),
  })
  return stockMovement._id
}

/** The list's own figure for each article: what a line showed when it asked for itself. */
const levelOf = async (w: World, a: any, warehouse: any) =>
  (await w.api.get(`/warehouse/stock-level?productId=${a._id}&warehouseId=${warehouse._id}&size=1`)).stockLevels[0]
const figures = (w: World, warehouse: any) => Promise.all(w.articles.map(async a => String((await levelOf(w, a, warehouse))?.availableQuantity ?? 0)))

/** The stock requests the page sends from now on. */
function stockRequests(page: Page): string[] {
  const sent: string[] = []
  page.on('request', (r: Request) => {
    const { pathname } = new URL(r.url())
    if (pathname.includes('/warehouse/stock-level')) sent.push(pathname.replace(/^.*\/warehouse\/stock-level/, '') || '/')
  })
  return sent
}

const lines = (page: Page) => page.locator('.line-table tbody tr')
const stockCells = (page: Page) => page.locator('.line-table tbody tr td[data-col="stock"]')

async function chooseFrom(page: Page, name: string) {
  await openSelect(page, /От склад/)
  const list = page.getByRole('listbox', { name: /От склад/ })
  const option = list.getByRole('option', { name, exact: true })
  await list.hover()
  await expect(async () => {
    if (await option.count()) return
    await page.mouse.wheel(0, 240)
    throw new Error(`„${name}" is not among the rendered options yet`)
  }).toPass({ timeout: 15000, intervals: [100] })
  await option.click()
}

test.afterAll(async () => {
  for (const w of worlds) await w.api.del(`/warehouse/warehouse/${w.second._id}`)
})

test('a movement of sixty lines asks for their stock once, and once more for another warehouse', async ({ page }) => {
  test.setTimeout(60_000)
  const w = await world('open')
  const id = await draft(w, 60)
  const [inMain, inSecond] = [await figures(w, w.main), await figures(w, w.second)]
  expect(inMain).toEqual(['1.5', '2.5', '3.5', '4.5', '5.5', '6.5', '0', '0'])
  const whole = (of: string[]) => Array.from({ length: 60 }, (_, i) => of[i % ARTICLES])

  await signInForUx(page)
  const sent = stockRequests(page)
  await page.goto(`/inventory/movements/${id}`, { waitUntil: 'networkidle' })
  await expect(stockCells(page)).toHaveText(whole(inMain))
  expect(sent).toEqual(['/for-lines'])

  await chooseFrom(page, w.second.name)
  await expect(stockCells(page)).toHaveText(whole(inSecond))
  expect(sent).toEqual(['/for-lines', '/for-lines'])
  // The document's own quantities stay what they were.
  await expect(lines(page).first().locator('td[data-col="qty"] input')).toHaveValue('1')
})

test('several articles from the product dialog: one request, and each line starts from its own stock and cost', async ({ page }) => {
  test.setTimeout(60_000)
  const w = await world('pick')
  await signInForUx(page)
  await page.goto('/inventory/movements/new', { waitUntil: 'networkidle' })
  await openSelect(page, /^Тип/)
  await page.getByRole('option', { name: 'Експедиция', exact: true }).click()
  await chooseFrom(page, w.main.name)
  await lines(page).first().getByPlaceholder('Търсете продукти...').fill(w.stamp)
  await page.keyboard.press('F4')
  const dialog = page.getByTestId('product-picker')
  await expect(dialog.locator('tbody tr')).toHaveCount(ARTICLES)
  await dialog.locator('thead input[type="checkbox"]').first().click()
  const sent = stockRequests(page)
  await page.getByTestId('product-picker-add').click()

  // The lines come in the order ticked, and a blank one follows them.
  await expect(lines(page)).toHaveCount(ARTICLES + 1)
  await expect(stockCells(page).nth(ARTICLES - 1)).not.toHaveText('—')
  const shown = await lines(page).evaluateAll(rows => rows.slice(0, -1).map(r => ({
    name: r.querySelector<HTMLInputElement>('input')?.value || r.querySelector('td')?.textContent?.trim() || r.textContent || '',
    stock: r.querySelector('td[data-col="stock"]')?.textContent?.trim(),
    quantity: Number(r.querySelector<HTMLInputElement>('td[data-col="qty"] input')?.value),
    cost: Number(r.querySelector<HTMLInputElement>('td[data-col="unitCost"] input')?.value),
  })))
  for (const [i, a] of w.articles.entries()) {
    const level = await levelOf(w, a, w.main)
    const line = shown.find(l => l.name.includes(a.name))
    expect(line, `the line of article ${i}`).toBeTruthy()
    // With no level nothing is filled in: no quantity, and the article's purchase price.
    expect([i, line!.stock, line!.quantity, line!.cost]).toEqual([i, String(level?.availableQuantity ?? 0), level?.availableQuantity ?? 0, level?.avgCost ?? 2])
  }
  expect(sent).toEqual(['/for-lines'])
})

test('the first warehouse\'s answer, arriving after the second\'s, changes nothing', async ({ page }) => {
  test.setTimeout(60_000)
  const w = await world('late')
  const id = await draft(w, 10)
  const inSecond = await figures(w, w.second)
  await signInForUx(page)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(`**/warehouse/stock-level/for-lines?*${w.main._id}*`, async (route) => { await held; await route.continue() })
  await page.goto(`/inventory/movements/${id}`)
  await expect(lines(page)).toHaveCount(10)
  await chooseFrom(page, w.second.name)
  const second = Array.from({ length: 10 }, (_, i) => inSecond[i % ARTICLES])
  await expect(stockCells(page)).toHaveText(second)
  const late = page.waitForResponse(r => r.url().includes('/for-lines') && r.url().includes(w.main._id))
  release()
  await (await late).finished()
  await page.waitForTimeout(300)
  await expect(stockCells(page)).toHaveText(second)
})

test('a cost typed while the stock is read stays; the quantity on hand is filled in beside it (#1892)', async ({ page }) => {
  test.setTimeout(60_000)
  const w = await world('typed')
  await signInForUx(page)
  await page.goto('/inventory/movements/new', { waitUntil: 'networkidle' })
  await openSelect(page, /^Тип/)
  await page.getByRole('option', { name: 'Експедиция', exact: true }).click()
  await chooseFrom(page, w.main.name)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/warehouse/stock-level/for-lines?*', async (route) => { await held; await route.continue() })
  const first = lines(page).first()
  await first.getByPlaceholder('Търсете продукти...').fill(w.articles[2].name)
  await page.locator('.v-overlay--active').getByText(w.articles[2].name).first().click()
  const cost = first.locator('td[data-col="unitCost"] input')
  await expect(cost).toHaveValue('2.0000')
  await page.waitForTimeout(400) // the cursor the pick moves to the quantity
  await cost.focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('7.', { delay: 40 })
  release()
  await expect(first.locator('td[data-col="stock"]')).toHaveText('3.5')
  await page.keyboard.type('25', { delay: 40 })
  await page.keyboard.press('Tab')
  await expect(cost).toHaveValue('7.2500')
  await expect(first.locator('td[data-col="qty"] input')).toHaveValue('3.5')
})

test('a movement read again after a refused confirm shows its lines\' stock, not a dash', async ({ page }) => {
  const w = await world('again')
  const { stockMovement } = await w.api.post('/warehouse/movement', {
    type: 'dispatch', date: today(), fromWarehouseId: w.main._id, totalAmount: 0, lines: [{ productId: w.articles[1]._id, quantity: 1, unitCost: 1, totalCost: 1 }],
  })
  await signInForUx(page)
  await page.goto(`/inventory/movements/${stockMovement._id}`, { waitUntil: 'networkidle' })
  await expect(stockCells(page).first()).toHaveText('2.5')
  // This org books past what is on hand, so the refusal is the test's own; the form then reads the movement again.
  let refused = false
  await page.route('**/warehouse/movement/*/confirm', (route) => { refused = true; return route.fulfill({ status: 409, json: { message: 'отказано' } }) })
  const again = page.waitForResponse(r => refused && r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith(`/warehouse/movement/${stockMovement._id}`))
  await page.getByRole('button', { name: 'Запази и потвърди' }).click()
  await again
  await expect(stockCells(page).first()).toHaveText('2.5')
})
