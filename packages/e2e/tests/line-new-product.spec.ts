import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, type ApiSession } from './helpers/api'
import { closeTillSession, openTillSession } from './helpers/cash-register'

/**
 * „Нов продукт" beside the product search of a document line (owner, 2026-12-14).
 *
 * Every document with a product line (the sales invoice, the bill, the proforma, the supplier and the customer order,
 * the reservation, the till of a cash sale) has a New Product button next to the line's search icon (Details), so an
 * article the catalog does not have is made without typing a name first. It opens the Products page's own form: the
 * Edit, Price and Settings tabs with every field of them, the price tiers among them. The article made goes on the line
 * it was asked from; what was typed on the line is its name.
 *
 * The articles of this spec carry a stamp of their own and are deactivated after it (off the pickers and the till).
 */

test.use({ viewport: { width: 1366, height: 1000 } })

let session: ApiSession
const made: string[] = []

test.beforeAll(async () => { session = await apiLogin() })
test.afterAll(async () => {
  for (const id of made) await apiDelete(session, `/warehouse/product/${id}`)
})

const stamp = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
const dialog = (page: Page) => page.getByTestId('new-product-dialog')

/** The article the dialog made, by its name; kept for the clean-up. */
async function madeNamed(name: string): Promise<any> {
  const { products } = await apiGet(session, `/warehouse/product?search=${encodeURIComponent(name)}&size=5`)
  const product = (products || []).find((p: any) => p.name === name)
  expect(product, `the article „${name}" was made`).toBeTruthy()
  made.push(String(product._id ?? product.id))
  return product
}

/** The button is in the search icon's row, right after it. */
async function besideDetails(details: Locator, button: Locator) {
  const [a, b] = [await details.boundingBox(), await button.boundingBox()]
  expect(a && b, 'both are drawn').toBeTruthy()
  expect(Math.abs((a!.y + a!.height / 2) - (b!.y + b!.height / 2)), 'the same row').toBeLessThan(4)
  const gap = b!.x - (a!.x + a!.width)
  expect(gap, 'right after the search icon').toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThan(16)
}

/** The dialog's three tabs, the Products page's, each showing its own fields. */
async function seesTheProductForm(page: Page) {
  const d = dialog(page)
  await expect(d.getByTestId('new-product-tab-edit')).toHaveText(/Edit/)
  await expect(d.getByTestId('new-product-tab-pricing')).toHaveText(/Pric/)
  await expect(d.getByTestId('new-product-tab-settings')).toHaveText(/Settings/)
  // Edit: the identity of the article, with the server's next SKU offered.
  for (const label of ['SKU', 'Name', 'Category', 'Unit', 'Tariff Code', 'Code', 'Barcode']) {
    await expect(d.getByLabel(label, { exact: true }).first(), `Edit tab: ${label}`).toBeVisible()
  }
  // Price: the base prices and the tier table.
  await d.getByTestId('new-product-tab-pricing').click()
  await expect(d.getByTestId('base-purchase-price')).toBeVisible()
  await expect(d.getByTestId('base-selling-price')).toBeVisible()
  await expect(d.getByTestId('tier-row').first()).toBeVisible()
  // Settings: the inventory settings.
  await d.getByTestId('new-product-tab-settings').click()
  await expect(d.getByText(/Track inventory/i).first()).toBeVisible()
  await d.getByTestId('new-product-tab-edit').click()
}

const SCREENS = [
  { name: 'sales invoice', path: '/invoicing/invoices/new' },
  { name: 'bill', path: '/invoicing/bills/new' },
  { name: 'proforma', path: '/invoicing/proforma/new' },
  { name: 'supplier order', path: '/invoicing/orders/new' },
  { name: 'customer order', path: '/invoicing/internal-orders/new' },
] as const

for (const screen of SCREENS) {
  test(`${screen.name}: New product beside the line's search makes the article, in the product form, onto the line`, async ({ page }) => {
    await loginForApp(page)
    await page.goto(screen.path)
    const details = page.getByTestId('product-details').first()
    await expect(details).toBeVisible({ timeout: 15000 })
    const button = page.getByTestId('product-new').first()
    await expect(button).toBeVisible()
    await besideDetails(details, button)

    // Nothing typed: the dialog opens all the same, with an empty name.
    await button.click()
    await expect(dialog(page)).toBeVisible()
    await expect(dialog(page).getByTestId('product-name').locator('input')).toHaveValue('')
    await seesTheProductForm(page)
    await dialog(page).getByTestId('new-product-cancel').click()
    await expect(dialog(page)).toBeHidden()

    // What was typed on the line is the article's name; the prices are on the Price tab, the caret in the first.
    const name = `E2E line article ${stamp()}`
    const input = page.locator('[data-testid="product-field"]').first().locator('input').first()
    await input.click()
    await input.fill(name)
    await button.click()
    await expect(dialog(page)).toBeVisible()
    await expect(dialog(page).getByTestId('product-name').locator('input')).toHaveValue(name)
    await dialog(page).getByTestId('new-product-tab-pricing').click()
    const purchase = dialog(page).getByTestId('base-purchase-price').locator('input')
    await expect(purchase).toBeFocused()
    // The caret went in scrolling nothing: a focus during the pane's slide left its window 12 px sideways, the pane's
    // first letters cut off.
    await page.waitForTimeout(500)
    expect(await dialog(page).locator('.v-window').first().evaluate((w) => w.scrollLeft)).toBe(0)
    await purchase.fill('3.25')
    await dialog(page).getByTestId('base-selling-price').locator('input').fill('5.5')
    await dialog(page).getByTestId('new-product-create').click()
    await expect(dialog(page)).toBeHidden({ timeout: 10000 })

    const product = await madeNamed(name)
    expect([product.purchasePrice, product.sellingPrice, product.category]).toEqual([3.25, 5.5, 'Общи'])
    // On the line it was asked from.
    await expect.poll(async () => page.locator('[data-testid="product-field"]').first().evaluate((el) =>
      `${(el.querySelector('input') as HTMLInputElement | null)?.value || ''} ${el.querySelector('.v-chip')?.textContent || ''}`), { timeout: 10000 })
      .toContain(name)
  })
}

test('reservation: New product beside the article field makes the article and holds it in the field', async ({ page }) => {
  await loginForApp(page)
  await page.goto('/invoicing/reservations?new=1')
  const create = page.getByTestId('reservation-create')
  await expect(create).toBeVisible({ timeout: 15000 })
  const button = create.getByTestId('product-new')
  await expect(button).toBeVisible()

  const name = `E2E reserved article ${stamp()}`
  await create.getByRole('combobox', { name: 'Product' }).fill(name)
  await button.click()
  await expect(dialog(page)).toBeVisible()
  await expect(dialog(page).getByTestId('product-name').locator('input')).toHaveValue(name)
  await dialog(page).getByTestId('new-product-create').click()
  await expect(dialog(page)).toBeHidden({ timeout: 10000 })
  await madeNamed(name)
  await expect(create.getByText(name).first()).toBeVisible()
})

test('till (cash sale): New product beside Details makes the article and puts it in the cart', async ({ page }) => {
  // The admin's own till: only a role that may create articles sees the button (`products.create`).
  const till = await openTillSession(session)
  try {
    await loginForApp(page)
    await page.goto('/invoicing/cash-sales/new')
    const details = page.getByTestId('product-details').first()
    await expect(details).toBeVisible({ timeout: 15000 })
    const button = page.getByTestId('product-new').first()
    await expect(button).toBeVisible()
    await besideDetails(details, button)

    const name = `E2E till article ${stamp()}`
    await page.getByRole('textbox', { name: /Search products/i }).fill(name)
    await button.click()
    await expect(dialog(page)).toBeVisible()
    await expect(dialog(page).getByTestId('product-name').locator('input')).toHaveValue(name)
    await dialog(page).getByTestId('new-product-tab-pricing').click()
    await dialog(page).getByTestId('base-selling-price').locator('input').fill('2.4')
    await dialog(page).getByTestId('new-product-create').click()
    await expect(dialog(page)).toBeHidden({ timeout: 10000 })
    await madeNamed(name)
    // In the cart, at the price it was made with.
    await expect(page.getByText(name).first()).toBeVisible({ timeout: 10000 })
  } finally {
    await closeTillSession(till.id, session)
  }
})
