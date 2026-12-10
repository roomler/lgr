import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiLogin, apiPost } from './helpers/api'
import { draftDocument } from './helpers/draft-document'
import { printDialog } from './helpers/form-action-bars'

/**
 * Owner, 2026-12-10: "the column selection/order between UI and PDF/Excel should match ... Changing UI order/selection
 * changes PDF order/selection and vice versa."
 *
 * A document's Print dialog shows, in detailed mode, its line grid's own columns: a column ticked or moved there is
 * ticked or moved in the grid at once, and kept as the grid's choice. The print sends them, in that order, as
 * `lineColumns`. The request is asserted here, not the PDF: what the server prints from it is its own tests'
 * (`unit/print-line-table.test.ts`).
 */

const NUMBER = '.doc-banner-meta .text-h6'

test('„Tariff Code" ticked and moved in the Print dialog: the grid shows it there, and the print sends it there', { tag: '@smoke' }, async ({ page }) => {
  const draft = await draftDocument('invoice', 'outgoing', `E2E print columns ${Date.now().toString(36)}`)
  const session = await apiLogin()
  const sent = await apiPost(session, `/invoices/${draft.id}/send`, {})
  expect(sent.status, 'issue the fixture invoice').toBe(200)
  const number = (await sent.json()).invoice.invoiceNumber

  try {
    await loginForApp(page)
    await page.goto(`/invoicing/invoices/${draft.id}/edit`)
    await expect(page.locator(NUMBER)).toHaveText(number, { timeout: 15000 })
    const tariffHead = page.getByRole('columnheader', { name: 'Tariff Code', exact: true })
    // Off by default, in the grid as in the print.
    await expect(tariffHead).toHaveCount(0)

    await page.getByTestId('print-options').click()
    const dialog = printDialog(page)
    await expect(dialog).toBeVisible()
    await dialog.getByRole('radio', { name: /detailed/i }).check()
    await dialog.getByTestId('export-columns-toggle').click()

    // Ticked in the Print dialog: the grid behind it has the column at once, right after the description.
    const tariff = dialog.getByTestId('line-column-tariffCode')
    await tariff.getByRole('checkbox').check()
    await expect(tariffHead).toHaveCount(1)

    // One place down: after the quantity, in the dialog's list and in the grid.
    await tariff.getByTestId('line-column-down').click()
    const heads = page.locator('thead tr').filter({ has: tariffHead }).locator('th')
    await expect.poll(async () => {
      const texts = (await heads.allTextContents()).map((s) => s.trim())
      return texts.indexOf('Qty') < texts.indexOf('Tariff Code') && texts.indexOf('Tariff Code') < texts.indexOf('Unit Price')
    }).toBe(true)

    // The print sends the grid's columns in that order, the description first; `columns` keeps only the document's
    // fields (the Excel sheet's header), not the old catalogue's line keys.
    const asked = page.waitForRequest((r) => r.method() === 'GET' && r.url().includes(`/invoicing/export/${draft.id}?`))
    await dialog.getByTestId('export-confirm').click()
    const url = new URL((await asked).url())
    expect(url.searchParams.get('lineColumns')).toBe('description,qty,tariffCode,unit,unitPrice,lineSubtotal')
    expect(url.searchParams.get('columns')).toBe('number,issueDate,contactName,status,currency,total')
    await expect(dialog).toBeHidden({ timeout: 60000 })

    // It was the grid's own choice: a reload shows it where it was put.
    await page.reload()
    await expect(page.locator(NUMBER)).toHaveText(number, { timeout: 15000 })
    await expect(tariffHead).toHaveCount(1)
  } finally {
    await apiPost(session, `/invoices/${draft.id}/void`, {}).catch(() => null)
  }
})
