import { test, expect } from '@playwright/test'
import { apiGet, apiLogin } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'
import { SESSION_FILES, filesBlip, filesGone } from './helpers/nav'
import { BETA } from './helpers/org-switcher'

/**
 * The terminal sits behind the same menu as everything else now, a click from any invoice, and its
 * cart lives in the view. So a filled cart asks before anything takes the person off the page: the
 * menu, ★, „+ Нов", Back. Nobody loses a cart without being asked, and whoever means to leave can.
 *
 * A cashier of its own per test: the session is what the terminal shows, and the seed's is shared.
 */
let cashier: OwnCashier
let tillId = ''

const cartLine = (page: any) => page.locator('[data-testid^="cart-line-"]')
const dialog = (page: any) => page.getByTestId('leave-cart-dialog')

async function fillCart(page: any) {
  await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
  await page.getByTestId('register-card').first().click()
  await expect(cartLine(page).first()).toBeVisible()
}

async function menu(page: any, group: RegExp, entry: string) {
  await page.locator('.top-menu-inline').getByRole('button', { name: group }).click()
  await page.locator('.v-overlay--active .v-list-item').filter({ hasText: entry }).first().click()
}

async function stayed(page: any) {
  await page.getByTestId('leave-cart-stay').click()
  await expect(dialog(page)).toHaveCount(0)
  await expect(page).toHaveURL(/\/invoicing\/cash-sales\/new$/)
  await expect(cartLine(page).first()).toBeVisible()
}

/** The sale's POST on its way: `what` decides what becomes of it. */
const SALE = '**/trade/pos/session/*/transaction'
async function onTheSale(page: any, what: (route: any) => Promise<void>) {
  await page.route(SALE, (route: any) => (route.request().method() === 'POST' ? what(route) : route.fallback()))
}

/** The sale held on its way, as a slow printer holds it, until the function returned lets it on. */
async function holdTheSale(page: any): Promise<() => void> {
  let letGo = () => {}
  const released = new Promise<void>((resolve) => { letGo = resolve })
  await onTheSale(page, async (route) => {
    await released
    await route.continue()
  })
  return letGo
}

/** The server books the sale, and the till never hears. */
const loseTheAnswer = (page: any) => onTheSale(page, async (route) => {
  await route.fetch()
  await route.abort('connectionreset')
})

/** What the browser asks from here on, each answered "leave": no question stops a load here. */
function questions(page: any): string[] {
  const asked: string[] = []
  page.on('dialog', async (d: any) => {
    asked.push(d.type())
    await d.accept()
  })
  return asked
}

/** F5, and the browser's question answered. "stay" leaves the reload unfinished, so nothing waits on it. */
async function f5(page: any, answer: 'stay' | 'leave') {
  const question = page.waitForEvent('dialog', { timeout: 10000 })
  page.reload().catch(() => {})
  const asked = await question
  expect(asked.type()).toBe('beforeunload')
  await (answer === 'stay' ? asked.dismiss() : asked.accept())
}

const reloadSpared = async (page: any) => {
  await expect(cartLine(page).first()).toBeVisible()
  expect(await page.evaluate(() => (window as any).__walk)).toBe('one document')
}

test.describe('A filled cart', () => {
  test.beforeEach(async ({ page }) => {
    cashier = await ownCashier('cart')
    tillId = (await openTillSession(cashier.session)).id
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
  })

  test.afterEach(async () => {
    await closeTillSession(tillId, cashier.session)
    await cashier.drop()
  })

  test('a menu entry asks: staying keeps the cart, leaving leaves', async ({ page }) => {
    await fillCart(page)

    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(dialog(page)).toBeVisible()
    await stayed(page)

    await menu(page, /Outgoing/, 'Sales Documents')
    await page.getByTestId('leave-cart-go').click()
    await expect(page).toHaveURL(/\/invoicing\/invoices$/)
  })

  test('„+ Нов" asks', async ({ page }) => {
    await fillCart(page)

    await page.getByTestId('new-document-menu').click()
    await page.getByTestId('new-document-list').locator('.v-list-item').filter({ hasText: 'Outgoing invoice' }).click()
    await expect(dialog(page)).toBeVisible()
    await stayed(page)

    await page.getByTestId('new-document-menu').click()
    await page.getByTestId('new-document-list').locator('.v-list-item').filter({ hasText: 'Outgoing invoice' }).click()
    await page.getByTestId('leave-cart-go').click()
    await expect(page).toHaveURL(/\/invoicing\/invoices\/new/)
  })

  test('★ asks', async ({ page }) => {
    await page.goto('/invoicing/contacts')
    await page.getByTestId('favorites-menu').click()
    await page.getByTestId('favorites-pin-current').click()
    await page.keyboard.press('Escape')
    await menu(page, /Outgoing/, 'CS Terminal')
    await fillCart(page)

    await page.getByTestId('favorites-menu').click()
    await page.locator('.v-overlay--active .v-list-item').filter({ hasText: 'Contacts' }).click()
    await expect(dialog(page)).toBeVisible()
    await page.getByTestId('leave-cart-go').click()
    await expect(page).toHaveURL(/\/invoicing\/contacts$/)
  })

  test('Back asks', async ({ page }) => {
    await page.goto('/invoicing/invoices')
    await menu(page, /Outgoing/, 'CS Terminal')
    await fillCart(page)

    await page.goBack()
    await expect(dialog(page)).toBeVisible()
    await stayed(page)
  })

  test('an empty cart leaves without a word', async ({ page }) => {
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(page).toHaveURL(/\/invoicing\/invoices$/)
    await expect(dialog(page)).toHaveCount(0)
  })

  test('nor does a sale that was completed', async ({ page }) => {
    await fillCart(page)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(page).toHaveURL(/\/invoicing\/invoices$/)
    await expect(dialog(page)).toHaveCount(0)
  })

  // The other way off the page: a page load the app starts itself. It counts the cart as work.
  test('a page whose files are gone does not reload a filled cart away', async ({ page }) => {
    await fillCart(page)
    await page.evaluate(() => { (window as any).__walk = 'one document' })
    await filesGone(page)

    await menu(page, /Outgoing/, 'CR Sessions')
    await page.getByTestId('leave-cart-go').click()

    await expect(page.getByText('A new version of LGR is available.')).toBeVisible({ timeout: 15000 })
    await expect(page).toHaveURL(/\/invoicing\/cash-sales\/new$/)
    expect(await page.evaluate(() => (window as any).__walk)).toBe('one document')
    await expect(cartLine(page).first()).toBeVisible()

    // Its Reload is a page load the person starts, and asked about as F5 is: the cart is still here.
    // Answered from a handler: the question stalls the click that raises it.
    let asked = ''
    page.once('dialog', async (d: any) => {
      asked = d.type()
      await d.dismiss()
    })
    await page.getByRole('button', { name: 'Reload' }).click()
    await expect.poll(() => asked).toBe('beforeunload')
    await reloadSpared(page)
  })

  // No deploy, only a file that did not arrive. Calling that a new version is what forced a page
  // load on the next move, cart or none.
  test('a chunk that fails with the same build is no new version', async ({ page }) => {
    await fillCart(page)
    await filesBlip(page)

    await menu(page, /Outgoing/, 'CR Sessions')
    await page.getByTestId('leave-cart-go').click()

    await expect(page.getByTestId('move-failed')).toContainText('This page could not be loaded.', { timeout: 15000 })
    await expect(page.getByTestId('new-build')).toHaveCount(0)
    await expect(page).toHaveURL(/\/invoicing\/cash-sales\/new$/)
    await expect(cartLine(page).first()).toBeVisible()

    // The file is back, and the same click gets there.
    await page.unroute(SESSION_FILES)
    await menu(page, /Outgoing/, 'CR Sessions')
    await page.getByTestId('leave-cart-go').click()
    await expect(page).toHaveURL(/\/invoicing\/cash-register\/sessions$/, { timeout: 15000 })
  })

  // A scanner types into whatever holds the cursor. FR-22.54 keeps it in the search after a sale.
  test('staying puts the cursor back in the search, for the next scan', async ({ page }) => {
    await fillCart(page)
    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(dialog(page)).toBeVisible()
    await stayed(page)
    await expect(page.getByRole('textbox', { name: /Search products/i })).toBeFocused()
  })

  // The same page with another address: nothing leaves, so no leave guard runs, and `openPage`
  // remounts the view all the same.
  test('„+ Нов" from this page under another address asks too', async ({ page }) => {
    await page.goto('/invoicing/cash-sales/new?from=a-bookmark')
    await fillCart(page)

    await page.getByTestId('new-document-menu').click()
    await page.getByTestId('new-document-list').locator('.v-list-item').filter({ hasText: 'Cash sale' }).click()
    await expect(dialog(page)).toBeVisible()
    await page.getByTestId('leave-cart-stay').click()
    await expect(dialog(page)).toHaveCount(0)
    await expect(cartLine(page).first()).toBeVisible()
    await expect(page).toHaveURL(/from=a-bookmark$/)

    await page.getByTestId('new-document-menu').click()
    await page.getByTestId('new-document-list').locator('.v-list-item').filter({ hasText: 'Cash sale' }).click()
    await page.getByTestId('leave-cart-go').click()
    await expect(page).toHaveURL(/\/invoicing\/cash-sales\/new$/)
    await expect(cartLine(page)).toHaveCount(0)
  })

  // A move refused for a sale that is printing. The person sees how it ended.
  test('a sale on its way cannot be left, and the question closes by itself', async ({ page }) => {
    await fillCart(page)
    const letGo = await holdTheSale(page)
    await page.getByTestId('complete-sale').click()

    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(dialog(page)).toContainText('printing')
    await expect(dialog(page)).not.toContainText('not sold yet')
    await expect(page.getByTestId('leave-cart-go')).toHaveCount(0)
    await expect(page).toHaveURL(/\/invoicing\/cash-sales\/new$/)

    letGo()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await expect(dialog(page)).toHaveCount(0)
    await expect(page).toHaveURL(/\/invoicing\/cash-sales\/new$/)
  })

  // The basket of a sale under way is what a lost answer's retry must find unchanged.
  test('nothing changes the basket while its sale is on its way', async ({ page }) => {
    await fillCart(page)
    const letGo = await holdTheSale(page)
    await page.getByTestId('complete-sale').click()

    await page.getByTestId('register-card').nth(1).click()
    await page.getByTestId('register-card').first().click()
    await expect(cartLine(page)).toHaveCount(1)
    await expect(page.getByTestId('cart-qty').first().locator('input')).toHaveValue('1')

    letGo()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
  })

  test('a lost answer says what is true, and the screen keeps it to one sale', async ({ page }) => {
    await fillCart(page)
    await loseTheAnswer(page)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })

    // The one sale this screen can still make is the one it sent: no other body, no other key.
    await expect(page.getByTestId('register-card')).toHaveCount(0)
    await expect(page.getByTestId('cart-qty')).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: /Payment Method/i })).toBeDisabled()
    await expect(page.getByRole('button', { name: /Close Session/i })).toBeDisabled()

    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(dialog(page)).toContainText('may already be booked')
    await expect(dialog(page)).toContainText('CR Sales')
    await expect(dialog(page)).not.toContainText('not sold yet')
    await stayed(page)

    await page.unroute(SALE)
    // The catalog comes back with the answer, its stock figures after the sale.
    const fresh = page.waitForResponse((r: any) => r.url().includes('/trade/pos/catalog?'))
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await fresh
    await expect(page.getByTestId('register-card').first()).toBeVisible()
    await expect(page.getByRole('textbox', { name: /Search products/i })).toBeFocused()

    const { transactions } = await apiGet(cashier.session, `/trade/pos/session/${tillId}/transaction`)
    expect(transactions).toHaveLength(1)
  })

  // #1553: the sale stands and its receipt was never sent: the same press, under the same key, prints it.
  test('a receipt still to be sent keeps the basket and the key, and the next press ends it', async ({ page }) => {
    await fillCart(page)
    const keys: string[] = []
    page.on('request', r => { if (r.method() === 'POST' && /\/transaction$/.test(r.url())) keys.push(r.headers()['idempotency-key'] ?? '') })
    await onTheSale(page, route => route.fulfill({ status: 409, json: { code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'fiscal_device_not_connected', message: 'x' } }))
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toContainText('its receipt has not been sent to the fiscal printer yet', { timeout: 15000 })
    await expect(page.getByTestId('sale-unknown')).not.toContainText('No answer from the server')
    await expect(cartLine(page)).toHaveCount(1)

    await page.unroute(SALE)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBe(keys[0])
  })

  // #1566: past its till's update's time only a person ends the wait, and the notice says who.
  test('a receipt that waits for a till\'s update names who can release it', async ({ page }) => {
    await fillCart(page)
    await onTheSale(page, route => route.fulfill({ status: 409, json: { code: 'idempotency_in_progress', reason: 'receipt_not_sent', why: 'till_updating', waits: true, message: 'x' } }))
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toContainText('an administrator can release its devices on the Desktops page', { timeout: 15000 })
    await expect(cartLine(page)).toHaveCount(1)
    await page.unroute(SALE)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
  })

  // #1566: another run prints this sale: the answer is "still at work", and the next press, the same request, gets the sale.
  test('a sale another run is printing keeps the basket and the key, and the next press ends it', async ({ page }) => {
    await fillCart(page)
    const keys: string[] = []
    page.on('request', r => { if (r.method() === 'POST' && /\/transaction$/.test(r.url())) keys.push(r.headers()['idempotency-key'] ?? '') })
    await onTheSale(page, async route => {
      await route.fetch()
      await route.fulfill({ status: 409, json: { code: 'idempotency_in_progress', message: 'x' } })
    })
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toContainText('The server is still making this sale', { timeout: 15000 })
    await expect(cartLine(page)).toHaveCount(1)
    await page.unroute(SALE)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
    const { transactions } = await apiGet(cashier.session, `/trade/pos/session/${tillId}/transaction`)
    expect(transactions).toHaveLength(1)
  })

  // #1701: LGR Desktop's word that the shop's server does not answer. The notice says what brings it back, for as long as that is so.
  test('a sale the shop\'s server did not answer says to restart its computer, and the next press ends it', async ({ page }) => {
    await fillCart(page)
    await onTheSale(page, route => route.fulfill({ status: 502, json: { code: 'server_unreachable', message: 'x' } }))
    await page.getByTestId('complete-sale').click()
    const said = page.getByTestId('sale-unknown')
    await expect(said).toContainText('the sale may already be recorded', { timeout: 15000 })
    await expect(said).toContainText("restart the server's computer")
    // Another answer that never came says nothing of a server.
    await page.unroute(SALE)
    await onTheSale(page, route => route.fulfill({ status: 409, json: { code: 'idempotency_in_progress', message: 'x' } }))
    await page.getByTestId('complete-sale').click()
    await expect(said).not.toContainText("restart the server's computer", { timeout: 15000 })
    await expect(said).toContainText('The server is still making this sale')
    await page.unroute(SALE)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
  })

  // #1566: the server that holds the printer took the sale and its answer was lost on the way (503): nothing is known, and
  // neither "nothing was changed" nor "recorded, without a receipt" is said.
  test('a sale whose printer\'s server stopped answering may be recorded, and the same press does not sell it twice', async ({ page }) => {
    await fillCart(page)
    await onTheSale(page, async route => {
      await route.fetch()
      await route.fulfill({ status: 503, json: { code: 'fiscal_holder_unreachable', message: 'x' } })
    })
    await page.getByTestId('complete-sale').click()
    const said = page.getByTestId('sale-unknown')
    await expect(said).toContainText('the sale may already be recorded', { timeout: 15000 })
    await expect(said).toContainText('it will not ring the basket up twice')
    await expect(said).not.toContainText('Nothing was changed')
    await expect(cartLine(page)).toHaveCount(1)

    await menu(page, /Outgoing/, 'Sales Documents')
    await expect(dialog(page)).toContainText('may already be booked')
    await expect(dialog(page)).not.toContainText('without a receipt')
    await stayed(page)

    await page.unroute(SALE)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    const { transactions } = await apiGet(cashier.session, `/trade/pos/session/${tillId}/transaction`)
    expect(transactions).toHaveLength(1)
  })

  // #1566: nobody knows whether it printed, so the till says neither.
  test('a sale whose receipt may have printed says to look at the paper, never that it did not print', async ({ page }) => {
    await fillCart(page)
    await onTheSale(page, async route => {
      const res = await route.fetch()
      const json = await res.json()
      await route.fulfill({ response: res, json: { ...json, transaction: { ...json.transaction, isFiscal: true, fiscal: { state: 'unknown', mode: 'fiscal' } }, receiptError: 'Receipt NOT printed, says the driver' } })
    })
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    const said = page.locator('.v-alert').filter({ has: page.getByTestId('last-sale-number') })
    await expect(said).toContainText("It is not known whether its receipt was printed. Look at the paper, then settle it on the document's page.")
    await expect(said).not.toContainText('NOT printed')
    await expect(cartLine(page)).toHaveCount(0)
  })

  // What only the browser can ask about: F5, the tab closed, an address typed.
  test('F5 asks: staying keeps the cart, leaving reloads', async ({ page }) => {
    await fillCart(page)
    await page.evaluate(() => { (window as any).__walk = 'one document' })

    await f5(page, 'stay')
    await reloadSpared(page)

    await f5(page, 'leave')
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await expect(cartLine(page)).toHaveCount(0)
  })

  test('F5 asks while a sale is on its way', async ({ page }) => {
    await fillCart(page)
    await page.evaluate(() => { (window as any).__walk = 'one document' })
    const letGo = await holdTheSale(page)
    await page.getByTestId('complete-sale').click()

    await f5(page, 'stay')
    await reloadSpared(page)

    letGo()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
  })

  test('F5 asks after a lost answer', async ({ page }) => {
    await fillCart(page)
    await page.evaluate(() => { (window as any).__walk = 'one document' })
    await loseTheAnswer(page)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })

    await f5(page, 'stay')
    await reloadSpared(page)
  })

  test('F5 asks nothing of a cart emptied, or of a sale completed', async ({ page }) => {
    const asked = questions(page)
    await fillCart(page)
    await cartLine(page).first().getByRole('button', { name: 'Delete' }).click()
    await expect(cartLine(page)).toHaveCount(0)
    await page.reload()

    await fillCart(page)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await page.reload()

    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    expect(asked).toEqual([])
  })

  // The rule's page load: a filled cart stops it first (above), so an empty one goes unasked.
  test('a page whose files are gone loads with no question, the cart being empty', async ({ page }) => {
    const asked = questions(page)
    await fillCart(page)
    await cartLine(page).first().getByRole('button', { name: 'Delete' }).click()
    await expect(cartLine(page)).toHaveCount(0)
    await page.evaluate(() => { (window as any).__walk = 'one document' })
    await filesGone(page)

    await menu(page, /Outgoing/, 'CR Sessions')

    await expect(page).toHaveURL(/\/invoicing\/cash-register\/sessions$/, { timeout: 15000 })
    await expect(page.getByRole('heading', { name: 'CR Sessions' })).toBeVisible({ timeout: 15000 })
    await expect.poll(() => page.evaluate(() => (window as any).__walk ?? 'replaced')).toBe('replaced')
    expect(asked).toEqual([])
  })
})

/**
 * An org switch is the other page load the app starts itself. It is refused while a cart holds
 * lines, so it never meets the browser's question, unless a line lands while the switch is on its
 * way: by then the tab's session is in the other org, and „stay" would keep a page nothing answers.
 */
test.describe('A filled cart and an org switch', () => {
  // One at a time: the one user of two orgs has one session, and each test opens and closes it.
  test.describe.configure({ mode: 'serial' })
  let multi: Awaited<ReturnType<typeof apiLogin>>
  let till = ''
  const SWITCH = '**/api/auth/switch'
  const orgEntry = (page: any) => page.getByTestId('org-switcher-org').filter({ hasText: BETA })

  test.beforeEach(async ({ page }) => {
    multi = await apiLogin('acme-corp', 'multi', 'test123')
    till = (await openTillSession(multi)).id
    await loginForApp(page, 'acme-corp', 'multi', 'test123')
    await page.goto('/invoicing/cash-sales/new')
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
  })

  test.afterEach(async () => {
    await closeTillSession(till, multi)
  })

  test('is refused, and nothing is asked', async ({ page }) => {
    const asked = questions(page)
    await fillCart(page)
    await page.evaluate(() => { (window as any).__walk = 'one document' })

    await page.getByTestId('org-switcher').click()
    await orgEntry(page).click()

    await expect(page.getByText(/sale/i).filter({ hasText: /finish|complete|progress/i }).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await reloadSpared(page)
    expect(asked).toEqual([])
  })

  test('that started with the cart empty is not stopped by a line added on its way', async ({ page }) => {
    const asked = questions(page)
    let letGo = () => {}
    const released = new Promise<void>((resolve) => { letGo = resolve })
    await page.route(SWITCH, async (route: any) => {
      await released
      await route.continue()
    })

    await page.getByTestId('org-switcher').click()
    await orgEntry(page).click()
    await page.getByTestId('register-card').first().click()
    await expect(cartLine(page).first()).toBeVisible()
    letGo()

    await expect(page.getByTestId('org-switcher')).toContainText(BETA, { timeout: 15000 })
    expect(asked).toEqual([])
  })
})
