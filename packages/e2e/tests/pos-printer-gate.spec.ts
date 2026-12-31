import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { closeTillSession, ownCashier, ringTillSale, type OwnCashier } from './helpers/cash-register'

/**
 * No sale without a connected printer (2026-10-31). Beta Inc keeps the rule on — the demo org,
 * acme-corp, turns it off — and has no fiscal device: its till takes a cart but will not complete
 * the sale, and says why. The server refuses it too (`till-printer-gate.flow.test.ts`).
 *
 * And a session's transaction count opens that session's own cash-register documents.
 *
 * Fixtures: in beta-inc a store holding one article, made per worker through the API, and a
 * session on it; in acme-corp one till sale (`ringTillSale`). Both sessions are closed at the end. Each is a cashier's of
 * its own: the tests run side by side, and one user's session was opened and closed under another test.
 */
const apiBase = process.env.BASE_URL || 'http://localhost:4001'

interface Api { token: string; orgId: string }
async function login(orgSlug: string): Promise<Api> {
  const res = await (await fetch(`${apiBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgSlug, username: 'admin', password: 'test123' }),
  })).json()
  return { token: res.token, orgId: res.org?.id || res.org?._id }
}
async function call(api: Api, method: string, path: string, body?: unknown) {
  const res = await fetch(`${apiBase}/api/org/${api.orgId}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${api.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  expect(res.ok, `${method} ${path} → ${res.status}`).toBe(true)
  return res.json()
}

let beta: Api
let cashier: OwnCashier
let betaSessionId = ''
let productName = ''

test.beforeAll(async () => {
  beta = await login('beta-inc')
  const ts = Date.now()
  const { warehouse } = await call(beta, 'POST', '/warehouse/warehouse', { name: `E2E Gate ${ts}`, code: `GATE-${ts}`, type: 'store' })
  const warehouseId = warehouse.id || warehouse._id
  productName = `E2E Gate bolt ${ts}`
  const { product } = await call(beta, 'POST', '/warehouse/product', {
    sku: `E2E-GATE-${ts}`, name: productName, category: 'Test', type: 'goods', unit: 'pcs',
    purchasePrice: 1, sellingPrice: 2, taxRate: 0,
  })
  const { stockMovement } = await call(beta, 'POST', '/warehouse/movement', {
    type: 'receipt', date: new Date().toISOString(), toWarehouseId: warehouseId,
    lines: [{ productId: product.id || product._id, quantity: 5, unitCost: 1, totalCost: 5 }], totalAmount: 5,
  })
  await call(beta, 'POST', `/warehouse/movement/${stockMovement.id || stockMovement._id}/confirm`, {})
  cashier = await ownCashier('gate', 'beta-inc')
  const { session } = await call(cashier.session, 'POST', '/trade/pos/session', { warehouseId, openingBalance: 0, currency: 'USD' })
  betaSessionId = session.id || session._id
})

test.afterAll(async () => {
  if (betaSessionId) await closeTillSession(betaSessionId, cashier.session)
  await cashier?.drop()
})

test('with no printer connected the till takes a cart but will not complete the sale, and says why', async ({ page }) => {
  await loginForApp(page, 'beta-inc', cashier.username, cashier.password)
  await page.goto('/invoicing/cash-sales/new')
  await page.getByRole('textbox', { name: /Search products/i }).fill(productName)
  const card = page.getByTestId('register-card').filter({ hasText: productName })
  await expect(card).toBeVisible({ timeout: 15000 })
  await card.click()

  await expect(page.getByTestId('printer-required')).toContainText('No fiscal printer is set up for this warehouse')
  await expect(page.getByTestId('complete-sale')).toBeDisabled()
})

// FR-20.134 (#1281): the page reads the device every 15 seconds, and every 2 for a minute once it found it away.
test('the pay button is back within seconds of a printer that went away', async ({ page }) => {
  let connected = true
  const reads: number[] = []
  // The device the page asks after, held by the till's desktop: a stand-in, since this shop has none.
  await page.route('**/fiscal/device?*', async (route) => {
    reads.push(Date.now())
    await route.fulfill({ json: { fiscalDevices: [{ _id: 'd1', id: 'd1', deviceNumber: 'DT000001', name: 'Till', isActive: true, connected }], total: 1, page: 0, size: 0, totalPages: 1 } })
  })
  await loginForApp(page, 'beta-inc', cashier.username, cashier.password)
  await page.goto('/invoicing/cash-sales/new')
  await page.getByRole('textbox', { name: /Search products/i }).fill(productName)
  await page.getByTestId('register-card').filter({ hasText: productName }).click()
  await expect(page.getByTestId('complete-sale')).toBeEnabled()

  connected = false
  await expect(page.getByTestId('printer-required')).toContainText('Connect the fiscal printer to sell', { timeout: 20_000 })
  await expect(page.getByTestId('complete-sale')).toBeDisabled()
  const away = reads.length
  await page.waitForTimeout(5000)
  expect(reads.length - away).toBeGreaterThanOrEqual(2)
  connected = true
  await expect(page.getByTestId('complete-sale')).toBeEnabled({ timeout: 3500 })
})

test('a session\'s transaction count opens its own cash-register documents', async ({ page }) => {
  const seller = await ownCashier('count')
  const sale = await ringTillSale(seller.session)
  try {
    await loginForApp(page)
    await page.goto('/invoicing/cash-register/sessions')
    const link = page.locator(`[data-testid="session-documents"][href*="session=${sale.sessionId}"]`)
    await expect(link).toBeVisible({ timeout: 15000 })
    await link.click()

    await expect(page).toHaveURL(new RegExp(`/invoicing/cash-sales\\?.*session=${sale.sessionId}`))
    await expect(page.getByTestId('journal-session-chip')).toBeVisible()
    await expect(page.locator('.v-data-table tbody tr').filter({ hasText: sale.number })).toBeVisible({ timeout: 10000 })
  } finally {
    await closeTillSession(sale.sessionId, seller.session)
    await seller.drop()
  }
})
