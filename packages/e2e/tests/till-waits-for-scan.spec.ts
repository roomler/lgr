import { test, expect, type Page } from '@playwright/test'
import { apiLogin, apiPost } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * #1897. "Complete sale" waits for a code still looked up and for a price that was asked for: the sale went without the article,
 * or at its ordinary price. What is scanned while a sale is recorded is named, in no cart and in no sale.
 *
 * The server's answers are held until the test lets them go. A cashier of its own per test: the session is what the till shows.
 */
let cashier: OwnCashier
let tillId = ''
/** A at 10, B at 11 (E2E Bulk 7.7), C at 12 (E2E Bulk 6). */
let articles: { sku: string; name: string }[]

const line = (page: Page, i: number) => page.getByTestId(`cart-line-${i}`)
const lines = (page: Page) => page.locator('[data-testid^="cart-line-"]')
const pay = (page: Page) => page.getByTestId('complete-sale')
const search = (page: Page) => page.locator('.register-catalog input').first()
const missed = (page: Page) => page.getByTestId('articles-missed')
const said = (page: Page, text: string) => page.locator('.v-snackbar').filter({ hasText: text })
const NO_ARTICLE = 'a code gave no article'
const NO_PRICE = 'the server gave no price for a line'
const SERVER_ERROR = 'the server failed'

type Sent = { key: string; lines: [name: string, quantity: number, unitPrice: number][] }
/** The till's questions and its sales. A held one waits for `letGo`; a sale goes on to the server unless `lose` says otherwise. */
async function wire(page: Page) {
  const held = { lookup: false, options: false, sale: false }
  /** What the server answers with an error. */
  const fails = { lookup: false, options: false, words: SERVER_ERROR }
  const failed = () => ({ status: 500, json: fails.words ? { message: fails.words } : {} })
  const waiting: { what: string; go: () => void }[] = []
  const sent: Sent[] = []
  let lose = 0
  let refuse: object | null = null
  const hold = async (what: keyof typeof held) => { if (held[what]) await new Promise<void>((go) => waiting.push({ what, go })) }
  await page.route(/\/catalog\/lookup\?/, async (route) => { await hold('lookup'); if (fails.lookup) return route.fulfill(failed()); await route.continue().catch(() => {}) })
  await page.route(/\/pricing\/options\?/, async (route) => { await hold('options'); if (fails.options) return route.fulfill(failed()); await route.continue().catch(() => {}) })
  await page.route(/\/session\/[^/]+\/transaction$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const body = route.request().postDataJSON()
    sent.push({ key: route.request().headers()['idempotency-key'], lines: body.lines.map((l: any) => [l.name.slice(-1), l.quantity, l.unitPrice]) })
    await hold('sale')
    if (refuse) { const json = refuse; refuse = null; return route.fulfill({ status: 409, json }) }
    if (lose-- > 0) { await route.fetch(); return route.abort('connectionreset') }
    await route.continue().catch(() => {})
  })
  return {
    sent,
    fails,
    waits: (what: keyof typeof held) => waiting.filter((w) => w.what === what).length,
    hold: (...what: (keyof typeof held)[]) => { for (const w of what) held[w] = true },
    letGo: (what: keyof typeof held) => { held[what] = false; for (const w of waiting.filter((x) => x.what === what)) { waiting.splice(waiting.indexOf(w), 1); w.go() } },
    loseTheNextAnswer: () => { lose = 1 },
    refuseTheNext: (json: object) => { refuse = json },
  }
}
async function scan(page: Page, code: string) {
  await search(page).focus()
  await page.keyboard.type(code)
  await page.keyboard.press('Enter')
}
async function choosePriceForAll(page: Page) {
  await page.getByTestId('doc-price').click()
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'E2E Bulk' }).first().click()
}
async function leaveByTheMenu(page: Page) {
  await page.locator('.top-menu-inline').getByRole('button', { name: /Outgoing/ }).click()
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'Sales Documents' }).first().click()
}
/** Nothing is sent, and the button turns. */
async function waits(page: Page, net: Awaited<ReturnType<typeof wire>>) {
  await expect(pay(page)).toHaveClass(/v-btn--loading/)
  await page.waitForTimeout(500)
  expect(net.sent).toEqual([])
}
const sold = (page: Page) => expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })

test.beforeEach(async ({ page }) => {
  const admin = await apiLogin()
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase()
  articles = []
  for (const [n, sellingPrice, bulk] of [['A', 10, 0], ['B', 11, 7.7], ['C', 12, 6]] as const) {
    const [sku, name] = [`E2E-TW-${stamp}-${n}`, `Till waits ${stamp} ${n}`]
    const res = await apiPost(admin, '/warehouse/product', {
      sku, name, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice, purchasePrice: 5, taxRate: 20,
      ...(bulk ? { priceTiers: [{ name: 'E2E Bulk', percent: 0, finalPrice: bulk, manualOverride: true, minQuantity: 10 }] } : {}),
    })
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    articles.push({ sku, name })
  }
  cashier = await ownCashier('waits')
  tillId = (await openTillSession(cashier.session)).id
  await page.clock.install()
  await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
  await page.goto('/invoicing/cash-sales/new')
  await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
})
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await closeTillSession(tillId, cashier.session)
  await cashier.drop()
})

test('a code still looked up is waited for, and however often it is pressed there is one sale', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('lookup', 'sale')
  await scan(page, articles[1].sku)
  await pay(page).click()
  await waits(page, net)
  await pay(page).focus()
  await page.keyboard.press('Enter')
  net.letGo('lookup')
  await expect.poll(() => net.sent.map((s) => s.lines)).toEqual([[['A', 1, 10], ['B', 1, 11]]])
  // Enter on the button while the sale is recorded, as a scanner sends it.
  await pay(page).focus()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  net.letGo('sale')
  await sold(page)
  expect(net.sent).toHaveLength(1)
  await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
  // Nothing asked: it goes at once.
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  await pay(page).click()
  await expect.poll(() => net.sent.length, { timeout: 1000 }).toBe(2)
  await sold(page)
})

test('a code that gives no article, or no answer in ten seconds: said, nothing recorded, and the next press goes on', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('lookup')
  await scan(page, 'no such article')
  await pay(page).click()
  await waits(page, net)
  net.letGo('lookup')
  await expect(said(page, NO_ARTICLE)).toBeVisible()
  expect(net.sent).toEqual([])
  await pay(page).click()
  await sold(page)
  expect(net.sent.map((s) => s.lines)).toEqual([[['A', 1, 10]]])

  // Three codes at a server that is silent: ten seconds for them all, once.
  net.sent.length = 0
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  await expect(said(page, NO_ARTICLE)).toBeHidden({ timeout: 12000 })
  net.hold('lookup')
  for (const i of [1, 2, 1]) await scan(page, articles[i].sku)
  await pay(page).click()
  await page.clock.fastForward(9000)
  await waits(page, net)
  await page.clock.fastForward(1200)
  await expect(said(page, NO_ARTICLE)).toBeVisible()
  expect(net.sent).toEqual([])
  await pay(page).click()
  await expect.poll(() => net.sent.map((s) => s.lines), { timeout: 2000 }).toEqual([[['A', 1, 10]]])
  await sold(page)
})

test('a price that "price for all" asked for is waited for, on a new line and on the whole cart; another choice is not', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.hold('options')
  await scan(page, articles[2].sku)
  await expect(line(page, 1)).toBeVisible()
  await pay(page).click()
  await waits(page, net)
  net.letGo('options')
  await sold(page)
  expect(net.sent.map((s) => s.lines)).toEqual([[['B', 1, 7.7], ['C', 1, 6]]])

  // No answer: said once, then on with what the page shows.
  net.sent.length = 0
  await page.reload()
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.hold('options')
  await scan(page, articles[2].sku)
  await expect(line(page, 1)).toBeVisible()
  await pay(page).click()
  await waits(page, net)
  await page.clock.fastForward(10_500)
  await expect(said(page, NO_PRICE)).toBeVisible()
  expect(net.sent).toEqual([])
  await pay(page).click()
  await expect.poll(() => net.sent.map((s) => s.lines), { timeout: 2000 }).toEqual([[['B', 1, 7.7], ['C', 1, 12]]])
  await sold(page)
})

test('a code read while the press waits for a price is in the sale too', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.hold('options', 'lookup')
  await scan(page, articles[2].sku)
  await pay(page).click()
  net.letGo('lookup')
  await expect(line(page, 1)).toBeVisible()
  // The press left the cursor in the search, so the scanner needs no click.
  net.hold('lookup')
  await page.keyboard.type(articles[0].sku)
  await page.keyboard.press('Enter')
  await expect.poll(() => net.waits('lookup')).toBe(1)
  net.letGo('options')
  await expect(line(page, 1)).toContainText('E2E Bulk')
  await waits(page, net)
  net.letGo('lookup')
  await sold(page)
  // A has no such price and keeps its own.
  expect(net.sent.map((s) => s.lines)).toEqual([[['B', 1, 7.7], ['C', 1, 6], ['A', 1, 10]]])
})

test('the whole cart: every line has its price in the sale, and a line taken off is not waited for', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[1].sku)
  await expect(line(page, 0)).toBeVisible()
  await page.getByTestId('doc-price').click()
  await expect(page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'E2E Bulk' }).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await scan(page, articles[2].sku)
  await expect(line(page, 1)).toBeVisible()
  // The menu still offers what the first line has; the second line's prices are asked for only now.
  net.hold('options')
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  await pay(page).click()
  await waits(page, net)
  net.letGo('options')
  await sold(page)
  expect(net.sent.map((s) => s.lines)).toEqual([[['B', 1, 7.7], ['C', 1, 6]]])

  net.sent.length = 0
  await page.reload()
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.hold('options')
  await scan(page, articles[2].sku)
  await line(page, 1).locator('.mdi-close').click()
  await expect(lines(page)).toHaveCount(1)
  await pay(page).click()
  await expect.poll(() => net.sent.map((s) => s.lines), { timeout: 2000 }).toEqual([[['B', 1, 7.7]]])
  await sold(page)
})

test('an article scanned while a sale is recorded is named, once, in no sale and no cart; one scanned after is the next customer\'s', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('sale')
  await pay(page).click()
  await expect.poll(() => net.waits('sale')).toBe(1)
  // Straight from the press: nobody clicks into the search between two customers.
  await page.keyboard.type(articles[1].sku)
  await page.keyboard.press('Enter')
  await expect(missed(page)).toContainText(articles[1].name)
  await scan(page, articles[1].sku)
  await scan(page, 'no such article')
  await expect(missed(page)).toContainText('no such article')
  net.letGo('sale')
  await sold(page)
  await expect(missed(page)).toBeVisible()
  expect((await missed(page).innerText()).split(articles[1].name)).toHaveLength(2)
  await expect(lines(page)).toHaveCount(0)
  expect(net.sent.map((s) => s.lines)).toEqual([[['A', 1, 10]]])

  await scan(page, articles[2].sku)
  await expect(line(page, 0)).toContainText(articles[2].name)
  await expect(missed(page)).toBeVisible()
  await pay(page).click()
  await expect.poll(() => net.sent.length).toBe(2)
  expect(net.sent[1].lines).toEqual([['C', 1, 12]])
  // The next sale is done: the word about the one before goes.
  await expect(missed(page)).toHaveCount(0)
})

test('two codes read as a sale ends, still looked up when its result comes, are both the next customer\'s', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('sale')
  await pay(page).click()
  await expect.poll(() => net.waits('sale')).toBe(1)
  net.hold('lookup')
  await scan(page, articles[1].sku)
  await scan(page, articles[2].sku)
  net.letGo('sale')
  await sold(page)
  net.letGo('lookup')
  await expect(lines(page)).toHaveCount(2)
  await expect(line(page, 0)).toContainText(articles[1].name)
  await expect(line(page, 1)).toContainText(articles[2].name)
  await expect(missed(page)).toHaveCount(0)
})

test('the retry of a sale whose answer was lost waits for no code and no price, and is the sale that was sent', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('lookup')
  await scan(page, articles[1].sku)
  await pay(page).click()
  await page.clock.fastForward(10_500)
  await expect(said(page, NO_ARTICLE)).toBeVisible()
  net.loseTheNextAnswer()
  await pay(page).click()
  await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
  expect(net.waits('lookup')).toBe(1)
  await pay(page).click()
  await expect.poll(() => net.sent.length, { timeout: 2000 }).toBe(2)
  expect(net.sent[1]).toEqual(net.sent[0])
  expect(net.sent[0].lines).toEqual([['A', 1, 10]])
  await sold(page)
})

test('a sale that waits is not made once the page was left, nor while the question about leaving stands', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('lookup')
  await scan(page, articles[1].sku)
  await pay(page).click()
  await waits(page, net)
  await leaveByTheMenu(page)
  await expect(page.getByTestId('leave-cart-dialog')).toBeVisible()
  net.letGo('lookup')
  await expect(line(page, 1)).toBeVisible()
  await page.waitForTimeout(400)
  expect(net.sent).toEqual([])
  await page.getByTestId('leave-cart-stay').click()
  net.hold('lookup')
  await scan(page, articles[2].sku)
  await pay(page).click()
  await waits(page, net)
  await leaveByTheMenu(page)
  await page.getByTestId('leave-cart-go').click()
  await expect(pay(page)).toHaveCount(0)
  net.letGo('lookup')
  await page.waitForTimeout(700)
  expect(net.sent).toEqual([])
})

test('what was said of a sale that did not go is gone once it is sent again: recorded, or its answer lost', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('lookup')
  net.fails.lookup = true
  await scan(page, articles[1].sku)
  await pay(page).click()
  await waits(page, net)
  net.letGo('lookup')
  await expect(said(page, NO_ARTICLE)).toBeVisible()
  net.fails.lookup = false
  await pay(page).click()
  await sold(page)
  // The server's own error waited behind the message, and stands until it is closed.
  await expect(said(page, NO_ARTICLE)).toBeHidden({ timeout: 1000 })
  await expect(said(page, SERVER_ERROR)).toBeVisible()
  await page.locator('.v-snackbar').filter({ hasText: SERVER_ERROR }).getByRole('button').click()
  await expect(said(page, 'Sale completed')).toBeVisible()

  // A price, and the answer lost: "nothing was done" would be no more true.
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.fails.options = true
  await scan(page, articles[2].sku)
  await expect(line(page, 1)).toBeVisible()
  await pay(page).click()
  await expect(said(page, NO_PRICE)).toBeVisible()
  net.loseTheNextAnswer()
  await pay(page).click()
  await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
  await expect(said(page, NO_PRICE)).toBeHidden({ timeout: 1000 })
  await pay(page).click()
  await sold(page)
  await page.reload()

  // The server refused it: an error stays until it is closed, and the sale is made at the next press.
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.refuseTheNext({ code: 'fiscal_device_not_connected', deviceConfigured: true, message: 'x' })
  await pay(page).click()
  await expect(said(page, 'Connect the fiscal printer to sell')).toBeVisible()
  await pay(page).click()
  await sold(page)
  await expect(said(page, 'Connect the fiscal printer to sell')).toBeHidden({ timeout: 1000 })

  // A code's request that got no answer says "Try again": not beside a recorded sale.
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  Object.assign(net.fails, { lookup: true, words: '' })
  await scan(page, articles[1].sku)
  await expect(said(page, 'Something went wrong')).toBeVisible()
  await pay(page).click()
  await expect.poll(() => net.sent.at(-1)!.lines).toEqual([['A', 1, 10]])
  await sold(page)
  await expect(said(page, 'Sale completed')).toBeVisible()
  await expect(said(page, 'Something went wrong')).toHaveCount(0)
})

test('a figure that was none is not said any more once it was read, though an error stood before it', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.fails.lookup = true
  await scan(page, articles[1].sku)
  await expect(said(page, SERVER_ERROR)).toBeVisible()
  net.fails.lookup = false
  const quantity = line(page, 0).getByTestId('cart-qty').locator('input')
  await quantity.focus()
  await page.keyboard.type('2,,5', { delay: 90 })
  await pay(page).click()
  expect(net.sent).toEqual([])
  await quantity.fill('2')
  await pay(page).click()
  await sold(page)
  await page.locator('.v-snackbar').filter({ hasText: SERVER_ERROR }).getByRole('button').click()
  await expect(said(page, 'Sale completed')).toBeVisible()
  await expect(said(page, 'is not a number')).toHaveCount(0)
})

test('"scan them again" goes with each article that is in the cart again, also one named by its code', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  net.hold('sale')
  await pay(page).click()
  await expect.poll(() => net.waits('sale')).toBe(1)
  await scan(page, articles[1].sku)
  await expect(missed(page)).toContainText(articles[1].name)
  // No answer for the third: named by what was read.
  net.fails.lookup = true
  await scan(page, articles[2].sku)
  await expect(missed(page)).toContainText(articles[2].sku)
  net.fails.lookup = false
  net.letGo('sale')
  await sold(page)
  await scan(page, articles[1].sku)
  await expect(line(page, 0)).toContainText(articles[1].name)
  await expect(missed(page)).not.toContainText(articles[1].name)
  await expect(missed(page)).toContainText(articles[2].sku)
  await scan(page, articles[2].sku)
  await expect(line(page, 1)).toContainText(articles[2].name)
  await expect(missed(page)).toHaveCount(0)
})

test('eight lines on a laptop: the turning button stays in sight, and so does the notice of a lost answer', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const net = await wire(page)
  for (let i = 0; i < 8; i++) await page.getByTestId('register-card').nth(i).click()
  await expect(lines(page)).toHaveCount(8)
  net.hold('sale')
  net.loseTheNextAnswer()
  await pay(page).click()
  await expect.poll(() => net.waits('sale')).toBe(1)
  await expect(pay(page)).toBeInViewport({ ratio: 1 })
  await expect(search(page)).toBeFocused()
  // The next scan takes the page up to the search.
  await page.keyboard.type(articles[0].sku)
  await page.keyboard.press('Enter')
  await expect(missed(page)).toBeInViewport()
  net.letGo('sale')
  await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
  await expect(page.getByTestId('sale-unknown')).toBeInViewport({ ratio: 1 })
  await expect(pay(page)).toBeInViewport({ ratio: 1 })
  await pay(page).click()
  await sold(page)
})

test('the shift is not closed under a sale that waits', async ({ page }) => {
  const net = await wire(page)
  const close = page.getByRole('button', { name: 'Close Session' })
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  await expect(close).toBeEnabled()
  net.hold('lookup')
  await scan(page, articles[1].sku)
  await pay(page).click()
  await waits(page, net)
  await expect(close).toBeDisabled()
  net.letGo('lookup')
  await sold(page)
  expect(net.sent.map((s) => s.lines)).toEqual([[['A', 1, 10], ['B', 1, 11]]])
  await expect(close).toBeEnabled()
})

test('a code that gives no article, read while the press waits for a price, stops the sale and is said', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.hold('options')
  await scan(page, articles[2].sku)
  await expect(line(page, 1)).toBeVisible()
  await pay(page).click()
  await waits(page, net)
  const read = page.waitForResponse(/\/catalog\/lookup\?.*no/)
  await page.keyboard.type('no such article')
  await page.keyboard.press('Enter')
  await read
  await page.waitForTimeout(300)
  net.letGo('options')
  await expect(said(page, NO_ARTICLE)).toBeVisible()
  await expect(search(page)).toHaveValue('no such article')
  await page.waitForTimeout(300)
  expect(net.sent).toEqual([])
  await pay(page).click()
  await sold(page)
  expect(net.sent.map((s) => s.lines)).toEqual([[['B', 1, 7.7], ['C', 1, 6]]])
})

test('Enter in an empty search is no code: the sale goes at the press', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[0].sku)
  await expect(line(page, 0)).toBeVisible()
  await search(page).focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await pay(page).click()
  await expect.poll(() => net.sent.map((s) => s.lines), { timeout: 1000 }).toEqual([[['A', 1, 10]]])
  await sold(page)
})

test('a price that failed at the till does not refuse the first Save of the next page', async ({ page }) => {
  const net = await wire(page)
  await scan(page, articles[1].sku)
  await choosePriceForAll(page)
  await expect(line(page, 0)).toContainText('7.7')
  net.fails.options = true
  await scan(page, articles[2].sku)
  await expect(said(page, SERVER_ERROR)).toBeVisible()
  await page.evaluate(() => { (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$router.push('/invoicing/contacts/new') })
  await page.getByTestId('leave-cart-go').click()
  await expect(page.getByRole('heading', { name: /new contact/i })).toBeVisible({ timeout: 10000 })
  await page.getByLabel(/company name/i).first().fill(`Till waits ${articles[0].sku}`)
  const stored = page.waitForRequest((r) => r.method() === 'POST' && /\/contact$/.test(r.url()), { timeout: 5000 })
  await page.getByRole('button', { name: /^save$/i }).first().click()
  await stored
})
