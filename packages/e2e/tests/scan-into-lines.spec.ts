import { test, expect } from '@playwright/test'
import { FORMS, articles, keys, lines, open } from './helpers/scanner'

/**
 * FR-33.21 (#1833): a scanner on a form's lines. A pick leaves the cursor in its line's quantity, and the next code read
 * was typed there: the quantity became 3 800 123 456 789, and nothing was said. Two codes read with no pause ran together
 * in the search, and neither was taken. Each code gives its line now, a field it ran into has its figure back, and a code
 * that names no article is said until the message is closed.
 */

for (const form of FORMS) {
  test(`${form.name}: each code read gives its line, with no pause and into a quantity; one that names nothing is said`, async ({ page }) => {
    const { names, barcodes, skus } = await articles()
    await open(page, form)
    const line = (i: number) => `${names[i]} × ${form.quantity}`

    // Two with no pause between them, the second while the first is looked up.
    await keys(page, barcodes[0])
    await keys(page, skus[1])
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([line(0), line(1)])
    // The cursor follows to the last one's quantity, and the next code is read there: with Enter, then with none.
    const quantity = page.locator('tbody tr').filter({ hasText: names[1] }).locator('input[type="number"]').first()
    await expect(quantity).toBeFocused()
    await keys(page, barcodes[2])
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([line(0), line(1), line(2)])
    await expect(page.locator('tbody tr').filter({ hasText: names[2] }).locator('input[type="number"]').first()).toBeFocused()
    await keys(page, barcodes[3], 8, false)
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([line(0), line(1), line(2), line(3)])
    await expect(page.getByTestId('scan-missed')).toHaveCount(0)

    // No such article: the quantity has its figure back, and the message stays.
    await expect(page.locator('tbody tr').filter({ hasText: names[3] }).locator('input[type="number"]').first()).toBeFocused()
    await keys(page, '2999999999999')
    await expect(page.getByTestId('scan-missed')).toContainText('2999999999999')
    expect(await lines(page)).toEqual([line(0), line(1), line(2), line(3)])
    await page.getByTestId('scan-missed').locator('.v-alert__close button').click()
    await expect(page.getByTestId('scan-missed')).toHaveCount(0)
  })
}

test('a code read with the cursor in no field gives its line, and its Enter clicks no button', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, FORMS.find((f) => f.name === 'invoice')!)
  await page.getByRole('button', { name: /add line/i }).click()
  await expect(page.locator('.line-table tbody tr')).toHaveCount(2)
  await keys(page, barcodes[0])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 1`])
  await expect(page.locator('.line-table tbody tr').nth(1).locator('input[type="number"]').first()).toBeFocused()
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await keys(page, barcodes[1])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 1`, `${names[1]} × 1`])
  await expect(page.locator('.line-table tbody tr')).toHaveCount(4)
})

test('a person is left alone: a quantity and a price typed fast, a pasted code', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, FORMS.find((f) => f.name === 'bill')!)
  await keys(page, barcodes[0])
  const row = page.locator('.line-table tbody tr').first()
  await expect(row.locator('input[type="number"]').first()).toBeFocused()

  // „1200" and Enter at 40 ms a key: a quantity, and Enter goes to the next line as ever.
  await keys(page, '1200', 40)
  await expect(row.locator('input[type="number"]').first()).toHaveValue('1200')
  await expect(page.locator('.line-table tbody tr').nth(1).locator('input[type="number"]').first()).toBeFocused()
  // A price with a decimal comma, nine characters of it.
  const price = row.getByTestId('price-plain').locator('input')
  await price.click()
  await price.press('Control+a')
  await keys(page, '1234,5678', 40)
  await expect(price).toHaveValue('1234.5678')
  await expect(row.locator('input[type="number"]').first()).toHaveValue('1200')

  // Pasted, then Enter: the first hit of the search, as before.
  const second = page.locator('.line-table tbody tr').nth(1).locator('[data-testid="product-field"] input')
  await second.click()
  await page.evaluate((code) => document.execCommand('insertText', false, code), barcodes[1])
  await page.keyboard.press('Enter')
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 1200`, `${names[1]} × 1`])
})

test('a code read into a typed quantity and into a price leaves both as they were, and the price not pinned', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, FORMS.find((f) => f.name === 'customer order')!)
  await keys(page, barcodes[0])
  const row = page.locator('tr[data-kind="line"]').first()
  const quantity = row.locator('[data-col="qty"] input')
  const price = row.getByTestId('order-line-price').locator('input')
  await expect(quantity).toBeFocused()
  await keys(page, '5', 40, false)
  await page.waitForTimeout(500)
  await keys(page, barcodes[1])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 5`, `${names[1]} × 1`])

  const button = row.locator('.order-tree__num-group .v-btn').first()
  expect(await button.getAttribute('data-pinned')).toBeNull()
  const shown = await price.inputValue()
  await price.click()
  await keys(page, barcodes[2])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 5`, `${names[1]} × 1`, `${names[2]} × 1`])
  expect(Number(await price.inputValue())).toBe(Number(shown))
  // A price that is typed is the order's own (#695): the code's figures were not.
  expect(await button.getAttribute('data-pinned')).toBeNull()
})
