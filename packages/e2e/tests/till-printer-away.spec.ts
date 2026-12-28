import { test, expect, type Page } from '@playwright/test'
import { apiLogin } from './helpers/api'
import { closeTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * #1712: a shop that sells without its printer, and has one. acme-corp has the setting off. The warehouse, its device (which
 * nothing ever connects), the cashier and the sales are real; what the server does with such a sale once the printer is back is
 * `integration/sale-printer-away.flow.test.ts`.
 */
const API = process.env.BASE_URL || 'http://localhost:4001'
type Session = Awaited<ReturnType<typeof apiLogin>>
async function call(s: Session, method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}/api/org/${s.orgId}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => null)
  expect(res.status, `${method} ${path} → ${res.status} ${JSON.stringify(json)}`).toBeLessThan(300)
  return json
}
/** Once its dialogs and messages stand still. */
const shot = async (page: Page, name: string) => { if (process.env.E2E_SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` }) } }

test.describe('A sale made while the printer is away', () => {
  let cashier: OwnCashier
  let admin: Session
  let tillId = ''
  let deviceId = ''
  test.beforeEach(async ({ page }) => {
    admin = await apiLogin()
    const run = Date.now().toString(36)
    const { warehouse } = await call(admin, 'POST', '/warehouse/warehouse', { name: `E2E Away ${run}`, code: `AWAY-${run}`, type: 'store' })
    const warehouseId = warehouse.id || warehouse._id
    const { fiscalDevice } = await call(admin, 'POST', '/fiscal/device', {
      deviceNumber: `A${run}`.slice(-8).padStart(8, '0').toUpperCase(), name: 'E2E Away', manufacturer: 'eltrade', connectionType: 'browser', warehouseId,
    })
    deviceId = fiscalDevice._id || fiscalDevice.id
    cashier = await ownCashier('away')
    const { session } = await call(cashier.session, 'POST', '/trade/pos/session', { warehouseId, openingBalance: 0, currency: 'EUR' })
    tillId = session.id || session._id
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
  })
  test.afterEach(async () => {
    await closeTillSession(tillId, cashier.session).catch(() => {})
    await cashier.drop()
    await call(admin, 'PUT', `/fiscal/device/${deviceId}`, { isActive: false })
  })

  /** One sale: its answer, as the till got it. */
  async function sell(page: Page) {
    const answered = page.waitForResponse(r => r.url().endsWith('/transaction') && r.request().method() === 'POST')
    await page.getByTestId('register-card').first().click()
    await page.getByTestId('complete-sale').click()
    return (await answered).json()
  }

  test('the card warns, the sale is listed, and nobody prints it without saying that it has no receipt by hand', async ({ page }) => {
    const { transaction } = await sell(page)
    const card = page.getByTestId('last-sale')
    await expect(card).toContainText('няма касов бон: фискалният принтер не беше свързан')
    await expect(card).toHaveClass(/text-warning|bg-warning/)
    await expect(card).not.toContainText('fiscal printer')
    const listed = page.getByTestId('unsent-sale')
    await expect(listed).toContainText(transaction.transactionNumber)
    await shot(page, 'card-light')

    let presses = 0
    page.on('request', r => { if (r.url().endsWith('/print-receipt')) presses++ })
    await page.getByTestId('unsent-sale-print').click()
    await expect(page.getByTestId('by-hand-first')).toContainText('не печатайте втори')
    await shot(page, 'by-hand-first')
    await page.getByTestId('by-hand-first-cancel').click()
    await expect(page.getByTestId('by-hand-first')).toHaveCount(0)
    expect(presses).toBe(0)
    await page.getByTestId('unsent-sale-print').click()
    await page.getByTestId('by-hand-first-print').click()
    await expect(page.locator('.v-snackbar').filter({ hasText: 'фискалният принтер не е свързан' })).toBeVisible()
    expect(presses).toBe(1)
    await expect(listed).toBeVisible()

    // The same on the sale's page.
    await page.goto(`/invoicing/cash-sales/${transaction._id}/view`)
    await page.getByTestId('receipt-print-later').click({ timeout: 15000 })
    await page.getByTestId('by-hand-first-cancel').click()
    expect(presses).toBe(1)
  })

  test('a day of them does not push the catalogue away: the last three, and the rest by a press', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('lgr_theme', 'dark'))
    await page.reload()
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    for (let n = 1; n <= 4; n++) {
      await sell(page)
      await expect(page.getByTestId('unsent-sale')).toHaveCount(Math.min(n, 3))
      if (n === 1) await shot(page, 'card-dark')
    }
    await shot(page, 'card-dark-many')
    await page.getByTestId('unsent-sales-all').click()
    await expect(page.getByTestId('unsent-sale')).toHaveCount(4)
    await expect(page.getByTestId('unsent-sales-all')).toHaveCount(0)
  })
})

// The device and the setting are answered here: the org is every spec's, and it has devices of theirs.
for (const [first, require] of [[true, true], [true, false], [false, false]] as const) {
  test(`registering ${first ? `the first fiscal device asks whether sales without it stay allowed (${require ? 'no' : 'yes'})` : 'one more asks nothing'}`, async ({ page }) => {
    const saved: unknown[] = []
    await page.route(/\/fiscal\/device(\?.*)?$/, route => (route.request().method() === 'POST'
      ? route.fulfill({ json: { fiscalDevice: { _id: '6b2b524f49636b64939887ab', id: '6b2b524f49636b64939887ab' } } })
      : route.fulfill({ json: { fiscalDevices: [], total: first ? 1 : 2, page: 0, size: 1, totalPages: 1 } })))
    await page.route(/\/api\/org\/[0-9a-f]{24}\/?$/, (route) => {
      if (route.request().method() !== 'PUT') return route.fallback()
      saved.push(route.request().postDataJSON())
      return route.fulfill({ json: { org: {} } })
    })
    await loginForApp(page)
    await page.goto('/invoicing/configuration/devices/new')
    await page.getByTestId('device-number').locator('input').fill('ED123456')
    await page.getByLabel(/^Name/i).first().fill('Till')
    await page.getByLabel(/Warehouse/i).first().click()
    await page.locator('.v-overlay .v-list-item').first().click()
    await page.getByRole('button', { name: 'Create', exact: true }).first().click()
    const question = page.getByTestId('printer-gate-question')
    if (first) {
      await expect(question).toContainText('This is your first fiscal printer')
      await shot(page, 'gate-question')
      expect(page.url()).toContain('/devices/new')
      await question.getByTestId(require ? 'printer-gate-require' : 'printer-gate-keep').click()
    }
    await expect(page).toHaveURL(/devices\/6b2b524f49636b64939887ab/)
    await expect(question).toHaveCount(0)
    expect(saved).toEqual(require ? [{ settings: { cashRegister: { requireConnectedDevice: true } } }] : [])
  })
}
