import { test, expect, type Locator, type Page } from '@playwright/test'
import { activeContact, apiDelete, apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'
import { closeTillSession, ownCashier, type OwnCashier } from './helpers/cash-register'
import { loginForApp } from './helpers/login'
import { showEveryLineColumn } from './helpers/line-baseline'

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

const idOf = (doc: any) => String(doc.id || doc._id)
async function made(res: Response, key: string): Promise<any> {
  const body = await res.json()
  expect(res.ok, `${key} → ${res.status} ${JSON.stringify(body)}`).toBe(true)
  return body[key]
}
const article = async (api: ApiSession, more = {}) => {
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase()
  return made(await apiPost(api, '/warehouse/product', { sku: `E2E-HELD-${tag}`, name: `E2E Held ${tag}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 10, purchasePrice: 5, taxRate: 20, ...more }), 'product')
}
/** Everything the page writes from now on; the test says at the end that nothing went, or what did. */
const writes = (page: Page, path: RegExp) => {
  const sent: any[] = []
  page.on('request', (r) => { if (r.method() !== 'GET' && path.test(r.url())) sent.push(r.postDataJSON()) })
  return sent
}

test('a zero on a document\'s line is typed over, however it is clicked', async ({ page }) => {
  const api = await apiLogin()
  const customer = await activeContact(api, 'customer')
  const doc = await made(await apiPost(api, '/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: idOf(customer), issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR',
    lines: [{ description: 'E2E zero', unit: 'pcs', quantity: 1, unitPrice: 20, discount: 0, taxRate: 20 }], subtotal: 20, taxTotal: 4, total: 24,
  }), 'invoice')
  await showEveryLineColumn(page, ['invoice'])
  await loginForApp(page)
  await page.goto(`/invoicing/invoices/${idOf(doc)}/edit`)
  const field = page.locator('.line-table tbody tr').first().locator('.decimal-field').filter({ hasText: '%' }).last().locator('input')
  await expect(field).toBeEnabled()
  await expect(field).toHaveValue('0')
  for (const clicks of [1, 2]) {
    for (const at of ['left', 'right']) {
      for (let i = 0; i < clicks; i++) {
        const width = await field.evaluate((el) => el.clientWidth)
        await field.click({ position: { x: at === 'left' ? 1 : width - 2, y: 8 } })
        // Two clicks, not a double one.
        await page.waitForTimeout(600)
      }
      await page.keyboard.type('15')
      await page.keyboard.press('Tab')
      await expect(field, `${clicks} on the ${at}`).toHaveValue('15')
      await type(page, field, '0')
      await page.keyboard.press('Tab')
    }
  }
})

test('a text on another tab, or in a folded card, is shown to the person whose save it holds back', async ({ page }) => {
  const api = await apiLogin()
  const p = await article(api)
  const { accounts } = await apiGet(api, '/accounting/account?size=2')
  const entry = await made(await apiPost(api, '/accounting/journal', {
    date: new Date().toISOString().slice(0, 10), description: 'E2E held back', lines: [[10, 0], [0, 10]].map(([debit, credit], i) => ({ accountId: idOf(accounts[i]), description: '', debit, credit })),
  }), 'journalEntry')
  try {
    await loginForApp(page)
    const shown = async (field: Locator) => {
      await expect(field).toBeVisible()
      await expect(field).toBeFocused()
      await expect(field).toHaveValue('3,,50')
      await expect(field).toBeInViewport()
    }

    // The employee's tabs.
    const employees = writes(page, /\/payroll\/employee/)
    await page.goto('/payroll/employees/new')
    await page.getByRole('tab', { name: /deductions/i }).click()
    await page.locator('.v-window-item--active').getByRole('button', { name: /add/i }).click()
    const amount = page.getByLabel('Amount').first()
    await type(page, amount, '3,,50')
    await page.getByRole('tab', { name: /personal/i }).click()
    await expect(amount).toBeHidden()
    // This page has no Ctrl+S.
    await page.getByRole('button', { name: /^save/i }).first().click()
    await shown(amount)
    await expect(page.getByRole('tab', { name: /deductions/i })).toHaveAttribute('aria-selected', 'true')
    expect(employees).toEqual([])

    // The product's tab is its address.
    const products = writes(page, /\/warehouse\/product\//)
    await page.goto(`/inventory/products/${idOf(p)}/pricing`)
    const rate = page.getByTestId('product-tax-rate').locator('input')
    await expect(rate).toHaveValue('20')
    await type(page, rate, '3,,50')
    await page.getByRole('tab', { name: /settings/i }).click()
    await expect(rate).toBeHidden()
    await page.keyboard.press('ControlOrMeta+s')
    await shown(rate)
    await expect(page).toHaveURL(/\/pricing$/)
    expect(products).toEqual([])

    // The entry's document, folded.
    const entries = writes(page, /\/accounting\/journal/)
    await page.goto(`/accounting/journal-entries/${idOf(entry)}/edit`)
    const card = page.getByTestId('journal-document-card')
    const paid = card.getByLabel('Paid', { exact: true })
    const fold = card.getByTestId('panel-toggle')
    await expect(fold).toBeVisible()
    if ((await fold.getAttribute('aria-expanded')) === 'false') await fold.click()
    await type(page, paid, '3,,50')
    await fold.click()
    await expect(paid).toBeHidden()
    await page.keyboard.press('ControlOrMeta+s')
    await shown(paid)
    await expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(entries).toEqual([])
  } finally {
    await apiDelete(api, `/accounting/journal/${idOf(entry)}`)
    await apiDelete(api, `/warehouse/product/${idOf(p)}`)
  }
})

test('a field that holds a text is not folded away, nor switched off, over it', async ({ page }) => {
  const api = await apiLogin()
  const p = await article(api, { minStockLevel: 7 })
  const supplier = await activeContact(api, 'supplier')
  const { warehouses } = await apiGet(api, '/warehouse/warehouse?size=50')
  const order = await made(await apiPost(api, '/invoicing/orders', {
    issueDate: new Date().toISOString().slice(0, 10), currency: 'EUR', tags: [],
    supplierGroups: [{ supplierId: idOf(supplier), lines: [{ productId: idOf(p), description: p.name, quantity: 100, unit: 'pcs', expectedUnitPrice: 3, allocations: [{ warehouseId: idOf(warehouses[0]), quantity: 70 }] }] }],
  }), 'order')
  try {
    await loginForApp(page)
    const saves = writes(page, /\/invoicing\/orders\//)
    await page.goto(`/orders/supplier-orders/${idOf(order)}/edit`)
    await page.getByTestId('tree-expand-all').click()
    const allocation = page.locator('tr[data-kind="allocation"]').first().getByLabel('Qty')
    await expect(allocation).toHaveValue('70')
    await type(page, allocation, '3,,50')
    for (const fold of [page.getByTestId('tree-collapse-all'), page.getByTestId('tree-toggle').first()]) {
      await fold.click()
      await expect(said(page)).toContainText('“3,,50”')
      await expect(allocation).toBeFocused()
      await expect(allocation).toHaveValue('3,,50')
    }
    await page.keyboard.press('ControlOrMeta+s')
    expect(saves).toEqual([])
    // Put right it folds, and what was typed is what is sent.
    await type(page, allocation, '3,5')
    await page.getByTestId('tree-collapse-all').click()
    await expect(allocation).toHaveCount(0)
    await page.keyboard.press('ControlOrMeta+s')
    await expect.poll(() => saves.length).toBe(1)
    expect(saves[0].supplierGroups[0].lines[0].allocations[0].quantity).toBe(3.5)

    const products = writes(page, /\/warehouse\/product\//)
    await page.goto(`/inventory/products/${idOf(p)}/settings`)
    const least = page.getByLabel(/min.*stock/i)
    const tracked = page.getByLabel('Track Inventory')
    await expect(least).toHaveValue('7')
    await type(page, least, '3,,50')
    // By the mouse and by the space bar.
    for (const press of [() => tracked.click(), async () => { await tracked.focus(); await page.keyboard.press('Space') }]) {
      await press()
      await expect(said(page)).toContainText('“3,,50”')
      await expect(least).toBeFocused()
      await expect(tracked).toBeChecked()
    }
    expect(products).toEqual([])
    await type(page, least, '4')
    await tracked.click()
    await expect(tracked).not.toBeChecked()
    await expect(least).toHaveCount(0)
    await tracked.click()
    await expect(least).toHaveValue('4')
  } finally {
    await apiDelete(api, `/invoicing/orders/${idOf(order)}`)
    await apiDelete(api, `/warehouse/product/${idOf(p)}`)
  }
})

test('a report\'s number holds back its own print, never the device\'s Save', async ({ page }) => {
  const api = await apiLogin()
  const { warehouses } = await apiGet(api, '/warehouse/warehouse?size=50')
  const deviceNumber = `HR${String(Date.now()).slice(-6)}`
  const device = await made(await apiPost(api, '/fiscal/device', {
    deviceNumber, name: 'E2E held', manufacturer: 'tremol', connectionType: 'tcp', connectionParams: { ip: '127.0.0.1', tcpPort: 4999 }, warehouseId: idOf(warehouses[0]),
  }), 'fiscalDevice')
  try {
    // A device that prints this report: what it can do is asked of the device, and none is there.
    await page.route(new RegExp(`/fiscal/device/${idOf(device)}$`), async (r) => {
      if (r.request().method() !== 'GET') return r.fallback()
      const res = await r.fetch()
      const json = await res.json()
      json.fiscalDevice.capabilities.features.fmReportByNumber = true
      return r.fulfill({ response: res, json })
    })
    const prints: string[] = []
    await page.route(/\/fiscal\/.*report/i, (r) => { if (r.request().method() !== 'GET') prints.push(r.request().url()); return r.abort() })
    await loginForApp(page)
    await page.goto(`/invoicing/configuration/devices/${idOf(device)}`)
    await page.getByRole('tab', { name: /reports/i }).click()
    const card = page.getByTestId('report-fmReportByNumber')
    const from = card.locator('.decimal-field input').first()
    await type(page, from, '3,,50')
    await card.getByRole('button', { name: 'Print' }).click()
    await expect(said(page)).toContainText('“3,,50”')
    await expect(from).toBeFocused()
    expect(prints).toEqual([])

    await page.getByRole('tab', { name: /general/i }).click()
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/fiscal/device/${idOf(device)}`))
    await page.keyboard.press('ControlOrMeta+s')
    expect((await saved).ok()).toBe(true)

    // The port is the device's own: it does hold the Save back.
    const sent = writes(page, /\/fiscal\/device\//)
    await type(page, page.getByLabel('Port'), '49,,99')
    await page.keyboard.press('ControlOrMeta+s')
    await expect(said(page)).toContainText('Port: “49,,99”')
    expect(sent).toEqual([])
  } finally {
    await apiDelete(api, `/fiscal/device/${idOf(device)}`)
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
