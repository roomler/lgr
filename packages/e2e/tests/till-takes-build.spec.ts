import { test, expect, type Page } from '@playwright/test'
import { apiLogin } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { installFakeSerial, serialStats } from './helpers/fake-serial'
import { loginForApp } from './helpers/login'

/**
 * FR-20.129 (#1293): the sale page takes the build served by itself, between two sales. The page, its bridge, the hub and the
 * hub's yes are real; the port is `helpers/fake-serial.ts`, and the build served is a header and a tag this test writes. The
 * page's clock is moved on, so its 2 minutes take seconds. `unit/take-build.test.ts` holds every rule of when.
 */
const API = process.env.BASE_URL || 'http://localhost:4001'
const NEXT = 'the-next-build'
const MINUTES = 60_000

/** From here on every answer names another build, and so does the page that a load would bring. The one that then comes is
 *  this server's own all the same, as from a cache that still holds the old one. */
async function deployed(page: Page) {
  await page.route('**/api/**', async (route) => {
    const response = await route.fetch().catch(() => null)
    if (!response) return route.abort().catch(() => undefined)
    await route.fulfill({ response, headers: { ...response.headers(), 'x-lgr-build': NEXT } }).catch(() => undefined)
  })
  await page.route('**/invoicing/cash-sales/new', async (route) => {
    if (route.request().isNavigationRequest()) return route.continue()
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replace(/(<meta name="lgr-build" content=")[^"]+/, `$1${NEXT}`) })
  })
}

const mark = (page: Page) => page.evaluate(() => { (window as any).__walk = 'one document' })
const document = (page: Page) => page.evaluate(() => (window as any).__walk ?? 'replaced')
const cartLine = (page: Page) => page.locator('[data-testid^="cart-line-"]')

let cashier: OwnCashier
let tillId = ''

async function terminal(page: Page) {
  await page.clock.install()
  await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
  await page.goto('/invoicing/cash-sales/new')
  await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
}

test.describe('The sale page and the build served', () => {
  test.beforeEach(async () => {
    cashier = await ownCashier('build')
    tillId = (await openTillSession(cashier.session)).id
  })
  test.afterEach(async () => {
    await closeTillSession(tillId, cashier.session)
    await cashier.drop()
  })

  test('a cart stays however long; the sale done, the page is loaded, the sale still on screen, and once only', async ({ page }) => {
    test.setTimeout(90_000)
    await terminal(page)
    await deployed(page)
    await page.getByTestId('register-card').first().click()
    await expect(cartLine(page).first()).toBeVisible()
    await mark(page)
    // A load tried over the cart meets the browser's own question, which Playwright else answers "stay" unseen.
    const tried: string[] = []
    page.on('dialog', async (d) => { tried.push(d.type()); await d.dismiss() })

    // The page asks which build is served, and says so; it is there for minutes, and the cart is not touched.
    await page.clock.fastForward(1 * MINUTES)
    await expect(page.getByTestId('new-build')).toContainText('A new version of LGR is available.')
    await page.clock.fastForward(3 * MINUTES)
    await page.clock.fastForward(3 * MINUTES)
    await page.waitForTimeout(3_000)
    expect({ tried, page: await document(page), taken: await page.evaluate(() => sessionStorage.getItem('lgr_builds_taken')) }).toEqual({ tried: [], page: 'one document', taken: null })
    await expect(cartLine(page).first()).toBeVisible()

    await page.getByTestId('complete-sale').click()
    await expect.poll(() => document(page).catch(() => 'on its way'), { timeout: 20_000 }).toBe('replaced')
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await expect(cartLine(page)).toHaveCount(0)

    // The page that came is the old one, and the server still names the other build: no loop.
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await mark(page)
    for (let i = 0; i < 3; i++) await page.clock.fastForward(3 * MINUTES)
    await page.waitForTimeout(3_000)
    expect(await document(page)).toBe('one document')
  })
})

test.describe('The sale page that holds the printer', () => {
  let run = ''
  let deviceNumber = ''
  type Session = Awaited<ReturnType<typeof apiLogin>>
  let admin: Session
  let warehouseId = ''
  let deviceId = ''
  const call = async (s: Session, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}/api/org/${s.orgId}${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  }

  test.beforeEach(async () => {
    admin = await apiLogin()
    // A deleted device keeps its number, so each test has its own.
    run = Date.now().toString(36)
    deviceNumber = `R${run}`.slice(-8).padStart(8, 'R').toUpperCase()
    const wh = (await call(admin, 'POST', '/warehouse/warehouse', { name: `Build ${run}`, code: `BD-${run}`, type: 'store' })).json.warehouse
    warehouseId = wh.id || wh._id
    const device = (await call(admin, 'POST', '/fiscal/device', { name: `Build ${run}`, deviceNumber, manufacturer: 'datecs', connectionType: 'browser', warehouseId })).json.fiscalDevice
    deviceId = device.id || device._id
    cashier = await ownCashier('build')
    const { session } = (await call(cashier.session as Session, 'POST', '/trade/pos/session', { warehouseId, openingBalance: 0, currency: 'EUR' })).json
    tillId = session.id || session._id
  })
  test.afterEach(async () => {
    // The device first: with none no Z-report is owed.
    await call(admin, 'DELETE', `/fiscal/device/${deviceId}`)
    await call(cashier.session as Session, 'POST', `/trade/pos/session/${tillId}/close`, { closingBalance: 0 })
    await call(admin, 'DELETE', `/warehouse/warehouse/${warehouseId}`)
    await cashier.drop()
  })

  test('asks the hub, is loaded on its yes, and the printer comes back by itself', async ({ page }) => {
    test.setTimeout(90_000)
    await page.clock.install()
    await installFakeSerial(page)
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await page.getByRole('button', { name: /Connect Printer/i }).click()
    await expect(page.getByTestId('shell-bridge-chip')).toContainText(deviceNumber, { timeout: 15000 })
    await deployed(page)
    await mark(page)
    const answers: string[] = []
    page.on('response', (r) => { if (/\/page-reload(-back)?$/.test(r.url())) answers.push(`${r.url().split('/').at(-1)} ${r.status()}`) })

    await page.clock.fastForward(1 * MINUTES)
    await expect(page.getByTestId('new-build')).toBeVisible()
    await page.clock.fastForward(3 * MINUTES)
    await expect.poll(() => document(page).catch(() => 'on its way'), { timeout: 20_000 }).toBe('replaced')

    // Asked once and not given back; the port is open again with no picker, and the hub prints through it.
    await page.clock.fastForward(2_000)
    await expect(page.getByTestId('shell-bridge-chip')).toContainText(deviceNumber, { timeout: 15000 })
    expect(answers).toEqual(['page-reload 200'])
    expect(await serialStats(page)).toMatchObject({ requested: 0, opened: 1, closed: 0 })
    const before = (await serialStats(page)).written
    await call(admin, 'GET', `/fiscal/device/${deviceId}/status`)
    expect((await serialStats(page)).written).toBeGreaterThan(before)
  })

  test('an API that does not know the question: it keeps its printer; one whose answer is lost: the yes is given back', async ({ page }) => {
    test.setTimeout(90_000)
    await page.clock.install()
    await installFakeSerial(page)
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await page.getByRole('button', { name: /Connect Printer/i }).click()
    await expect(page.getByTestId('shell-bridge-chip')).toContainText(deviceNumber, { timeout: 15000 })
    await deployed(page)
    await mark(page)
    let asked = 0
    const backs: any[] = []
    let unknownRoute = true
    await page.route('**/page-reload', async (route) => {
      asked++
      if (unknownRoute) return route.fulfill({ status: 404, headers: { 'x-lgr-build': NEXT }, json: { message: 'NOT_FOUND' } })
      await route.fetch() // the hub says yes, and the page never hears it
      await route.abort('connectionreset')
    })
    page.on('response', async (r) => { if (r.url().endsWith('/page-reload-back')) backs.push(await r.json().catch(() => null)) })

    await page.clock.fastForward(1 * MINUTES)
    await expect(page.getByTestId('new-build')).toBeVisible()
    await page.clock.fastForward(3 * MINUTES)
    await expect.poll(() => asked, { timeout: 20_000 }).toBe(1)
    await page.waitForTimeout(1_000)
    expect(backs).toEqual([])

    unknownRoute = false
    await page.clock.fastForward(3 * MINUTES)
    await expect.poll(() => backs, { timeout: 20_000 }).toEqual([{ ack: true, acted: true }])
    expect({ asked, page: await document(page) }).toEqual({ asked: 2, page: 'one document' })
    await expect(page.getByTestId('shell-bridge-chip')).toContainText(deviceNumber)
    expect(await serialStats(page)).toMatchObject({ opened: 1, closed: 0 })
  })
})
