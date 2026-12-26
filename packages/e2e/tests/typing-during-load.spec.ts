import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'
import { draftBill, okJson } from './helpers/bills'

/**
 * #1260: a figure typed into a form before its record had loaded ended as another. The loaded value replaced the text
 * under the cursor, the edit was written back padded („0.12" → „0.1200"), and the keys still to come were appended to
 * that: `0.12345678` was stored as 0.12003457.
 *
 * Until the form holds its record (`usePendingChanges#recordLoadPending`), `EntityFormShell` shows a progress line,
 * disables the form's fieldset and makes it inert (no field takes typing, a click or a pick, and no select opens its
 * menu), and shows the form's actions disabled. The same holds again when the view moves onto another record (a
 * movement opened from the one it reverts). Once the record is in, the fieldset carries neither attribute, and a figure
 * typed is the figure kept.
 */

/** The fieldset around the form's paper. */
const paper = (page: Page) => page.locator('fieldset.form-record-load')
/** A select's or an autocomplete's menu, open. */
const openMenus = (page: Page) => page.locator('.v-select__content, .v-autocomplete__content').filter({ visible: true })
/** The actions under the title. */
const actionButtons = (page: Page) => page.locator('.form-actions-bar__actions button')

/** Hold every GET `isHeld` names until `release()`; `seen` resolves once the first is held. */
async function hold(page: Page, isHeld: (url: URL) => boolean) {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  let markSeen!: () => void
  const seen = new Promise<void>((resolve) => { markSeen = resolve })
  await page.route(isHeld, async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    markSeen()
    await released
    await route.continue().catch(() => { /* the page went on without it */ })
  })
  return { seen, release }
}

/** The form waits: the line, the fieldset disabled and inert, every action it shows disabled (`opts.actions`: some). */
async function expectWaiting(page: Page, opts: { actions?: boolean } = {}) {
  await expect(page.getByTestId('form-record-load')).toBeVisible()
  await expect(paper(page)).toHaveAttribute('disabled', '')
  await expect(paper(page)).toHaveAttribute('inert', '')
  const actions = actionButtons(page)
  if (opts.actions) expect(await actions.count(), 'the form shows its actions while it waits').toBeGreaterThan(0)
  for (const button of await actions.all()) await expect(button).toBeDisabled()
}

/** The values of the form's inputs that hold `text`. */
const inputsHolding = (page: Page, text: string) =>
  paper(page).locator('input').evaluateAll((els, t) => els.map((e) => (e as HTMLInputElement).value).filter((v) => v.includes(t)), text)

/** The record is in: the fieldset carries neither attribute (no `inert="false"`, which is still inert). */
async function expectHeld(page: Page) {
  await expect(paper(page)).not.toHaveAttribute('disabled')
  await expect(paper(page)).not.toHaveAttribute('inert')
  await expect(page.getByTestId('form-record-load')).toHaveCount(0)
}

/** What a person does to type into a field: click it, and type. */
async function typeInto(page: Page, field: Locator, text: string) {
  await field.click({ force: true })
  await field.focus()
  await page.keyboard.type(text)
}

const focusInPaper = (page: Page) =>
  page.evaluate(() => !!document.querySelector('fieldset.form-record-load')?.contains(document.activeElement))

test.describe('a form takes no typing until it holds its record (#1260)', () => {
  test('a bill: while it loads no field takes typing and no picker opens; once in, a price typed is the price kept', async ({ page }) => {
    const bill = await draftBill()
    await loginForApp(page)
    // The view reads the bill before the form mounts (FR-30.10); the form's own load waits for the warehouses.
    const { seen, release } = await hold(page, (u) => u.pathname.endsWith('/warehouse/warehouse') && u.searchParams.get('size') === '1000')
    await page.goto(`/invoicing/bills/${bill.id}/edit`)
    await seen
    await expectWaiting(page, { actions: true })

    const price = page.getByTestId('price-plain').first().locator('input')
    await expect(price).toBeDisabled()
    await typeInto(page, price, '0.12345678')
    expect(await focusInPaper(page)).toBe(false)
    await expect(price).not.toHaveValue(/0\.12/)

    // A select opens its menu on a press on the field around its input, which a disabled fieldset does not stop.
    const currency = paper(page).locator('.v-select').filter({ hasText: 'Currency' })
    await currency.click({ force: true })
    await paper(page).locator('.v-autocomplete').first().click({ force: true })
    await expect(openMenus(page)).toHaveCount(0)

    release()
    await expectHeld(page)
    // The bill's own price, and nothing of what was typed anywhere.
    await expect(price).toHaveValue('2.7500')
    expect(await inputsHolding(page, '0.1234')).toEqual([])

    await price.click()
    await price.press('Control+a')
    await price.pressSequentially('0.12345678')
    await expect(price).toHaveValue('0.12345678')
    await price.press('Tab')
    await expect(price).toHaveValue('0.12345678')

    // The same press opens the menu now.
    await currency.click()
    await expect(openMenus(page)).toHaveCount(1)
    await page.keyboard.press('Escape')
  })

  test('an article: its purchase price takes no typing while it loads; then the stored price, and a price typed is kept', async ({ page }) => {
    const s = await apiLogin()
    const stamp = Date.now().toString(36)
    const { product } = await okJson(await apiPost(s, '/warehouse/product', {
      sku: `E2E-TDL-${stamp}`, name: `E2E typing during load ${stamp}`, category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 2.5, sellingPrice: 4, taxRate: 20,
    }))
    try {
      await loginForApp(page)
      const { seen, release } = await hold(page, (u) => u.pathname.endsWith(`/warehouse/product/${product._id}`))
      await page.goto(`/inventory/products/${product._id}/pricing`)
      await seen
      await expectWaiting(page, { actions: true })

      const purchase = page.getByTestId('base-purchase-price').locator('input')
      await expect(purchase).toBeDisabled()
      await typeInto(page, purchase, '0.12345678')
      expect(await focusInPaper(page)).toBe(false)
      await expect(purchase).not.toHaveValue(/0\.12/)

      release()
      await expectHeld(page)
      await expect(purchase).toHaveValue('2.5000')
      expect(await inputsHolding(page, '0.1234')).toEqual([])

      await purchase.click()
      await purchase.press('Control+a')
      await purchase.pressSequentially('0.12345678')
      await expect(purchase).toHaveValue('0.12345678')
      await purchase.press('Tab')
      await expect(purchase).toHaveValue('0.12345678')
    } finally {
      await apiDelete(s, `/warehouse/product/${product._id}`)
    }
  })

  test('a movement opened from the one it reverts: the form takes nothing and runs nothing until that one has loaded', async ({ page }) => {
    const s: ApiSession = await apiLogin()
    const stamp = Date.now().toString(36)
    const warehouses = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses || []
    const warehouse = warehouses.find((w: any) => w.isDefault && !w.isExternal) || warehouses.find((w: any) => !w.isExternal)
    const { product } = await okJson(await apiPost(s, '/warehouse/product', {
      sku: `E2E-TDL-M-${stamp}`, name: `E2E typing during load movement ${stamp}`, category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 1, sellingPrice: 2, taxRate: 20,
    }))
    const { stockMovement } = await okJson(await apiPost(s, '/warehouse/movement', {
      type: 'receipt', toWarehouseId: warehouse._id, date: new Date().toISOString().slice(0, 10),
      lines: [{ productId: product._id, quantity: 5, unitCost: 1, totalCost: 5 }], totalAmount: 5,
    }))
    const reverted = String(stockMovement._id)
    await okJson(await apiPost(s, `/warehouse/movement/${reverted}/confirm`, {}))
    await okJson(await apiPost(s, `/warehouse/movement/${reverted}/revert`, {}))
    const reversal = String((await apiGet(s, `/warehouse/movement/${reverted}`)).stockMovement.reversedBy)

    await loginForApp(page)
    await page.goto(`/inventory/movements/${reverted}`)
    const link = page.getByTestId('movement-reversed-by').getByRole('link')
    await expect(link).toBeVisible()
    await expectHeld(page)

    // The shell mounts the view afresh for the other movement (#1274): until that one has loaded, the form takes nothing.
    const { seen, release } = await hold(page, (u) => u.pathname.endsWith(`/warehouse/movement/${reversal}`))
    await link.click()
    await seen
    await expect(page).toHaveURL(new RegExp(`/inventory/movements/${reversal}$`))
    await expectWaiting(page)

    release()
    await expectHeld(page)
    await expect(page.getByTestId('movement-reversal-of')).toBeVisible()
  })
})
