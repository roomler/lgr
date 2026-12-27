import { test, expect, type Page } from '@playwright/test'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * FR-20.134 (#1281): a sale pressed while a shop's server restarts for longer than its ingress holds a request. The ingress
 * answers with the code `server_updating` a request it never sent (`packages/server/src/ingress.rs`), and this test answers
 * in its place; the page, the server and the sale are real. `unit/server-updating.test.ts` holds what is sent again and what never is.
 */
const API = process.env.BASE_URL || 'http://localhost:4001'

let cashier: OwnCashier
let tillId = ''

/** Presses pay while the ingress answers `times` tries itself. Gives back the key of every try. */
async function payWhileHeld(page: Page, times: number): Promise<string[]> {
  const keys: string[] = []
  await page.route('**/trade/pos/session/*/transaction', async (route) => {
    keys.push(route.request().headers()['idempotency-key'])
    // As the ingress answers, to a client that asks for JSON (`reads_codes`).
    expect(route.request().headers().accept).toContain('application/json')
    if (keys.length > times) return route.continue()
    await route.fulfill({ status: 503, headers: { 'retry-after': '1' }, json: { code: 'server_updating', detail: 'The server is restarting. Try again in a moment.' } })
  })
  await page.getByTestId('register-card').first().click()
  await page.getByTestId('complete-sale').click()
  return keys
}
async function salesOfTheSession(): Promise<number> {
  const res = await fetch(`${API}/api/org/${cashier.session.orgId}/trade/pos/session?size=10&status=open`, { headers: { Authorization: `Bearer ${cashier.session.token}` } })
  const { sessions } = await res.json()
  return sessions.find((s: any) => (s.id || s._id) === tillId).transactionCount
}

test.describe('A sale pressed while the server restarts', () => {
  test.beforeEach(async ({ page }) => {
    cashier = await ownCashier('held')
    tillId = (await openTillSession(cashier.session)).id
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
  })
  test.afterEach(async () => {
    await closeTillSession(tillId, cashier.session)
    await cashier.drop()
  })

  test('is made once, by the one press: the page sends it again with the same key', async ({ page }) => {
    const keys = await payWhileHeld(page, 2)
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1)
    await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(0)
    expect(await salesOfTheSession()).toBe(1)
  })

  test('and still not taken after three tries: the page says so, the basket stays, and the next press sells it once', async ({ page }) => {
    const keys = await payWhileHeld(page, 3)
    await expect(page.locator('.v-snackbar').filter({ hasText: 'The server is restarting and did not take this in. Nothing was done' })).toBeVisible({ timeout: 15000 })
    expect(keys).toHaveLength(3)
    await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(1)
    // It never ran, so nothing says that it may have been made.
    await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
    expect(await salesOfTheSession()).toBe(0)

    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    expect(keys).toHaveLength(4)
    expect(await salesOfTheSession()).toBe(1)
  })

  test('a sale made whose answer was lost, pressed again into the restart: it stays "may be recorded", and the third press gets that sale', async ({ page }) => {
    const keys: string[] = []
    await page.route('**/trade/pos/session/*/transaction', async (route) => {
      keys.push(route.request().headers()['idempotency-key'])
      if (keys.length === 1) {
        // The server makes the sale and dies before it answers: the ingress says 502.
        expect((await route.fetch()).status()).toBe(200)
        return route.fulfill({ status: 502, body: 'The server is starting or restarting. Try again in a moment.' })
      }
      if (keys.length <= 4) return route.fulfill({ status: 503, headers: { 'retry-after': '1' }, json: { code: 'server_updating', detail: 'x' } })
      return route.continue()
    })
    await page.getByTestId('register-card').first().click()
    const pay = page.getByTestId('complete-sale')
    await pay.click()
    await expect(page.getByTestId('sale-unknown')).toContainText('the sale may already be recorded', { timeout: 15000 })

    await pay.click()
    await expect.poll(() => keys.length, { timeout: 15000 }).toBe(4)
    await expect(pay).toBeEnabled({ timeout: 15000 })
    await expect(page.getByTestId('sale-unknown')).toContainText('the sale may already be recorded')
    await expect(page.locator('.v-snackbar').filter({ hasText: 'Nothing was done' })).toHaveCount(0)
    // Still held as it was sent: the catalog is away, and nothing can be added to the basket.
    await expect(page.getByTestId('register-card')).toHaveCount(0)

    await pay.click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    expect(new Set(keys).size).toBe(1)
    await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
    expect(await salesOfTheSession()).toBe(1)
  })
})
