import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiDelete, apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'
import { okJson } from './helpers/bills'

/**
 * #1793: a credit note started, left, and opened again from the Pending Changes panel is that credit note, with the
 * lines its person left. It came back as a new invoice, and Save stored it as one, without its link; from the Apps page
 * it kept its type, and the invoice was copied over its lines.
 */

const SIDES = {
  sales: { direction: 'outgoing', party: 'customer', form: '/invoicing/invoices/new', issue: 'send' },
  purchases: { direction: 'incoming', party: 'supplier', form: '/invoicing/bills/new', issue: 'receive' },
} as const
type Side = keyof typeof SIDES

/** An issued invoice, or a bill, for 10 × 6.00 of a service: 72.00. */
async function issued(s: ApiSession, side: Side): Promise<string> {
  const { direction, party, issue } = SIDES[side]
  const { invoice } = await okJson(await apiPost(s, '/invoices', {
    type: 'invoice', direction, contactId: (await activeContact(s, party))._id, issueDate: new Date().toISOString().slice(0, 10), dueDate: new Date().toISOString().slice(0, 10),
    currency: 'EUR', paymentMethod: 'bank_transfer', ...(side === 'purchases' ? { reference: `E2E-${Date.now().toString(36)}` } : {}),
    lines: [{ description: 'Kept service', quantity: 10, unit: 'pcs', unitPrice: 6, taxRate: 20, taxAmount: 12, lineTotal: 72 }], subtotal: 60, taxTotal: 12, total: 72,
  }))
  const id = invoice.id || invoice._id
  await okJson(await apiPost(s, `/invoices/${id}/${issue}`, {}))
  return id
}

const quantity = (page: Page) => page.locator('table tbody tr').first().locator('input[type=number]').first()
const heading = (page: Page) => page.getByRole('heading', { name: /new credit note/i })

/** Starts a note for the invoice, takes it to 3 pieces, and leaves it for the panel. */
async function leaveNote(page: Page, side: Side, id: string) {
  await page.goto(`${SIDES[side].form}?type=credit_note&relatedInvoiceId=${id}`)
  await expect(quantity(page)).toHaveValue('10', { timeout: 15000 })
  await quantity(page).fill('3')
  if (side === 'purchases') await page.getByLabel(/supplier invoice/i).first().fill(`KI-${Date.now().toString(36)}`)
  await expect(page.getByTestId('document-totals')).toContainText('21.60')
  await page.getByTestId('form-back').click()
  await page.locator('.v-overlay--active .v-card').filter({ hasText: 'You have unsaved changes' }).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).not.toHaveURL(/\/new/)
}

async function openKept(page: Page) {
  await page.locator('.v-app-bar button').filter({ has: page.locator('.mdi-content-save-alert-outline') }).click()
  await page.locator('.v-navigation-drawer--right .v-list-item').first().click()
}

for (const side of Object.keys(SIDES) as Side[]) {
  test(`${side}: a kept credit note comes back as itself, and Save stores it as one`, async ({ page }) => {
    const s = await apiLogin()
    const id = await issued(s, side)
    await loginForApp(page)
    await leaveNote(page, side, id)

    await openKept(page)
    await expect(heading(page)).toBeVisible({ timeout: 15000 })
    await expect(quantity(page)).toHaveValue('3')
    await expect(page.getByTestId('document-totals')).toContainText('21.60')
    await expect(page).toHaveURL(new RegExp(`type=credit_note&relatedInvoiceId=${id}$`))

    const post = page.waitForResponse(r => r.request().method() === 'POST' && /\/invoices$/.test(r.url()))
    await page.getByRole('button', { name: /^save$/i }).first().click()
    const { invoice } = await (await post).json()
    const stored = (await apiGet(s, `/invoices/${invoice.id || invoice._id}`)).invoice
    expect([stored.type, stored.direction, stored.relatedInvoiceId, stored.lines[0].quantity, stored.total]).toEqual(['credit_note', SIDES[side].direction, id, 3, 21.6])
    await apiDelete(s, `/invoices/${invoice.id || invoice._id}`)
  })
}

test('from the Apps page, and on a note that is already open, it is the kept one too', async ({ page }) => {
  const s = await apiLogin()
  const id = await issued(s, 'sales')
  await loginForApp(page)
  await leaveNote(page, 'sales', id)

  await page.goto('/apps')
  await openKept(page)
  await expect(heading(page)).toBeVisible({ timeout: 15000 })
  await expect(quantity(page)).toHaveValue('3')

  // The page loaded again is a new note from the invoice; the panel puts the kept one in its place.
  await page.reload()
  await expect(quantity(page)).toHaveValue('10', { timeout: 15000 })
  await openKept(page)
  await expect(quantity(page)).toHaveValue('3')
  await expect(heading(page)).toBeVisible()
})
