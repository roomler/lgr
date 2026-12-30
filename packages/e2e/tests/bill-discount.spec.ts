import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'
import { okJson } from './helpers/bills'
import { pdfHasText } from './helpers/pdf-text'

/**
 * #1784: the form of a purchase bill shows its discounts, a line's and the whole bill's, and a save that changed nothing
 * changes no amount. It knew neither, and what it sent left them out: 64.80 became 72.00.
 */

/** 10 × 6.00 with 10 % off the line and 5.00 off the whole bill: 49.00, VAT 9.80, 58.80. */
async function discountedBill(s: ApiSession): Promise<string> {
  const supplier = await activeContact(s, 'supplier')
  const { invoice } = await okJson(await apiPost(s, '/invoices', {
    type: 'invoice', direction: 'incoming', contactId: supplier._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    reference: `E2E-${Date.now().toString(36)}`,
    lines: [{ description: 'Discounted service', quantity: 10, unit: 'pcs', unitPrice: 6, discount: 10, taxRate: 20, taxAmount: 10.8, lineTotal: 64.8 }],
    subtotal: 60, discountTotal: 11, taxTotal: 9.8, total: 58.8,
  }))
  return invoice.id || invoice._id
}

const amounts = async (s: ApiSession, id: string) => {
  const { invoice: i } = await apiGet(s, `/invoices/${id}`)
  return [i.subtotal, i.discountTotal, i.taxTotal, i.total, i.lines[0].discount]
}

/** Presses Save, and hands back what the page sent. */
async function save(page: Page, id: string): Promise<any> {
  const put = page.waitForRequest(r => r.method() === 'PUT' && r.url().includes(`/invoices/${id}`))
  await page.getByRole('button', { name: /^save$/i }).first().click()
  const sent = await put
  expect((await sent.response())!.status()).toBe(200)
  return sent.postDataJSON()
}

test('a discounted bill is shown whole, and a save of its note alone moves no amount', async ({ page }) => {
  const s = await apiLogin()
  const id = await discountedBill(s)
  await loginForApp(page)
  await page.goto(`/invoicing/bills/${id}/edit`)
  const totals = page.getByTestId('document-totals')
  await expect(totals).toContainText('58.80', { timeout: 15000 })
  for (const text of ['60.00', '11.00', '49.00', '9.80']) await expect(totals).toContainText(text)
  const whole = page.getByTestId('whole-discount').locator('input')
  await expect(whole).toHaveValue(/^5[.,]00$/)

  await page.getByTestId('document-notes').locator('textarea').first().fill('A note')
  const sent = await save(page, id)
  expect([sent.lines[0].discount, sent.discountTotal, sent.taxTotal, sent.total]).toEqual([10, 11, 9.8, 58.8])
  expect(await amounts(s, id)).toEqual([60, 11, 9.8, 58.8, 10])
})

test('a note for a part of the bill takes its share of the discount, until the person types their own', async ({ page }) => {
  const s = await apiLogin()
  const id = await discountedBill(s)
  await okJson(await apiPost(s, `/invoices/${id}/receive`, {}))
  await loginForApp(page)
  await page.goto(`/invoicing/bills/new?type=credit_note&relatedInvoiceId=${id}`)
  const totals = page.getByTestId('document-totals')
  const whole = page.getByTestId('whole-discount').locator('input')
  await expect(whole).toHaveValue(/^5[.,]00$/, { timeout: 15000 })
  await expect(totals).toContainText('58.80')
  const quantity = page.locator('table tbody tr').first().locator('input[type=number]').first()
  await quantity.fill('1')
  await expect(whole).toHaveValue(/^0[.,]50?$/)
  await expect(totals).toContainText('5.88')
  await whole.fill('0.2')
  await quantity.fill('2')
  await expect(totals).toContainText('12.72') // 10.80 less 0.20, and its VAT
  await expect(whole).toHaveValue(/^0[.,]20?$/)
})

test('the discount of the whole bill is typed, counted at once, kept, printed, and refused when it is more than the lines', async ({ page }) => {
  const s = await apiLogin()
  const id = await discountedBill(s)
  await loginForApp(page)
  await page.goto(`/invoicing/bills/${id}/edit`)
  const totals = page.getByTestId('document-totals')
  await expect(totals).toContainText('58.80', { timeout: 15000 })
  const whole = page.getByTestId('whole-discount').locator('input')

  await whole.fill('55')
  await whole.blur()
  await expect(totals).toContainText('The discount is more than the lines come to.')
  await whole.fill('4')
  await whole.blur()
  await expect(totals).toContainText('60.00')
  await expect(totals).not.toContainText('more than the lines')
  await save(page, id)
  expect(await amounts(s, id)).toEqual([60, 10, 10, 60, 10])

  const res = await fetch(`${process.env.BASE_URL || 'http://localhost:4001'}/api/org/${s.orgId}/invoicing/export/${id}?format=pdf&locale=en`, { headers: { Authorization: `Bearer ${s.token}` } })
  expect(res.status).toBe(200)
  const pdf = Buffer.from(await res.arrayBuffer())
  for (const text of ['Discount', '-10.00', 'Tax base', '50.00']) expect(pdfHasText(pdf, text), text).toBe(true)
})

test('a bill without a discount says none, and its page has the empty field', async ({ page }) => {
  const s = await apiLogin()
  const supplier = await activeContact(s, 'supplier')
  const { invoice } = await okJson(await apiPost(s, '/invoices', {
    type: 'invoice', direction: 'incoming', contactId: supplier._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR', reference: `E2E-${Date.now().toString(36)}`,
    lines: [{ description: 'Plain service', quantity: 10, unit: 'pcs', unitPrice: 6, taxRate: 20 }], subtotal: 60, total: 72,
  }))
  const id = invoice.id || invoice._id
  await loginForApp(page)
  await page.goto(`/invoicing/bills/${id}/edit`)
  const totals = page.getByTestId('document-totals')
  await expect(totals).toContainText('72.00', { timeout: 15000 })
  await expect(totals).not.toContainText('Discount Total')
  await page.getByTestId('document-notes').locator('textarea').first().fill('A note')
  const sent = await save(page, id)
  expect(Object.keys(sent)).not.toContain('discountTotal')
  expect(Object.keys(sent)).not.toContain('taxTotal')
  expect(Object.keys(sent.lines[0])).not.toContain('discount')
  expect((await amounts(s, id)).slice(0, 4)).toEqual([60, 0, 12, 72])
})
