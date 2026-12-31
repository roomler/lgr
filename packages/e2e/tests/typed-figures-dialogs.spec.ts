import { test, expect, type Locator, type Page } from '@playwright/test'
import { activeContact, apiGet, apiLogin, apiPost } from './helpers/api'
import { closeTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'

/**
 * #1882: the money of the payment dialog and of the till's cash. „3,,50" stood there as 3.50 with no word. A figure in any
 * usual spelling is taken; a text that is none stays, marked, nothing is sent, and the message names the field. By keyboard
 * alone: the button is pressed from the field, with nothing clicked in between.
 */
const said = (page: Page) => page.locator('.v-snackbar').filter({ hasText: /\d/ })
const marked = /v-input--error/

/** The whole text typed over what stands in the field, the cursor left in it. */
async function type(page: Page, field: Locator, text: string) {
  await field.focus()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type(text)
}

/** From the field to a button with Tab, and Enter on it. */
async function press(page: Page, button: Locator) {
  for (let i = 0; i < 15 && !(await button.evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(button).toBeFocused()
  await page.keyboard.press('Enter')
}

const box = (dialog: Locator) => dialog.locator('.decimal-field').first()

test('a payment is the figure on the screen, or none', async ({ page }) => {
  const api = await apiLogin()
  const customer = await activeContact(api, 'customer')
  const res = await apiPost(api, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: customer.id || customer._id, issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ description: `E2E payment ${Date.now()}`, unit: 'pcs', quantity: 1, unitPrice: 2000, discount: 0, taxRate: 20 }], subtotal: 2000, taxTotal: 400, total: 2400,
  })
  expect(res.ok, `draft → ${res.status}`).toBe(true)
  const made = (await res.json()).invoice
  const id = String(made.id || made._id)
  const sent = await apiPost(api, `/invoices/${id}/send`, {})
  expect(sent.ok, `send → ${sent.status}`).toBe(true)
  const paid = async () => ((await apiGet(api, `/invoices/${id}`)).invoice.payments ?? []).map((p: any) => p.amount)

  await loginForApp(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  const open = page.getByRole('button', { name: 'Record Payment' }).first()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Record Payment' })
  const amount = dialog.getByLabel('Amount')
  const save = dialog.getByTestId('payment-save')
  await open.click()
  await expect(amount).toHaveValue('2400.00')

  for (const text of ['3,,50', '1.234.567']) {
    await type(page, amount, text)
    await page.keyboard.press('Enter')
    await press(page, save)
    await expect(said(page)).toContainText(`Amount: “${text}”`)
    await expect(amount).toBeFocused()
    await expect(amount).toHaveValue(text)
    await expect(box(dialog)).toHaveClass(marked)
  }
  // Nothing typed and a zero are refused as before.
  for (const text of ['', '0']) {
    await type(page, amount, text)
    if (!text) await page.keyboard.press('Delete')
    await press(page, save)
    await expect(box(dialog)).toHaveClass(marked)
  }
  expect(await paid()).toEqual([])

  // Closed over a wrong text and opened again: what is due, and no mark.
  await type(page, amount, '3,,50')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await open.click()
  await expect(amount).toHaveValue('2400.00')
  await expect(box(dialog)).not.toHaveClass(marked)

  await type(page, amount, '1.234,50')
  await press(page, save)
  await expect(dialog).toBeHidden()
  expect(await paid()).toEqual([1234.5])
  // What is still due is the program's figure: taken as it stands.
  await open.click()
  await expect(amount).toHaveValue('1165.50')
  await press(page, save)
  await expect(dialog).toBeHidden()
  expect(await paid()).toEqual([1234.5, 1165.5])
})

test('the till opens and closes on the cash on the screen, or not at all', async ({ page }) => {
  const cashier: OwnCashier = await ownCashier('cash')
  let id = ''
  try {
    const session = async (status: string) => (await apiGetPos(cashier, status))[0]
    await loginForApp(page, 'acme-corp', cashier.username, cashier.password)
    await page.goto('/invoicing/cash-sales/new')
    await page.getByRole('button', { name: 'Open Session' }).first().click()
    const opening = page.getByRole('dialog').filter({ hasText: 'Opening Balance' })
    const float = opening.getByLabel('Opening Balance')
    const start = opening.getByRole('button', { name: 'Open Session' })
    await opening.locator('.v-select').click()
    await page.getByRole('option').first().click()
    await expect(start).toBeEnabled()
    await type(page, float, '3,,50')
    await press(page, start)
    await expect(said(page)).toContainText('Opening Balance: “3,,50”')
    await expect(float).toBeFocused()
    expect(await session('open')).toBeUndefined()
    // Closed over a wrong text and opened again: neither its mark nor the 3 it began with.
    await opening.getByRole('button', { name: 'Cancel' }).click()
    await expect(opening).toBeHidden()
    await page.getByRole('button', { name: 'Open Session' }).first().click()
    await expect(float).toHaveValue('0.00')
    await expect(box(opening)).not.toHaveClass(marked)
    await expect(start).toBeEnabled()
    // Clicked into and typed at once, with nothing selected first: the figure, not decimals behind the zero.
    await float.blur()
    await expect(float).toHaveValue('0.00')
    await float.click()
    await page.keyboard.type('150')
    await float.blur()
    await expect(float).toHaveValue('150.00')
    await type(page, float, '1 234,50')
    await press(page, start)
    await expect(opening).toBeHidden()
    await expect.poll(async () => (await session('open'))?.openingBalance).toBe(1234.5)
    const opened = await session('open')
    id = opened.id || opened._id

    await page.getByRole('button', { name: 'Close Session' }).first().click()
    const closing = page.getByRole('dialog').filter({ hasText: 'Close the register' })
    const cash = closing.locator('tbody tr').first().locator('.decimal-field input')
    const close = closing.locator('.v-card-actions button').last()
    await expect(cash).toHaveValue('1234.50')
    await type(page, cash, '1 200,,50')
    await press(page, close)
    await expect(said(page)).toContainText('Cash: “1 200,,50”')
    await expect(cash).toBeFocused()
    expect((await session('open'))?.openingBalance).toBe(1234.5)
    await type(page, cash, '1 200,50')
    await press(page, close)
    await expect.poll(async () => (await session('closed'))?.closingBreakdown?.find((l: any) => l.method === 'cash')?.counted).toBe(1200.5)
    id = ''
  } finally {
    if (id) await closeTillSession(id, cashier.session)
    await cashier.drop()
  }
})

/** The cashier's own till sessions in this status. */
async function apiGetPos(cashier: OwnCashier, status: string): Promise<any[]> {
  const me = JSON.parse(Buffer.from(cashier.session.token.split('.')[1], 'base64url').toString('utf8')).id
  const base = process.env.BASE_URL || 'http://localhost:4001'
  const res = await fetch(`${base}/api/org/${cashier.session.orgId}/trade/pos/session?status=${status}&cashierId=${me}&size=1`, {
    headers: { Authorization: `Bearer ${cashier.session.token}` },
  })
  return (await res.json()).sessions ?? []
}
