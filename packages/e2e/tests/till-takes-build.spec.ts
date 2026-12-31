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

/** From here on every answer names `served.build`, and the page that a load brings is of it. */
async function serving(page: Page, served: { build: string }) {
  await page.route('**/api/**', async (route) => {
    const response = await route.fetch().catch(() => null)
    if (!response) return route.abort().catch(() => undefined)
    await route.fulfill({ response, headers: { ...response.headers(), 'x-lgr-build': served.build } }).catch(() => undefined)
  })
  await page.route('**/invoicing/cash-sales/new', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replace(/(<meta name="lgr-build" content=")[^"]+/, `$1${served.build}`) })
  })
}
const pageBuild = (page: Page) => page.evaluate(() => document.querySelector('meta[name="lgr-build"]')!.getAttribute('content')).catch(() => 'on its way')

/** ⚠ The chip shows the device's number while the page still connects, and a clock moved on then ends the registration. */
const connected = (page: Page, deviceNumber: string, timeout = 15_000) =>
  expect(page.locator('[data-testid="shell-bridge-chip"][title="connected"]')).toContainText(deviceNumber, { timeout })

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
    await expect(page.getByTestId('scans-missed')).toHaveCount(0) // nothing was scanned meanwhile

    // The page that came is the old one, and the server still names the other build: no loop.
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await mark(page)
    for (let i = 0; i < 3; i++) await page.clock.fastForward(3 * MINUTES)
    await page.waitForTimeout(3_000)
    expect(await document(page)).toBe('one document')
  })

  // The page that goes takes nothing more, and the page that comes has no till yet: each notices for itself.
  for (const when of ['before the new page has come', 'before the new page shows its till']) test(`what is scanned ${when} is in no cart, and the cashier is told until the next sale is done`, async ({ page }) => {
    test.setTimeout(90_000)
    await terminal(page)
    await deployed(page)
    // An article's own code, and the server takes its time: over the document that comes, or over what its till asks first.
    const { products } = await (await fetch(`${API}/api/org/${cashier.session.orgId}/trade/pos/catalog?size=1`, { headers: { Authorization: `Bearer ${cashier.session.token}` } })).json()
    const code = products[0].barcode || products[0].sku
    let letGo = () => {}
    const held = new Promise<void>((resolve) => { letGo = resolve })
    let coming = false
    const early = when === 'before the new page has come'
    await page.route('**/invoicing/cash-sales/new', async (route) => {
      if (!route.request().isNavigationRequest()) return route.fallback()
      coming = true
      if (early) await held
      await route.fallback()
    })
    await page.route('**/trade/pos/session?*', async (route) => {
      if (coming) await held
      await route.fallback()
    })
    const scan = async () => { await page.keyboard.type(code); await page.keyboard.press('Enter') }
    await page.getByRole('textbox', { name: /Search Products/i }).click()
    await mark(page)
    await page.clock.fastForward(1 * MINUTES)
    await expect(page.getByTestId('new-build')).toBeVisible()
    await page.clock.fastForward(3 * MINUTES)
    await expect.poll(() => coming, { timeout: 20_000 }).toBe(true)
    if (!early) await expect.poll(() => document(page).catch(() => 'on its way'), { timeout: 20_000 }).toBe('replaced')
    await scan()
    letGo()

    // Told on the page that came, with an empty cart and the cursor in the search: the next scan counts, and the word stays.
    await expect.poll(() => document(page).catch(() => 'on its way'), { timeout: 20_000 }).toBe('replaced')
    await expect(page.getByTestId('scans-missed')).toContainText('Scan them again', { timeout: 15_000 })
    await expect(cartLine(page)).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: /Search Products/i })).toBeFocused()
    await scan()
    await expect(cartLine(page)).toHaveCount(1)
    await expect(page.getByTestId('scans-missed')).toBeVisible()
    if (!early) {
      // Closed by its X, the cursor is back in the search: a scan after it is not lost once more.
      await page.getByTestId('scans-missed').getByRole('button').click()
      await expect(page.getByTestId('scans-missed')).toHaveCount(0)
      await expect(page.getByRole('textbox', { name: /Search Products/i })).toBeFocused()
    }
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('scans-missed')).toHaveCount(0)
  })

  test('an article missed while a sale was recorded holds the new version back for ten minutes, and is still named on the page that comes', async ({ page }) => {
    test.setTimeout(90_000)
    await terminal(page)
    await deployed(page)
    let letGo = () => {}
    const held = new Promise<void>((resolve) => { letGo = resolve })
    await page.route(/\/session\/[^/]+\/transaction$/, async (route) => { await held; await route.fallback() })
    const article = page.getByTestId('register-card').nth(1)
    const name = (await page.getByTestId('register-card-name').nth(1).innerText()).trim()
    await page.getByTestId('register-card').first().click()
    await page.getByTestId('complete-sale').click()
    await article.click()
    await expect(page.getByTestId('articles-missed')).toContainText(name)
    letGo()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15_000 })
    await mark(page)
    await page.clock.fastForward(1 * MINUTES)
    await expect(page.getByTestId('new-build')).toBeVisible()
    for (let i = 0; i < 2; i++) await page.clock.fastForward(4 * MINUTES)
    await page.waitForTimeout(3_000)
    expect(await document(page)).toBe('one document')
    await page.clock.fastForward(6 * MINUTES)
    await expect.poll(() => document(page).catch(() => 'on its way'), { timeout: 20_000 }).toBe('replaced')
    await expect(page.getByTestId('articles-missed')).toContainText(name, { timeout: 15_000 })
    // The next sale is done: the word about the one before goes, as on the page that went.
    await page.getByTestId('register-card').first().click()
    await expect(page.getByTestId('articles-missed')).toBeVisible()
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('articles-missed')).toHaveCount(0)
  })

  test('two releases, and the way back to the first, which this tab took by itself before', async ({ page }) => {
    test.setTimeout(120_000)
    const served = { build: 'W' }
    await serving(page, served)
    await terminal(page)
    expect(await pageBuild(page)).toBe('W')
    for (const build of ['X', 'Y', 'X']) {
      served.build = build
      await expect.poll(async () => { await page.clock.fastForward(0.5 * MINUTES).catch(() => undefined); return pageBuild(page) }, { timeout: 30_000, intervals: [700] }).toBe(build)
      await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    }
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
    await connected(page, deviceNumber)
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
    await connected(page, deviceNumber)
    expect(answers).toEqual(['page-reload 200'])
    expect(await serialStats(page)).toMatchObject({ requested: 0, opened: 1, closed: 0 })
    const before = (await serialStats(page)).written
    await call(admin, 'GET', `/fiscal/device/${deviceId}/status`)
    expect((await serialStats(page)).written).toBeGreaterThan(before)
  })

  test('a load that finds the port not let go yet, and then the server away: the printer comes back with no press', async ({ page }) => {
    test.setTimeout(90_000)
    await page.clock.install()
    await installFakeSerial(page)
    // In the document after the next load: two opens refused, then two sockets.
    await page.addInitScript(() => {
      const left = sessionStorage.getItem('test_refuse') ? { opens: 2, sockets: 2 } : { opens: 0, sockets: 0 }
      sessionStorage.removeItem('test_refuse')
      ;(window as any).__left = left
      const Real = WebSocket
      ;(window as any).WebSocket = new Proxy(Real, {
        construct: (target, [url, ...rest]) => new target(String(url).includes('fiscal-bridge') && left.sockets-- > 0 ? 'ws://127.0.0.1:1/refused' : url, ...rest),
      })
      const serial = (navigator as any).serial
      const granted = serial.getPorts
      serial.getPorts = async () => {
        const [port] = await granted()
        port.open = async function open(this: any, ...a: unknown[]) {
          if (left.opens-- > 0) throw new DOMException('Failed to open serial port.', 'NetworkError')
          return Object.getPrototypeOf(this).open.apply(this, a)
        }
        return [port]
      }
    })
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await page.getByRole('button', { name: /Connect Printer/i }).click()
    await connected(page, deviceNumber)
    await page.evaluate(() => sessionStorage.setItem('test_refuse', '1'))
    await mark(page)
    await page.reload()
    expect(await document(page)).toBe('replaced')
    await connected(page, deviceNumber, 30_000)
    expect(await page.evaluate(() => [(window as any).__left.opens < 0, (window as any).__left.sockets < 0])).toEqual([true, true])
    expect(await serialStats(page)).toMatchObject({ requested: 0, opened: 1, closed: 0 })
  })

  test('an API that does not know the question: it keeps its printer; one whose answer is lost: the yes is given back', async ({ page }) => {
    test.setTimeout(90_000)
    await page.clock.install()
    await installFakeSerial(page)
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await page.getByRole('button', { name: /Connect Printer/i }).click()
    await connected(page, deviceNumber)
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
    await connected(page, deviceNumber)
    expect(await serialStats(page)).toMatchObject({ opened: 1, closed: 0 })
  })
})
