import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiDelete, apiGet, apiLogin, apiPost } from './helpers/api'
import { draftBill } from './helpers/bills'
import { closeTillSession, openTillSession, ownCashier, tillCatalog } from './helpers/cash-register'
import { printDialog } from './helpers/form-action-bars'
import { FORMS, articles, keys, open, search } from './helpers/scanner'
import { showEveryLineColumn } from './helpers/line-baseline'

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
    // A form still reading its settings draws its first line again, and the cursor in it is lost.
    await page.waitForLoadState('networkidle')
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

test('a marked price or rate typed as it was before, emptied, or picked from its list is a figure again', async ({ page }) => {
  const api = await apiLogin()
  const customer = await activeContact(api, 'customer')
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const { product } = await (await apiPost(api, '/warehouse/product', { sku: `E2E-BACK-${stamp}`, name: `E2E back ${stamp}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10, purchasePrice: 5, taxRate: 18 })).json()
  const line = { unit: 'pcs', quantity: 1, discount: 0, taxRate: 18 }
  const { invoice } = await (await apiPost(api, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customer.id || customer._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ ...line, productId: product._id, description: product.name, unitPrice: 10 }, { ...line, description: 'free', unitPrice: 12.5 }], subtotal: 22.5, taxTotal: 4.05, total: 26.55,
  })).json()
  await loginForApp(page)
  await showEveryLineColumn(page, ['invoice'])
  await page.goto(`/invoicing/invoices/${invoice.id || invoice._id}/edit`)
  await expect(row(page, 1).getByTestId('price-value')).toHaveText('12.5000', { timeout: 15000 })
  await expect(list(page).locator('input')).toBeEnabled()
  const rate = row(page).getByTestId('tax-rate-combobox')
  const fields = [
    { at: list(page), cell: row(page).getByTestId('price-value'), wrong: '1,,5', was: '10', shows: '10.0000', pick: /10[.,]0/ },
    { at: list(page, 1), cell: row(page, 1).getByTestId('price-value'), wrong: '12,,5', was: '12.5', shows: '12.5000' },
    { at: rate, cell: rate.locator('.v-combobox__selection'), wrong: '2x', was: '18', shows: '18%', pick: /18 ?%/ },
  ]
  for (const { at, cell, wrong, was, shows, pick } of fields) {
    for (const how of ['Tab', 'Enter', 'mouse', 'Backspace', 'emptied', 'list'] as const) {
      if (how === 'list' && !pick) continue
      await at.locator('input').focus()
      await into(page, 'typed', wrong)
      await page.keyboard.press('Tab')
      await expect(cell).toHaveText(wrong)
      await expect(at).toHaveClass(/v-input--error/)
      if (how === 'list') {
        // The list that closed as the field was left is gone first: clicked while it goes, the arrow opens none.
        await expect(page.locator('.v-overlay--active')).toHaveCount(0)
        await page.waitForTimeout(300)
        await at.locator('.v-combobox__menu-icon').click({ force: true })
        await page.locator('.v-overlay--active .v-list-item').filter({ hasText: pick! }).first().click()
      } else {
        await at.locator('input').focus()
        if (how === 'Backspace') await page.keyboard.press('Backspace')
        else if (how === 'emptied') for (const key of ['4', 'Backspace', 'Tab']) await page.keyboard.press(key)
        else {
          await into(page, 'typed', was)
          if (how === 'mouse') await page.locator('.v-app-bar').first().click({ position: { x: 300, y: 5 } })
          else await page.keyboard.press(how)
        }
      }
      await expect.soft(cell, `${wrong}, ${how}`).toHaveText(shows)
      await expect.soft(at, `${wrong}, ${how}`).not.toHaveClass(/v-input--error/)
      await page.keyboard.press('Escape')
      await page.locator('.v-app-bar').first().click({ position: { x: 300, y: 5 } })
    }
  }
  // The same text again is no figure either, and says so.
  for (let i = 0; i < 2; i++) {
    await list(page).locator('input').focus()
    await into(page, 'typed', '1,,5')
    await page.keyboard.press('Tab')
  }
  await expect(fields[0].cell).toHaveText('1,,5')
  await list(page).locator('input').focus()
  await into(page, 'typed', '10')
  const saved = page.waitForRequest((r) => r.method() === 'PUT')
  await page.locator('[data-action="save"]').first().getByRole('button').click()
  expect((await saved).postDataJSON().lines).toMatchObject([{ unitPrice: 10, taxRate: 18 }, { unitPrice: 12.5 }])
  await apiDelete(api, `/warehouse/product/${product._id}`)
})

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

test('the till: a code read over a figure still being typed is its article, and the figure stays; each figure is entered once', async ({ page }) => {
  const { barcodes } = await articles()
  const cashier = await ownCashier('over')
  const till = await openTillSession(cashier.session)
  try {
    await page.addInitScript(() => {
      (window as any).entered = []
      document.addEventListener('change', (e) => { if ((e.target as Element).closest('[data-testid="cart-qty"]')) (window as any).entered.push((e.target as HTMLInputElement).value) }, true)
    })
    const entered = () => page.evaluate(() => (window as any).entered.splice(0) as string[])
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await expect(page.locator('.register-catalog input').first()).toBeFocused({ timeout: 15000 })
    await page.getByTestId('line-columns-button').click()
    await page.getByTestId('line-column-picker').getByTestId('line-column-discount').getByRole('checkbox').click()
    await page.getByTestId('line-column-picker').getByRole('button', { name: /^Close$/ }).click()
    await page.locator('.register-catalog input').first().focus()
    await keys(page, barcodes[0])
    const line = page.getByTestId('cart-line-0')
    const quantity = line.getByTestId('cart-qty').locator('input')
    const discount = line.getByTestId('cart-discount').locator('input')
    await expect(quantity).toHaveValue('1', { timeout: 10000 })

    // Told once, however often the field is left.
    for (const text of ['3', '1 234,5', '2.5']) {
      await quantity.click()
      await into(page, 'typed', text)
      await page.keyboard.press('Tab')
      await quantity.focus()
      await page.keyboard.press('Tab')
      expect.soft((await entered()).length, `„${text}"`).toBe(1)
    }

    for (const [text, value] of [['3', '3'], ['2,5', '2.5'], ['1 234,5', '1234.5']] as const) {
      const other = page.getByTestId('cart-line-1')
      if (await other.count()) await other.getByRole('button', { name: /delete/i }).click()
      await expect(other).toHaveCount(0)
      await quantity.click()
      await into(page, 'typed', text)
      await page.waitForTimeout(300)
      await keys(page, barcodes[1])
      await expect.soft(other.getByTestId('cart-qty').locator('input'), `a code over „${text}"`).toHaveValue('1', { timeout: 5000 })
      await expect.soft(quantity).toHaveValue(value)
      await expect.soft(line).toContainText(`${value} x`)
    }
    await discount.click()
    await into(page, 'typed', '7,5')
    await page.waitForTimeout(300)
    await keys(page, barcodes[2])
    await expect(page.getByTestId('cart-line-2')).toBeVisible({ timeout: 5000 })
    await expect(discount).toHaveValue('7.5')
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

/** „3,5," and a Backspace, key by key: the field goes over to text for the second sign, and back. */
async function corrected(page: Page, field: Locator, sign = ',') {
  await field.click()
  await page.keyboard.press('ControlOrMeta+a')
  for (const key of ['3', sign, '5', sign, 'Backspace']) await page.keyboard.press(key)
}

test('the till sells the quantity and the discount its fields show, whatever was taken back on the way', async ({ page }) => {
  const cashier = await ownCashier('corrected')
  const till = await openTillSession(cashier.session)
  try {
    const product = (await tillCatalog(cashier.session, till.warehouseId)).find((p: any) => (p.stockAvailable ?? 0) >= 4 && p.unitPrice > 0 && p.sku)
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    const catalog = page.locator('.register-catalog input').first()
    await expect(catalog).toBeFocused({ timeout: 15000 })
    await page.getByTestId('line-columns-button').click()
    await page.getByTestId('line-column-picker').getByTestId('line-column-discount').getByRole('checkbox').click()
    await page.getByTestId('line-column-picker').getByRole('button', { name: /^Close$/ }).click()
    await catalog.fill(product.sku)
    await catalog.press('Enter')
    const line = page.getByTestId('cart-line-0')
    const quantity = line.getByTestId('cart-qty').locator('input')
    const discount = line.getByTestId('cart-discount').locator('input')
    for (const field of [quantity, discount]) {
      await corrected(page, field)
      await page.keyboard.press('Enter')
      await expect(field).toHaveValue('3.5')
    }
    await expect(line).toContainText('3.5 x')
    // Typed over the whole of such a text: that figure, not one more digit of the old one.
    await corrected(page, quantity, '.')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('7')
    await expect(quantity).toHaveValue('7')
    await corrected(page, quantity)
    await page.keyboard.press('Enter')

    // Emptied over such a text is emptied: the line stays, at 1.
    await quantity.click()
    await page.keyboard.press('ControlOrMeta+a')
    for (const key of ['4', '8', 'Space', 'Backspace', 'Backspace', 'Backspace', 'Enter']) await page.keyboard.press(key)
    await expect(quantity).toHaveValue('1')
    await corrected(page, quantity)
    await page.keyboard.press('Enter')
    await expect(quantity).toHaveValue('3.5')

    // A figure handed in goes over a text that is none, and its mark with it: the sale is not held up by it.
    await quantity.click()
    await into(page, 'typed', '3,,5')
    await page.keyboard.press('Enter')
    await expect(line.getByTestId('cart-qty')).toHaveClass(/v-input--error/)
    await line.getByRole('button', { name: /increase/i }).click()
    await expect(quantity).toHaveValue('4.5')
    await expect(line.getByTestId('cart-qty')).not.toHaveClass(/v-input--error/)
    await corrected(page, quantity)
    // Straight to the button: leaving the field is what enters it.
    const sold = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/transaction'))
    await page.getByTestId('complete-sale').click()
    expect((await sold).postDataJSON().lines).toMatchObject([{ quantity: 3.5, discount: 3.5 }])
    await expect(line).toHaveCount(0)
  } finally {
    await closeTillSession(till.id, cashier.session)
    await cashier.drop()
  }
})

test('a bill\'s price corrected on the way is the article\'s new buying price too', async ({ page }) => {
  const bill = await draftBill()
  await loginForApp(page)
  await page.goto(`/invoicing/bills/${bill.id}/edit`)
  const price = row(page).getByTestId('price-plain').locator('input')
  await expect(price).toHaveValue('2.7500', { timeout: 15000 })
  const heads = page.locator('.line-table thead th')
  await expect(heads.filter({ hasText: /^Buying Price$/ })).toHaveCount(1)
  const buying = (await heads.allTextContents()).findIndex((h) => h.trim() === 'Buying Price')
  await corrected(page, price)
  await page.keyboard.press('Tab')
  await expect(price).toHaveValue('3.5000')
  await expect(row(page).locator('td').nth(buying).locator('input')).toHaveValue(/^3\.50*$/)
  // Ctrl+S with the cursor still in the price enters it first.
  await price.click()
  await into(page, 'typed', '4,5')
  const saved = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes(bill.id))
  await page.keyboard.press('ControlOrMeta+s')
  expect((await saved).postDataJSON()).toMatchObject({ lines: [{ unitPrice: 4.5 }], productUpdates: [{ purchasePrice: 4.5 }] })
})

test('the Print dialog makes no delivery over a quantity that is no figure, and one with the figure it shows', async ({ page }) => {
  test.setTimeout(90_000)
  const api = await apiLogin()
  const customer = await activeContact(api, 'customer')
  const made = await (await apiPost(api, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customer._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ description: `E2E figures ${Date.now()}`, unit: 'pcs', quantity: 5000, unitPrice: 1, discount: 0, taxRate: 20 }], subtotal: 5000, taxTotal: 1000, total: 6000,
  })).json()
  const id = String(made.invoice._id || made.invoice.id)
  expect((await apiPost(api, `/invoices/${id}/send`, {})).ok).toBe(true)
  const delivered = async () => (await apiGet(api, `/invoices/${id}/deliveries`)).deliveries.map((d: any) => d.lines.map((l: any) => l.quantity)).flat()

  await loginForApp(page)
  await page.goto(`/invoicing/invoices/${id}/edit`, { waitUntil: 'networkidle' })
  await page.getByTestId('print-options').click()
  const dialog = printDialog(page)
  await dialog.getByRole('radio', { name: /excel/i }).check()
  await dialog.getByTestId('print-delivery-create').locator('input').check()
  const lines = dialog.getByTestId('print-delivery-lines-toggle')
  await lines.click()
  const field = dialog.getByTestId('delivery-qty-0')
  const quantity = field.locator('input')
  await expect(quantity).toHaveValue('5000')
  for (const [how, text] of [['typed', '3,,50'], ['typed', '1 23'], ['pasted', '12,50 €'], ['pasted', '3,,50']] as const) {
    await quantity.click()
    await into(page, how, text)
    await page.keyboard.press('Tab')
    await expect(field).toHaveClass(/v-input--error/)
    // Folded away, it still stops the print, and is shown.
    await lines.click()
    await expect(quantity).toBeHidden()
    await dialog.getByTestId('export-confirm').click()
    await expect(said(page).filter({ hasText: text })).toContainText(/1, /)
    await expect(quantity).toBeVisible()
    await expect(quantity).toHaveValue(text)
  }
  await expect(dialog).toBeVisible()
  expect(await delivered()).toEqual([])

  // „All" goes over the text; then a figure, as a line of the document reads it.
  await dialog.getByTestId('delivery-lines-all').click()
  await expect(quantity).toHaveValue('5000')
  await expect(field).not.toHaveClass(/v-input--error/)
  // The delivery held 5000 all along: nothing new comes from „All", and the text goes all the same.
  await quantity.click()
  await into(page, 'pasted', '12,50 €')
  await page.keyboard.press('Tab')
  await expect(quantity).toHaveValue('12,50 €')
  await dialog.getByTestId('delivery-lines-all').click()
  await expect(quantity).toHaveValue('5000')
  await quantity.click()
  await into(page, 'typed', '1.234,50')
  await dialog.getByTestId('export-confirm').click()
  await expect.poll(delivered, { timeout: 30000 }).toEqual([1234.5])
})

test('a dialog over the form answers for its own fields, not for the form\'s', async ({ page }) => {
  await loginForApp(page)
  await page.goto('/invoicing/invoices/new')
  await page.waitForLoadState('networkidle')
  await expect(search(page)).toBeEnabled({ timeout: 15000 })
  await figure(page).click()
  await into(page, 'typed', '3,,50')
  await page.keyboard.press('Tab')
  await expect(row(page).locator('.decimal-field').first()).toHaveClass(/v-input--error/)

  await page.getByTestId('product-new').first().click()
  const dialog = page.getByTestId('new-product-dialog')
  const name = `E2E figures ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  await dialog.getByTestId('product-name').locator('input').fill(name)
  await dialog.getByTestId('new-product-tab-pricing').click()
  const buying = dialog.getByTestId('base-purchase-price')
  await buying.locator('input').click()
  await into(page, 'typed', '4,,5')
  await dialog.getByTestId('new-product-create').click()
  await expect(said(page)).toContainText('4,,5')
  await expect(buying.locator('input')).toBeFocused()
  await into(page, 'typed', '4,5')
  await dialog.getByTestId('new-product-create').click()
  await expect(dialog).toBeHidden()
  const api = await apiLogin()
  const product = (await apiGet(api, `/warehouse/product?search=${encodeURIComponent(name)}&size=5`)).products.find((p: any) => p.name === name)
  expect(product).toMatchObject({ purchasePrice: 4.5 })
  await apiDelete(api, `/warehouse/product/${product._id || product.id}`)
})
