import { test, expect } from '@playwright/test'
// Relative: Playwright runs specs under Node, which does not resolve the workspace's `config`.
import { computePosTotals } from '../../config/src/pos-totals'
import { apiGet, apiLogin } from './helpers/api'
import { closeTillSession, openTillSession, ownCashier, tillCatalog, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * Owner, 2026-12-13: the till takes a line discount as an invoice does. The cog on its cart opens the cash sale's line
 * columns (one choice per person); their Discount, off by default, puts a discount field on each line, and the totals
 * show „Discount Total". The sale it rings up carries each line's discount. The scanner's flow is the till's own: the
 * search keeps the cursor, and the discount field takes it only when clicked.
 *
 * A cashier of its own per test: the session is what the terminal shows, and the seed's is shared.
 */
let cashier: OwnCashier
let till = { id: '', warehouseId: '' }

test.describe('A line discount at the till', () => {
  test.beforeEach(async ({ page }) => {
    cashier = await ownCashier('discount')
    till = await openTillSession(cashier.session)
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
  })

  test.afterEach(async () => {
    await closeTillSession(till.id, cashier.session)
    await cashier.drop()
  })

  test('the Discount column turns on, a line takes 10 %, Discount Total shows, and the sale carries it', async ({ page }) => {
    const product = (await tillCatalog(cashier.session, till.warehouseId))
      .find((p: any) => (p.stockAvailable ?? 0) >= 1 && p.unitPrice > 0 && p.sku)
    expect(product, 'a product with stock and a code at the till\'s warehouse: is the DB seeded?').toBeTruthy()
    const search = page.getByRole('textbox', { name: /Search Products/i })
    await expect(search).toBeFocused({ timeout: 15000 })

    // Off by default: the lines have no discount field and the totals no Discount Total.
    await page.getByTestId('line-columns-button').click()
    const picker = page.getByTestId('line-column-picker')
    const discountColumn = picker.getByTestId('line-column-discount').getByRole('checkbox')
    await expect(discountColumn).not.toBeChecked()
    await discountColumn.click()
    await expect(discountColumn).toBeChecked()
    await picker.getByRole('button', { name: /^Close$/ }).click()
    await expect(picker).toBeHidden()
    await expect(page.getByTestId('register-discount')).toBeVisible()

    // A scan with the column on: the article goes in, the cursor stays in the search.
    await search.click()
    await search.fill(product.sku)
    await search.press('Enter')
    const line = page.getByTestId('cart-line-0')
    await expect(line).toBeVisible({ timeout: 10000 })
    await expect(search).toBeFocused()
    const field = line.getByTestId('cart-discount').locator('input')
    await expect(field).toBeVisible()
    await expect(field).not.toBeFocused()

    // Clicked, typed, Enter: the discount is the line's, and the cursor is back in the search for the next scan.
    await field.click()
    await field.fill('10')
    await field.press('Enter')
    await expect(search).toBeFocused()
    // The till's own totals function, the one the server checks the sale with.
    const { discountTotal, total } = computePosTotals([{ quantity: 1, unitPrice: product.unitPrice, taxRate: product.taxRate || 0, discount: 10 }])
    const expected = { discountTotal, total }
    expect(discountTotal).toBeGreaterThan(0)
    await expect(page.getByTestId('register-discount')).not.toHaveText(/-\D*0[.,]00\D*$/)

    // The sale carries it, and stores it.
    const posted = page.waitForRequest((r) => r.url().includes('/transaction') && r.method() === 'POST')
    const answered = page.waitForResponse((r) => r.url().includes('/transaction') && r.request().method() === 'POST')
    await page.getByTestId('complete-sale').click()
    const body = (await posted).postDataJSON()
    expect(body.lines.map((l: any) => l.discount)).toEqual([10])
    expect({ discountTotal: body.discountTotal, total: body.total }).toEqual(expected)
    const answer = await (await answered).json()
    await expect(page.getByTestId('last-sale-number')).toBeVisible({ timeout: 15000 })
    const doc = await apiGet(await apiLogin(), `/cash-register/documents/${answer.transaction.id || answer.transaction._id}`)
    expect(doc.lines.map((l: any) => l.discount)).toEqual([10])
    expect({ discountTotal: doc.row.discountTotal, total: doc.row.total }).toEqual(expected)

    // The choice is the person's: the column is still on after a reload.
    await page.reload()
    await page.getByTestId('line-columns-button').click()
    await expect(page.getByTestId('line-column-picker').getByTestId('line-column-discount').getByRole('checkbox')).toBeChecked()
  })
})
