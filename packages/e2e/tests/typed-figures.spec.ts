import { test, expect, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier, tillCatalog } from './helpers/cash-register'
import { FORMS, open, search } from './helpers/scanner'

/**
 * #1882: a price typed as „1 234,50" was dropped and the old one kept, and „1.234,50" was 1.2345, both with no word. One
 * reader for every field: both signs, or a space or an apostrophe between thousands, are read; „1.234" stays 1.234; a
 * text that is no figure stays, is marked, and the form is not saved with it.
 */

const row = (page: Page, i = 0) => page.locator('.line-table tbody tr').nth(i)
const figure = (page: Page, i = 0) => row(page, i).locator('.decimal-field input').first()
const list = (page: Page, i = 0) => row(page, i).getByTestId('price-combobox')
const said = (page: Page) => page.locator('.v-snackbar').filter({ hasText: /\d/ })

const READ: [string, number][] = [
  ['1234,50', 1234.5], ['1234.50', 1234.5], ['1 234,50', 1234.5], ['1.234,50', 1234.5], ['1,234.50', 1234.5], ["1'234.50", 1234.5],
  ['1 234', 1234], ['1.234.567,5', 1234567.5], ['1.234', 1.234], ['1,234', 1.234], ['12,', 12], [',5', 0.5],
]

async function into(page: Page, how: 'typed' | 'pasted', text: string) {
  await page.keyboard.press('ControlOrMeta+a')
  if (how === 'typed') return page.keyboard.type(text)
  await page.evaluate((t) => navigator.clipboard.writeText(t), text)
  await page.keyboard.press('ControlOrMeta+v')
}

/** An invoice of one line, quantity 1, price 10, in the edit form; the body of its next save. */
async function draft(page: Page) {
  const api = await apiLogin()
  const customer = await activeContact(api, 'customer')
  const res = await apiPost(api, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customer.id || customer._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ description: `E2E figures ${Date.now()}`, unit: 'pcs', quantity: 1, unitPrice: 10, discount: 0, taxRate: 20 }], subtotal: 10, taxTotal: 2, total: 12,
  })
  expect(res.ok, `draft → ${res.status}`).toBe(true)
  const made = (await res.json()).invoice
  const id = String(made.id || made._id)
  await loginForApp(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  // The form takes no key until it holds its record, and `focus()` does not wait for that.
  await expect(row(page).getByTestId('price-value')).toHaveText('10.0000', { timeout: 15000 })
  await expect(list(page).locator('input')).toBeEnabled()
  const stored = async () => ((await apiGet(api, `/invoices/${id}`)).invoice.lines[0]) as { quantity: number; unitPrice: number }
  return { id, stored }
}

test.use({ permissions: ['clipboard-read', 'clipboard-write'] })

for (const how of ['typed', 'pasted'] as const) {
  test(`a figure with its thousands apart is read, ${how}`, async ({ page }) => {
    await open(page, FORMS.find((f) => f.name === 'bill')!)
    for (const [text, value] of READ) {
      await figure(page).click()
      await into(page, how, text)
      await page.keyboard.press('Tab')
      expect.soft(Number(await figure(page).inputValue()), `a quantity „${text}"`).toBe(value)
    }
    await page.goto('/invoicing/invoices/new')
    await expect(list(page)).toBeVisible({ timeout: 15000 })
    for (const [text, value] of READ) {
      await list(page).locator('input').focus()
      await into(page, 'typed', '7')
      await page.keyboard.press('Tab')
      await list(page).locator('input').focus()
      await into(page, how, text)
      await page.keyboard.press('Tab')
      expect.soft(Number(await row(page).getByTestId('price-value').textContent()), `a price of the list „${text}"`).toBe(value)
    }
  })

  test(`a text that is no figure stays, is marked, and is not saved, ${how}`, async ({ page }) => {
    const { id, stored } = await draft(page)
    let puts = 0
    page.on('request', (r) => { if (r.method() === 'PUT' && r.url().includes(id)) puts++ })
    await page.getByTestId('document-notes').locator('textarea').first().fill('E2E: a change to save')

    await list(page).locator('input').focus()
    await into(page, how, '12.50лв')
    await page.keyboard.press('Tab')
    await expect(row(page).getByTestId('price-value')).toHaveText('12.50лв')
    await expect(list(page)).toHaveClass(/v-input--error/)
    await page.keyboard.press('ControlOrMeta+s')
    await expect(said(page)).toContainText(/1, .*12\.50лв/)
    await list(page).locator('input').focus()
    await into(page, 'typed', '12,50')
    await page.keyboard.press('Tab')
    await expect(row(page).getByTestId('price-value')).toHaveText('12.5000')
    await expect(list(page)).not.toHaveClass(/v-input--error/)

    for (const text of ['3,,50', '1.234.567', '1 23']) {
      await figure(page).click()
      await into(page, how, text)
      await page.keyboard.press('Tab')
      await expect.soft(figure(page)).toHaveValue(text)
      await expect.soft(row(page).locator('.decimal-field').first()).toHaveClass(/v-input--error/)
    }
    await page.locator('[data-action="save"]').first().getByRole('button').click()
    await expect(said(page)).toContainText('1 23')
    await expect(figure(page)).toBeFocused()
    expect(puts).toBe(0)
    expect(await stored()).toMatchObject({ quantity: 1, unitPrice: 10 })

    await into(page, 'typed', '3,50')
    await page.keyboard.press('Tab')
    await expect(figure(page)).toHaveValue('3.5')
    await page.locator('[data-action="save"]').first().getByRole('button').click()
    await expect.poll(stored).toMatchObject({ quantity: 3.5, unitPrice: 12.5 })
  })
}

test('Ctrl+S with the cursor still in the field saves the figure typed', async ({ page }) => {
  const { stored } = await draft(page)
  await list(page).locator('input').focus()
  await page.keyboard.type('1 234,50')
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(stored).toMatchObject({ quantity: 1, unitPrice: 1234.5 })
})

test('the till takes „1 234,5" as the quantity, and sells nothing over a text that is no figure', async ({ page }) => {
  const cashier = await ownCashier('figures')
  const till = await openTillSession(cashier.session)
  try {
    const product = (await tillCatalog(cashier.session, till.warehouseId)).find((p: any) => (p.stockAvailable ?? 0) >= 1 && p.unitPrice > 0 && p.sku)
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    const catalog = page.locator('.register-catalog input').first()
    await expect(catalog).toBeFocused({ timeout: 15000 })
    await catalog.fill(product.sku)
    await catalog.press('Enter')
    const quantity = page.getByTestId('cart-qty').locator('input')
    await expect(quantity).toHaveValue('1', { timeout: 10000 })
    await quantity.click()
    await into(page, 'typed', '1 234,5')
    await page.keyboard.press('Enter')
    await expect(quantity).toHaveValue('1234.5')
    await quantity.click()
    await into(page, 'typed', '3,,5')
    await page.keyboard.press('Enter')
    await expect(quantity).toHaveValue('3,,5')
    await expect(page.getByTestId('cart-qty')).toHaveClass(/v-input--error/)
    let sales = 0
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/transaction')) sales++ })
    await page.getByTestId('complete-sale').click()
    await expect(said(page)).toContainText('3,,5')
    await expect(quantity).toBeFocused()
    expect(sales).toBe(0)
    await into(page, 'typed', '1')
    await page.keyboard.press('Enter')
    await expect(quantity).toHaveValue('1')
    await expect(page.getByTestId('cart-qty')).not.toHaveClass(/v-input--error/)
  } finally {
    await closeTillSession(till.id, cashier.session)
    await cashier.drop()
  }
})

test('a plain number field, as a payment\'s amount is, reads „1.234,50" as it is typed and pasted', async ({ page }) => {
  await loginForApp(page)
  await page.goto('/invoicing/invoices/new')
  await expect(search(page)).toBeEnabled({ timeout: 15000 })
  // Any number field that is no DecimalField, on a page of the app.
  await page.evaluate(() => { const i = document.createElement('input'); i.type = 'number'; i.step = 'any'; i.id = 'plain'; document.body.prepend(i) })
  const plain = page.locator('#plain')
  for (const how of ['typed', 'pasted'] as const) {
    // A second point the browser drops there, as it always did: a million with a comma behind it is a DecimalField's.
    for (const [text, value] of READ.filter(([t]) => how === 'pasted' || t !== '1.234.567,5')) {
      await plain.focus()
      await into(page, how, text)
      expect.soft(Number(await plain.inputValue()), `„${text}" ${how}`).toBe(value)
    }
  }
})
