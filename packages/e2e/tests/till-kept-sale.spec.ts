import { test, expect, type Page } from '@playwright/test'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * FR-20.135 (#1281, B50 step 2): a sale whose answer has not come outlives its page. The page, the server and the sale are real; the
 * lost answer is this test's. In a browser the page's storage keeps it; LGR Desktop's part is `kept_sale.rs` and `unit/kept-sales`.
 */
const API = process.env.BASE_URL || 'http://localhost:4001'
const SALE = '**/trade/pos/session/*/transaction'

let cashier: OwnCashier
let tillId = ''

async function salesOfTheSession(): Promise<number> {
  const res = await fetch(`${API}/api/org/${cashier.session.orgId}/trade/pos/session?size=10`, { headers: { Authorization: `Bearer ${cashier.session.token}` } })
  const { sessions } = await res.json()
  return sessions.find((s: any) => (s.id || s._id) === tillId).transactionCount
}
const keptIn = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('lgr_kept_sale:')).length)
/** Presses pay, and the answer is lost: the server made the sale (`made`), or never had it. Gives back the key. */
async function payUnanswered(page: Page, made: boolean): Promise<string> {
  let key = ''
  await page.route(SALE, async (route) => {
    key = route.request().headers()['idempotency-key']
    if (made) expect((await route.fetch()).status()).toBe(200)
    await route.abort()
  })
  await page.getByTestId('register-card').first().click()
  await page.getByTestId('complete-sale').click()
  await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
  await page.unroute(SALE)
  return key
}
async function openTill(page: Page) {
  await page.goto('/invoicing/cash-sales/new')
}

test.describe('A sale whose answer has not come', () => {
  test.beforeEach(async ({ page }) => {
    cashier = await ownCashier('kept')
    tillId = (await openTillSession(cashier.session)).id
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await openTill(page)
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    page.on('dialog', d => void d.accept())
  })
  test.afterEach(async () => {
    await closeTillSession(tillId, cashier.session).catch(() => {})
    await cashier.drop()
  })

  for (const made of [true, false]) {
    test(`${made ? 'which the server made' : 'which the server never had'}: the page is loaded again with its basket held, and one press ends it as one sale`, async ({ page }) => {
      const first = await payUnanswered(page, made)
      await page.reload()
      await expect(page.getByTestId('kept-here')).toBeVisible({ timeout: 15000 })
      await expect(page.getByTestId('sale-unknown')).toContainText('the sale may already be recorded')
      await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(1)
      await expect(page.getByTestId('register-card')).toHaveCount(0)

      const again = page.waitForRequest(SALE)
      await page.getByTestId('complete-sale').click()
      expect((await again).headers()['idempotency-key']).toBe(first)
      await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
      expect(await salesOfTheSession()).toBe(1)
      expect(await keptIn(page)).toBe(0)
      await page.reload()
      await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
      await expect(page.getByTestId('kept-here')).toHaveCount(0)
    })
  }

  test('a page loaded while the sale is still on its way holds it too, and a sale with its answer leaves nothing', async ({ page }) => {
    let let_go!: () => void
    const wait = new Promise<void>((r) => { let_go = r })
    await page.route(SALE, async (route) => { await wait; await route.abort().catch(() => {}) })
    await page.getByTestId('register-card').first().click()
    await page.getByTestId('complete-sale').click()
    await expect.poll(() => keptIn(page)).toBe(1)
    await page.reload()
    let_go()
    await page.unroute(SALE)
    await expect(page.getByTestId('kept-here')).toBeVisible({ timeout: 15000 })
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await expect.poll(() => keptIn(page)).toBe(0)
    expect(await salesOfTheSession()).toBe(1)
  })

  test('two windows: the one that gets the answer frees the other', async ({ page, context }) => {
    await payUnanswered(page, true)
    // The tab's session is its own: the second window opens from the first.
    const [other] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => { window.open(location.href) })])
    await expect(other.getByTestId('kept-here')).toBeVisible({ timeout: 15000 })
    await other.getByTestId('complete-sale').click()
    await expect(other.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(0)
    expect(await salesOfTheSession()).toBe(1)
  })

  test('its session closed meanwhile: it is said, and one press ends it with what the server says', async ({ page }) => {
    await payUnanswered(page, false)
    await closeTillSession(tillId, cashier.session)
    await page.reload()
    await expect(page.getByTestId('kept-mine')).toContainText('may be recorded already', { timeout: 15000 })
    await page.getByTestId('kept-finish').click()
    await expect(page.locator('.v-snackbar').filter({ hasText: 'The sale was not made' })).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('kept-mine')).toHaveCount(0)
    expect([await keptIn(page), await salesOfTheSession()]).toEqual([0, 0])
  })

  test('another cashier at the till is told of it and cannot finish it, and it stays for the first', async ({ page }) => {
    await payUnanswered(page, true)
    const second = await ownCashier('kept2')
    try {
      await page.goto('/')
      // Signed out: the browser's default session goes, and what the till kept stays.
      await page.evaluate(() => {
        sessionStorage.clear()
        for (const k of Object.keys(localStorage)) if (!k.startsWith('lgr_kept_sale:')) localStorage.removeItem(k)
      })
      await page.context().clearCookies()
      await loginForApp(page, 'acme-corp', second.username, second.password)
      await openTill(page)
      await expect(page.getByTestId('kept-others')).toContainText("Another cashier's sale", { timeout: 15000 })
      await expect(page.getByTestId('kept-finish')).toHaveCount(0)
      await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
      expect(await keptIn(page)).toBe(1)
    } finally {
      await second.drop()
    }
  })
})
