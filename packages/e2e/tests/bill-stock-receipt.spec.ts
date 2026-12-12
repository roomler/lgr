import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { loginForApp } from './helpers/login'
import { apiLogin, apiPost } from './helpers/api'
import { okJson, receivedBill, stockMovementPrintsAsked as printsAsked } from './helpers/bills'
import { rowAction, rowOf } from './helpers/row-actions'
import { openSelect } from './helpers/vuetify'

/**
 * A supplier bill that booked goods prints the stock movements it booked (`?doc=stock_receipt`), each the movement's own
 * document, from „Print Stock Movement" beside Print and on its row in the bills list; a bill that booked nothing offers
 * none. Owner, 2026-12-10: ONE print of a movement, the same on a movement and on the bill that booked it.
 *
 * The button asks which prices the sheet shows before it prints anything: „Цена на едро" until the person chooses, and
 * their last choice after that, on any bill or movement. One price is asked as `&priceLevel=`, several, added and sorted
 * in the dialog, as `&priceLevels=` in that order, and none (every row removed) as `&priceLevels=` with nothing in it:
 * the sheet without prices. The server names the file: the movement's number when the bill booked one.
 */

test('a received bill prints its stock movement at the price chosen, and remembers the answer', async ({ page }) => {
  const bill = await receivedBill()
  const another = await receivedBill()
  expect(bill.movements).toHaveLength(1)
  expect(another.movements).toHaveLength(1)
  await loginForApp(page)
  const asked = printsAsked(page)

  await page.goto(`/invoicing/bills/${bill.id}/edit`)
  const print = page.getByTestId('print-stock-receipt')
  await expect(print).toBeVisible({ timeout: 15000 })
  // Its name, whether the bar shows its label or gave it up for the icon (a narrow bar).
  await expect(print).toHaveAccessibleName(/Print Stock Movement/)

  // The click asks; it prints nothing yet. A person who never chose starts on „Цена на едро".
  await print.click()
  const dialog = page.getByTestId('stock-receipt-dialog')
  const chosen = dialog.locator('.v-select__selection-text')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Print Stock Movement')
  await expect(chosen).toHaveText('Цена на едро')

  // What it offers: the selling price, every slot under the name a person reads, the booked price last.
  await openSelect(dialog, /price to print/i)
  const options = page.getByRole('option')
  await expect(options).toHaveText([
    'Selling Price', 'Trade-discount price', 'Цена на едро',
    ...Array.from({ length: 11 }, (_, n) => `Цена ${n}`),
    'Booked price (as on the receipt)',
  ])
  await page.getByRole('option', { name: 'Цена на едро', exact: true }).click()

  // Cancel: nothing is printed, and nothing is remembered.
  await page.getByTestId('stock-receipt-cancel').click()
  await expect(dialog).toBeHidden()
  expect(asked).toEqual([])

  // Another level, printed: the movement's document comes down under its number, the dialog closes.
  await print.click()
  await expect(chosen).toHaveText('Цена на едро')
  await openSelect(dialog, /price to print/i)
  await page.getByRole('option', { name: 'Selling Price', exact: true }).click()
  await expect(chosen).toHaveText('Selling Price')
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.getByTestId('stock-receipt-confirm').click()])
  expect(download.suggestedFilename()).toBe(`${bill.movements[0].number}.pdf`)
  const bytes = readFileSync((await download.path())!)
  expect(bytes.subarray(0, 4).toString()).toBe('%PDF')
  await expect(dialog).toBeHidden()
  expect(asked).toEqual([{ priceLevel: 'selling', priceLevels: null }])

  // On ANOTHER bill the dialog opens on the level printed last, and prints it.
  await page.goto(`/invoicing/bills/${another.id}/edit`)
  await expect(page.getByTestId('print-stock-receipt')).toBeVisible({ timeout: 15000 })
  await page.getByTestId('print-stock-receipt').click()
  await expect(dialog).toBeVisible()
  await expect(chosen).toHaveText('Selling Price')
  const [second] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.getByTestId('stock-receipt-confirm').click()])
  expect(second.suggestedFilename()).toBe(`${another.movements[0].number}.pdf`)
  await expect(dialog).toBeHidden()
  expect(asked).toEqual([{ priceLevel: 'selling', priceLevels: null }, { priceLevel: 'selling', priceLevels: null }])
})

test('several prices: added, sorted, printed one column each in that order; none at all, and remembered', async ({ page }) => {
  const bill = await receivedBill()
  const file = `${bill.movements[0].number}.pdf`
  await loginForApp(page)
  const asked = printsAsked(page)

  await page.goto(`/invoicing/bills/${bill.id}/edit`)
  const print = page.getByTestId('print-stock-receipt')
  await expect(print).toBeVisible({ timeout: 15000 })
  await print.click()
  const dialog = page.getByTestId('stock-receipt-dialog')
  const chosen = dialog.locator('.v-select__selection-text')
  const confirm = page.getByTestId('stock-receipt-confirm')
  const noPrices = dialog.getByTestId('stock-receipt-no-prices')
  await expect(chosen).toHaveText(['Цена на едро'])
  await expect(noPrices).toHaveCount(0)

  // „Add a price": a second row, empty until chosen, and „Печат" waits for it. Of two rows each is the column it prints.
  await dialog.getByTestId('stock-receipt-add-price').click()
  await expect(dialog.getByTestId('stock-receipt-price-row')).toHaveCount(2)
  await expect(confirm).toBeDisabled()
  // It offers every level but the one the first column has.
  await openSelect(dialog, /column 2/i)
  await expect(page.getByRole('option')).toHaveText([
    'Selling Price', 'Trade-discount price',
    ...Array.from({ length: 11 }, (_, n) => `Цена ${n}`),
    'Booked price (as on the receipt)',
  ])
  await page.getByRole('option', { name: 'Selling Price', exact: true }).click()
  await expect(chosen).toHaveText(['Цена на едро', 'Selling Price'])

  // Moved up, the selling price prints first.
  await dialog.getByTestId('stock-receipt-price-up-2').click()
  await expect(chosen).toHaveText(['Selling Price', 'Цена на едро'])
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), confirm.click()])
  expect(download.suggestedFilename()).toBe(file)
  expect(readFileSync((await download.path())!).subarray(0, 4).toString()).toBe('%PDF')
  await expect(dialog).toBeHidden()
  expect(asked).toEqual([{ priceLevel: null, priceLevels: 'selling,Цена на едро' }])

  // The next print opens on the same columns in the same order. With one removed it is one price again, under the
  // label it always had, and the request is the one it always was.
  await print.click()
  await expect(chosen).toHaveText(['Selling Price', 'Цена на едро'])
  await dialog.getByTestId('stock-receipt-price-remove-1').click()
  await expect(chosen).toHaveText(['Цена на едро'])
  await expect(dialog.getByRole('combobox', { name: /price to print/i })).toHaveCount(1)
  const [second] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), confirm.click()])
  expect(second.suggestedFilename()).toBe(file)
  expect(asked.at(-1)).toEqual({ priceLevel: 'Цена на едро', priceLevels: null })

  // The last row removed too: the sheet without prices, said in the dialog, and „Печат" prints it.
  await print.click()
  await dialog.getByTestId('stock-receipt-price-remove-1').click()
  await expect(dialog.getByTestId('stock-receipt-price-row')).toHaveCount(0)
  await expect(noPrices).toHaveText('No price columns: the stock movement prints without prices.')
  await expect(confirm).toBeEnabled()
  const [third] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), confirm.click()])
  expect(third.suggestedFilename()).toBe(file)
  await expect(dialog).toBeHidden()
  expect(asked.at(-1)).toEqual({ priceLevel: null, priceLevels: '' })

  // Remembered: the next print opens on none, and a price is one „Add a price" away.
  await print.click()
  await expect(noPrices).toBeVisible()
  await expect(dialog.getByTestId('stock-receipt-price-row')).toHaveCount(0)
  await dialog.getByTestId('stock-receipt-add-price').click()
  await expect(dialog.getByTestId('stock-receipt-price-row')).toHaveCount(1)
  await expect(noPrices).toHaveCount(0)
  await expect(confirm).toBeDisabled()
  await page.getByTestId('stock-receipt-cancel').click()
  await expect(dialog).toBeHidden()
  expect(asked).toHaveLength(3)
})

test('the bills list prints a row\'s stock movement through the bill, as its page does', async ({ page }) => {
  const bill = await receivedBill()
  await loginForApp(page)
  const asked = printsAsked(page)

  await page.goto(`/invoicing/bills?q=${encodeURIComponent(bill.number)}`)
  const row = rowOf(page, bill.number)
  await expect(row).toBeVisible({ timeout: 15000 })
  const item = await rowAction(row, 'stock-receipt')
  await expect(item).toHaveText('Print Stock Movement')
  await item.click()
  const dialog = page.getByTestId('stock-receipt-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Print Stock Movement')
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.getByTestId('stock-receipt-confirm').click()])
  expect(download.suggestedFilename()).toBe(`${bill.movements[0].number}.pdf`)
  await expect(dialog).toBeHidden()
  expect(asked).toHaveLength(1)
})

test('a bill that booked nothing offers no „Print Stock Movement"', async ({ page }) => {
  const bill = await receivedBill()
  await loginForApp(page)

  // A draft that booked nothing yet: no stock movement to print.
  const s = await apiLogin()
  const { supplier, warehouse, product } = bill.refs
  const draft = (await okJson(await apiPost(s, '/invoices', {
    type: 'invoice', direction: 'incoming', contactId: supplier._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ productId: product._id, warehouseId: warehouse._id, description: product.name, quantity: 1, unit: 'pcs', unitPrice: 2.75, taxRate: 20 }],
    subtotal: 2.75, total: 3.3,
  }))).invoice
  await page.goto(`/invoicing/bills/${draft.id || draft._id}/edit`)
  await expect(page.getByTestId('print-now')).toBeVisible({ timeout: 15000 })
  await expect(page.getByTestId('print-stock-receipt')).toHaveCount(0)
})
