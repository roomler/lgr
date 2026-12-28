import { test, expect, type Page } from '@playwright/test'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * FR-20.135 (#1281, B50 step 2): a sale whose answer has not come outlives its page. The page, the server and the sale are real; the
 * lost answer is this test's. In a browser the page's storage keeps it; LGR Desktop's part is `kept_sale.rs` and `unit/kept-sales`.
 */
const API = process.env.BASE_URL || 'http://localhost:4001'
const SALE = '**/trade/pos/session/*/transaction'
const CANCEL = '**/trade/pos/session/*/cancel-sale'

let cashier: OwnCashier
let tillId = ''

async function salesOfTheSession(): Promise<number> {
  const res = await fetch(`${API}/api/org/${cashier.session.orgId}/trade/pos/session?size=10`, { headers: { Authorization: `Bearer ${cashier.session.token}` } })
  const { sessions } = await res.json()
  return sessions.find((s: any) => (s.id || s._id) === tillId).transactionCount
}
const keptIn = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('lgr_kept_sale:')).length)
/** How many sales were kept when the last one reached the network: one, or a page that dies on it has lost it. */
let keptAtSend = -1
/** Presses pay, and the answer is lost: the server made the sale (`made`), or never had it. Gives back the key. */
async function payUnanswered(page: Page, made: boolean): Promise<string> {
  let key = ''
  await page.route(SALE, async (route) => {
    key = route.request().headers()['idempotency-key']
    keptAtSend = await keptIn(page)
    if (made) expect((await route.fetch()).status()).toBe(200)
    await route.abort()
  })
  await page.getByTestId('register-card').first().click()
  await page.getByTestId('complete-sale').click()
  await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
  await page.unroute(SALE)
  expect(keptAtSend, 'kept before it is sent').toBe(1)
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
    await expect(page.locator('.v-snackbar').filter({ hasText: 'The sale was not made. This session is closed' })).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('kept-mine')).toHaveCount(0)
    expect([await keptIn(page), await salesOfTheSession()]).toEqual([0, 0])
  })

  test('⚠ it goes again as it was sent, whatever its basket would come to now', async ({ page }) => {
    await payUnanswered(page, false)
    // What the page itself would sum has no such figure: the body is the kept one, or it is another sale under the same key.
    const kept = await page.evaluate(() => {
      const name = Object.keys(localStorage).find(k => k.startsWith('lgr_kept_sale:'))!
      const sale = JSON.parse(localStorage.getItem(name)!)
      sale.body.changeDue = 7.77
      localStorage.setItem(name, JSON.stringify(sale))
      return sale.body
    })
    await page.reload()
    await expect(page.getByTestId('kept-here')).toBeVisible({ timeout: 15000 })
    await page.route(SALE, route => route.abort())
    const again = page.waitForRequest(SALE)
    await page.getByTestId('complete-sale').click()
    expect((await again).postDataJSON()).toEqual(kept)
  })

  test('a server still at it, or that died in the middle: the till says how long it waits (#1721)', async ({ page }) => {
    await payUnanswered(page, false)
    await page.route(SALE, route => route.fulfill({ status: 409, headers: { 'idempotency-key-read': '1' }, json: { code: 'idempotency_in_progress', message: 'x' } }))
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toContainText('up to 2 minutes', { timeout: 15000 })
    await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(1)
  })

  test('a sale that died before its number is named in words (#1721)', async ({ page }) => {
    await payUnanswered(page, true)
    await page.route(CANCEL, async (route) => {
      const said = await (await route.fetch()).json()
      await route.fulfill({ json: { ...said, transaction: { ...said.transaction, transactionNumber: '' } } })
    })
    await page.getByTestId('cancel-lost-sale').click()
    await expect(page.getByTestId('last-sale-number')).toHaveText('Sale recorded, no number yet', { timeout: 15000 })
    await expect(page.getByTestId('last-sale')).toContainText('The sale was made: no number yet')
  })

  test('one of another session with still no answer stays kept: only an answer ends it', async ({ page }) => {
    await payUnanswered(page, true)
    await closeTillSession(tillId, cashier.session)
    await page.reload()
    await page.route(SALE, route => route.abort())
    await page.getByTestId('kept-finish').click({ timeout: 15000 })
    await expect(page.locator('.v-snackbar').filter({ hasText: 'Still no answer' })).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('kept-mine')).toBeVisible()
    expect(await keptIn(page)).toBe(1)
  })

  test('the customer left, and the sale was made: it is shown, and the till sells on', async ({ page }) => {
    await payUnanswered(page, true)
    await page.reload()
    await page.getByTestId('cancel-lost-sale').click({ timeout: 15000 })
    await expect(page.getByTestId('last-sale')).toContainText('The sale was made', { timeout: 15000 })
    await expect(page.getByTestId('sale-unknown')).toHaveCount(0)
    await expect(page.getByTestId('register-card').first()).toBeVisible()
    await expect.poll(() => keptIn(page)).toBe(0)
    expect(await salesOfTheSession()).toBe(1)
  })

  test('the customer left, and the sale was never made: it is let go, and a request of it that comes late makes nothing', async ({ page }) => {
    const key = await payUnanswered(page, false)
    // No answer to this either: nothing is let go.
    await page.route(CANCEL, route => route.abort())
    await page.getByTestId('cancel-lost-sale').click()
    await expect(page.locator('.v-snackbar').filter({ hasText: 'did not say whether the sale was made' })).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('sale-unknown')).toBeVisible()
    expect(await keptIn(page)).toBe(1)
    await page.unroute(CANCEL)

    const body = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('lgr_kept_sale:'))!)!).body)
    await page.getByTestId('cancel-lost-sale').click()
    await expect(page.getByTestId('sale-unknown')).toHaveCount(0, { timeout: 15000 })
    await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(0)
    await expect.poll(() => keptIn(page)).toBe(0)
    const late = await fetch(`${API}/api/org/${cashier.session.orgId}/trade/pos/session/${tillId}/transaction`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashier.session.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body),
    })
    expect([late.status, (await late.json()).code, await salesOfTheSession()]).toEqual([409, 'sale_cancelled', 0])
    await page.getByTestId('register-card').first().click()
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    expect(await salesOfTheSession()).toBe(1)
  })

  test('a server from before the question: the button is not there', async ({ page }) => {
    await page.route('**/trade/pos/session?*', async (route) => {
      const res = await route.fetch()
      const { cancelsSales: _, ...said } = await res.json()
      await route.fulfill({ response: res, json: said })
    })
    await page.reload()
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await payUnanswered(page, false)
    await expect(page.getByTestId('cancel-lost-sale')).toHaveCount(0)
  })

  test('another cashier at the till is told of it and cannot finish it, and it stays for the first', async ({ page, context }) => {
    await payUnanswered(page, true)
    const second = await ownCashier('kept2')
    try {
      // The first cashier's page ends before their session does: a page that still runs is refused, marks its tab signed out, and that
      // tab takes no sign-in but the form's (#1723). The browser keeps what the till kept; `loginForApp` replaces its default session.
      await page.close()
      await context.clearCookies()
      const theirs = await context.newPage()
      await loginForApp(theirs, 'acme-corp', second.username, second.password)
      await openTill(theirs)
      await expect(theirs.getByTestId('kept-others')).toContainText("Another cashier's sale", { timeout: 15000 })
      await expect(theirs.getByTestId('kept-finish')).toHaveCount(0)
      await expect(theirs.getByTestId('sale-unknown')).toHaveCount(0)
      expect(await keptIn(theirs)).toBe(1)
    } finally {
      await second.drop()
    }
  })
})

/**
 * Behind a shop's server the page comes from 127.0.0.1 and LGR Desktop keeps the sale. Its shell is played here, by what it answers
 * (`kept_sale.rs` and `proxy.rs` have tests of their own); the page, the server and the sales are real.
 */
test.describe('A till whose LGR Desktop keeps the sales', () => {
  test.use({ baseURL: API.replace('localhost', '127.0.0.1') })
  const shell = { kept: new Map<string, any>(), unreadable: [] as string[], refusesRemoval: false, answersAfter: Promise.resolve() as Promise<void>, asked: [] as string[] }

  test.beforeEach(async ({ page }) => {
    Object.assign(shell, { kept: new Map(), unreadable: [], refusesRemoval: false, answersAfter: Promise.resolve(), asked: [] })
    await page.route('**/__lgr/kept-sale**', async (route) => {
      const [method, key] = [route.request().method(), new URL(route.request().url()).pathname.split('/')[3]]
      shell.asked.push(method)
      await shell.answersAfter
      const say = (json: unknown, status = 200) => route.fulfill({ json, status }).catch(() => { /* the page gave up on it */ })
      if (method === 'GET') return say({ kept: [...shell.kept.values()], unreadable: shell.unreadable })
      if (method === 'PUT') shell.kept.set(key, route.request().postDataJSON())
      else if (method === 'POST') shell.unreadable = shell.unreadable.filter(k => k !== key)
      else if (shell.refusesRemoval) return say({ code: 'not_kept' }, 507)
      else shell.kept.delete(key)
      return say({})
    })
    cashier = await ownCashier('keptd')
    tillId = (await openTillSession(cashier.session)).id
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    page.on('dialog', d => void d.accept())
  })
  test.afterEach(async () => {
    await closeTillSession(tillId, cashier.session).catch(() => {})
    await cashier.drop()
  })

  test('⚠ a sale refused for good that it cannot take away is not offered again, so the basket is one sale', async ({ page }) => {
    await openTill(page)
    await page.getByTestId('register-card').first().click({ timeout: 15000 })
    shell.refusesRemoval = true
    await page.route(SALE, route => route.fulfill({ status: 409, headers: { 'idempotency-key-read': '1' }, json: { code: 'fiscal_device_not_connected', deviceConfigured: true, message: 'x' } }))
    await page.getByTestId('complete-sale').click()
    await expect.poll(() => shell.asked.filter(m => m === 'DELETE').length, { timeout: 15000 }).toBeGreaterThan(0)
    expect(shell.kept.size).toBe(1)
    await page.unroute(SALE)
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    await page.reload()
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await expect.poll(() => shell.asked.at(-1)).toBe('DELETE')
    for (const id of ['sale-unknown', 'kept-here', 'kept-mine']) await expect(page.getByTestId(id)).toHaveCount(0)
    expect(await salesOfTheSession()).toBe(1)
  })

  test('⚠ a kept sale that cannot be read: it is said, and nothing is sold before a person has looked', async ({ page }) => {
    shell.unreadable = ['a'.repeat(32)]
    await openTill(page)
    await expect(page.getByTestId('kept-unsure')).toContainText('cannot be read', { timeout: 15000 })
    await page.getByTestId('register-card').first().click()
    await expect(page.getByTestId('complete-sale')).toBeDisabled()
    await page.getByTestId('kept-looked').click()
    await expect(page.getByTestId('kept-unsure')).toHaveCount(0)
    await expect.poll(() => shell.unreadable).toEqual([])
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
  })

  test('⚠ a shell slower than the page waits: it is said and nothing is sold, and the sale it keeps comes when it answers', async ({ page }) => {
    await openTill(page)
    await payUnansweredAtTheShell(page)
    let answers!: () => void
    shell.answersAfter = new Promise<void>((r) => { answers = r })
    await page.reload()
    await expect(page.getByTestId('kept-unsure')).toContainText('has not said yet', { timeout: 15000 })
    await page.getByTestId('register-card').first().click()
    await expect(page.getByTestId('complete-sale')).toBeDisabled()
    await page.locator('[data-testid^="cart-line-"]').getByRole('button').last().click()
    await expect(page.locator('[data-testid^="cart-line-"]')).toHaveCount(0)
    answers()
    await expect(page.getByTestId('kept-here')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('kept-unsure')).toHaveCount(0)
  })

  test('⚠ the sale is sent only once the shell has it', async ({ page }) => {
    await openTill(page)
    await page.getByTestId('register-card').first().click({ timeout: 15000 })
    shell.answersAfter = new Promise(r => setTimeout(r, 1000))
    let keptWhenSent = -1
    await page.route(SALE, async (route) => { keptWhenSent = shell.kept.size; await route.continue() })
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    expect(keptWhenSent).toBe(1)
  })

  test('⚠ a kept sale that comes while a basket is filled is said above it, and the basket stays', async ({ page }) => {
    await openTill(page)
    await payUnansweredAtTheShell(page)
    let answers!: () => void
    shell.answersAfter = new Promise<void>((r) => { answers = r })
    await page.reload()
    await expect(page.getByTestId('kept-unsure')).toBeVisible({ timeout: 15000 })
    await page.getByTestId('register-card').nth(1).click()
    const line = page.locator('[data-testid^="cart-line-"]')
    const filled = await line.innerText()
    answers()
    await expect(page.getByTestId('kept-mine')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('kept-here')).toHaveCount(0)
    expect(await line.innerText()).toBe(filled)
  })

  async function payUnansweredAtTheShell(page: Page) {
    await page.route(SALE, route => route.abort())
    await page.getByTestId('register-card').first().click({ timeout: 15000 })
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
    await page.unroute(SALE)
    expect(shell.kept.size).toBe(1)
  }
})
