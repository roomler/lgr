import { test, expect } from '@playwright/test'
import { closeTillSession, openTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * #1553, part B: what a person sees of a till sale nothing was ever sent of to the printer: at the till after a reload, on
 * its page in Cash Register Sales, and in the close. The sale and its print are answered here (a process has to end between
 * two writes to make one); what the server does with it is `integration/print-later.flow.test.ts`.
 *
 * A cashier of its own per test: the session is what the terminal shows, and the seed's is shared.
 */
let cashier: OwnCashier
let tillId = ''
test.beforeEach(async () => {
  cashier = await ownCashier('unsent')
  tillId = (await openTillSession(cashier.session)).id
})
test.afterEach(async () => { await closeTillSession(tillId, cashier.session) })

const SALE = { id: '6b2b524f49636b64939887aa', number: null as string | null, total: 37.2, currency: 'EUR', at: '2026-12-23T08:05:00.000Z' }
const LIST = /\/trade\/pos\/session\?/
const PRINT = `**/cash-register/documents/${SALE.id}/print-receipt`

/** The till's sessions as the server answers them, with `unsent()` for the sales; and how often the page asked. */
async function tillAnswers(page: any, unsent: () => unknown[]) {
  const asked = { n: 0 }
  await page.route(LIST, async (route: any) => {
    if (route.request().method() !== 'GET') return route.fallback()
    asked.n++
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), unsentSales: unsent() } })
  })
  return asked
}
const wide = async (page: any) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true)
const shot = (page: any, name: string) => (process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` }) : undefined)

for (const [size, viewport] of [['desktop', { width: 1366, height: 850 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`the till shows it above the catalogue, prints it, and goes on selling (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    let state: 'running' | 'waiting' | 'printed' = 'running'
    await tillAnswers(page, () => (state === 'printed' ? [] : [{ ...SALE, ...(state === 'running' ? { running: true } : {}) }]))
    let refuse = true
    await page.route(PRINT, (route: any) => {
      if (refuse) { refuse = false; return route.fulfill({ status: 409, json: { code: 'receipt_not_now', why: 'fiscal_device_not_connected', message: 'x' } }) }
      state = 'printed'
      return route.fulfill({ json: { document: {}, printed: true } })
    })
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    // Its request may still be at work: said, not offered; and the page looks again by itself.
    await expect(page.getByTestId('unsent-running')).toContainText('Не я маркирайте отново', { timeout: 15000 })
    await expect(page.getByTestId('unsent-sale-print')).toHaveCount(0)
    await shot(page, `till-running-${size}`)
    state = 'waiting'
    const sale = page.getByTestId('unsent-sale')
    await expect(sale).toContainText('Продажба от', { timeout: 15000 })
    await expect(page.getByTestId('unsent-running')).toHaveCount(0)
    await expect(page.getByTestId('unsent-sales')).toContainText('те нямат касов бон')
    await wide(page)
    await shot(page, `till-${size}`)
    // It holds nothing: a product still goes into the cart.
    await page.getByTestId('register-card').first().click()
    await expect(page.locator('[data-testid^="cart-line-"]').first()).toBeVisible()
    await page.getByTestId('unsent-sale-print').click()
    await expect(page.locator('.v-snackbar').filter({ hasText: 'фискалният принтер не е свързан или е зает' })).toBeVisible()
    await shot(page, `till-refused-${size}`)
    await expect(sale).toBeVisible()
    await page.getByTestId('unsent-sale-print').click()
    await expect(page.getByTestId('unsent-sales')).toHaveCount(0)
    await expect(page.locator('[data-testid^="cart-line-"]').first()).toBeVisible()
  })

  test(`leaving with its receipt still to print says that it is recorded, and where it prints (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await page.route('**/trade/pos/session/*/transaction', (route: any) => (route.request().method() === 'POST'
      ? route.fulfill({ status: 409, json: { code: 'idempotency_in_progress', reason: 'receipt_not_sent', message: 'x' } })
      : route.fallback()))
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/contacts')
    await page.goto('/invoicing/cash-sales/new')
    await page.getByTestId('register-card').first().click({ timeout: 15000 })
    await page.getByTestId('complete-sale').click()
    await expect(page.getByTestId('sale-unknown')).toBeVisible({ timeout: 15000 })
    // Through the app's own router, as its menu goes: the question is this page's.
    await page.evaluate(() => { (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$router.push('/invoicing/invoices') })
    const asked = page.getByTestId('leave-cart-dialog')
    await expect(asked).toContainText('Продажбата е записана, но няма бон')
    await expect(asked).toContainText('Не я маркирайте отново')
    await expect(asked).toContainText('„Касови продажби“')
    await expect(asked).not.toContainText('същия бутон')
    const title = asked.locator('.v-card-title')
    expect(await title.evaluate((e: HTMLElement) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
    await page.waitForTimeout(400)
    const card = (await asked.locator('.v-card').boundingBox())!
    const go = (await page.getByTestId('leave-cart-go').boundingBox())!
    expect([go.x >= card.x, go.x + go.width <= card.x + card.width + 1]).toEqual([true, true])
    await shot(page, `leave-${size}`)
    await page.getByTestId('leave-cart-stay').click()
  })

  test(`its page says no receipt and prints it only while its session is open (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    let fiscal: Record<string, unknown> = { isFiscal: true, state: 'failed', unp: 'ED123456-0001-0000001', notSent: true }
    const row = () => ({
      id: SALE.id, store: 'invoice', number: '', kind: 'sale', origin: 'pos', status: 'completed', date: SALE.at, hasTime: true, currency: 'EUR',
      subtotal: 31, discountTotal: 0, taxTotal: 6.2, total: 37.2, payments: [{ method: 'cash', amount: 37.2 }], paymentLabel: 'cash', cashierId: 'x', cashierName: 'Мария',
      fiscal, stock: 'moved', invoices: [], invoicingState: 'none',
    })
    await page.route(/\/cash-register\/documents(\?.*)?$/, (route: any) => route.fulfill({ json: { rows: [row()], total: 1, page: 0, size: 25, totalPages: 1 } }))
    await page.route(`**/cash-register/documents/${SALE.id}`, (route: any) => route.fulfill({ json: { row: row(), lines: [], related: [], movements: [] } }))
    await page.route(PRINT, (route: any) => {
      fiscal = { isFiscal: true, state: 'printed', unp: 'ED123456-0001-0000001', receiptNumber: '0000017' }
      return route.fulfill({ json: { document: {}, printed: true } })
    })
    await loginForApp(page)
    await page.goto('/invoicing/cash-sales')
    await expect(page.getByText('още няма номер').first()).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('journal-not-sent').first()).toHaveText('Без бон, нищо не е изпратено')
    await shot(page, `list-${size}`)

    // Its session is closed: said, and nothing to press.
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('receipt-not-sent')).toContainText('Тази продажба няма касов бон', { timeout: 15000 })
    await expect(page.getByTestId('receipt-print-later')).toHaveCount(0)
    await expect(page.getByTestId('receipt-in-doubt')).toHaveCount(0)
    await shot(page, `page-closed-${size}`)

    fiscal = { ...fiscal, printableBy: 'somebody-else' }
    await page.reload()
    await expect(page.getByTestId('receipt-print-later')).toBeVisible({ timeout: 15000 })
    await wide(page)
    await shot(page, `page-open-${size}`)
    await page.getByTestId('receipt-print-later').click()
    await expect(page.getByTestId('receipt-not-sent')).toHaveCount(0)
  })

  test(`the close offers it, looks again after the print, and keeps what was counted (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    let printed = false
    await page.route(`**/trade/pos/session/${tillId}/close-preview`, async (route: any) => {
      const res = await route.fetch()
      await route.fulfill({ response: res, json: { ...(await res.json()), unsentSales: printed ? [] : [{ ...SALE, number: 'CS-2026-00017' }] } })
    })
    await page.route(PRINT, (route: any) => { printed = true; return route.fulfill({ json: { document: {}, printed: true } }) })
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
    await page.getByRole('button', { name: /Затвори|Приключи/ }).first().click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('unsent-sale')).toContainText('CS-2026-00017', { timeout: 15000 })
    await expect(dialog).toContainText('след приключването вече не може да се отпечата')
    const counted = dialog.locator('input[type="number"]').first()
    await counted.fill('41')
    await shot(page, `close-${size}`)
    await dialog.getByTestId('unsent-sale-print').click()
    await expect(dialog.getByTestId('unsent-sale')).toHaveCount(0)
    await expect(counted).toHaveValue('41.00')
  })
}

test('on a day like any other the till asks for its sessions once, and shows nothing of this', async ({ page }) => {
  const asked = await tillAnswers(page, () => [])
  await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
  await page.goto('/invoicing/cash-sales/new')
  await expect(page.getByTestId('register-card').first()).toBeVisible({ timeout: 15000 })
  await page.waitForTimeout(12_000)
  expect(asked.n).toBe(1)
  await expect(page.getByTestId('unsent-sales')).toHaveCount(0)
})

test('an answer that lands after the till was left does not make it ask again', async ({ page }) => {
  let asked = 0
  let release!: () => void
  const held = new Promise<void>(r => { release = r })
  await page.route(LIST, async (route: any) => {
    if (route.request().method() !== 'GET' || !route.request().url().includes('unsent=true')) return route.fallback()
    asked++
    const res = await route.fetch()
    if (asked === 2) await held
    await route.fulfill({ response: res, json: { ...(await res.json()), unsentSales: [{ ...SALE, running: true }] } })
  })
  await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
  await page.goto('/invoicing/cash-sales/new')
  await expect(page.getByTestId('unsent-running')).toBeVisible({ timeout: 15000 })
  await expect.poll(() => asked, { timeout: 15000 }).toBe(2)
  await page.evaluate(() => { (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$router.push('/invoicing/invoices') })
  await expect(page.getByTestId('unsent-running')).toHaveCount(0)
  release()
  await page.waitForTimeout(12_000)
  expect(asked).toBe(2)
})
