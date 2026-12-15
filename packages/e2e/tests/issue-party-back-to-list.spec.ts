import { test, expect, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost } from './helpers/api'
import { draftDocument } from './helpers/draft-document'
import { answerIssuePayment } from './helpers/document-form'
import { headerBar } from './helpers/form-action-bars'

/**
 * Two asks of the owner, 2026-12-15.
 *
 * #1263: "it should not be possible to "Save and Issue" or "Issue and Print" document without client/supplier". A draft
 * may lack its party (one made through the API, an import, a conversion); an issue, an issue-and-print or a bill's
 * save-and-receive says so first: no Print dialog, no save, no request, the party field marked and focused, the reason
 * at the top of the form.
 *
 * #1264: "click on "Save and Issue" or "Save and Receive" or "Issue" or "Issue and Print" or "Save" or "Save and Confirm"
 * should navigate back on the document list page (inv, bill, credit/debit note, prf, ofr, ordi/ordo, res)". One test
 * per kind of form: a document, an order, a stock movement, a reservation. A refused action stays.
 *
 * #1296, the owner's "yes, drafts first on every list": the list a new draft's „Save" returns to opens on its drafts,
 * the highest number first, so the draft just saved is its first row; a `DRF-…` number used to sort after every issued
 * one, off the first page.
 */

const NUMBER = '.doc-banner-meta .text-h6'
const today = () => new Date().toISOString().slice(0, 10)
const leaveDialog = (page: Page) => page.locator('.v-overlay--active .v-card').filter({ hasText: 'You have unsaved changes' })

/** A one-line service draft with no party, made through the API: the save a draft is allowed. */
async function partylessDraft(direction: 'outgoing' | 'incoming'): Promise<{ id: string; invoiceNumber: string }> {
  const session = await apiLogin()
  const res = await apiPost(session, '/invoices', {
    type: 'invoice', direction, issueDate: today(), currency: 'EUR', exchangeRate: 1, paymentMethod: 'bank_transfer',
    // A bill's supplier invoice number is kept in `reference`, and its form asks for it.
    ...(direction === 'incoming' ? { reference: `E2E-NP-${Date.now()}` } : {}),
    lines: [{ description: `E2E no party ${Date.now().toString(36)}`, quantity: 1, unit: 'pcs', unitPrice: 100, discount: 0, taxRate: 20, taxAmount: 20, lineTotal: 120 }],
    subtotal: 100, discountTotal: 0, taxTotal: 20, total: 120,
  })
  expect(res.status, 'a draft is saved without its party').toBeLessThan(300)
  const { invoice } = await res.json()
  return { id: String(invoice.id || invoice._id), invoiceNumber: invoice.invoiceNumber }
}

/** A new article of goods, and the default warehouse: the seed's articles and levels are not these tests' to count on. */
async function goods(session: Awaited<ReturnType<typeof apiLogin>>) {
  const ts = Date.now()
  const res = await apiPost(session, '/warehouse/product', {
    sku: `E2E-BTL-${ts}`, name: `E2E Болт ${ts}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 3, purchasePrice: 1, taxRate: 20,
  })
  expect(res.status, 'a new article').toBeLessThan(300)
  const { product } = await res.json()
  const warehouses = (await apiGet(session, '/warehouse/warehouse?size=100')).warehouses
  return { id: String(product.id || product._id), name: product.name as string, sku: product.sku as string, warehouse: warehouses.find((w: any) => w.isDefault) || warehouses[0] }
}

/**
 * A receipt of `quantity` units of `article` into its warehouse, as a draft; booked too when `confirm`. From a supplier:
 * a receipt that names nobody is offered to every bill's „Свържи с доставка", and other specs count those.
 */
async function receipt(session: Awaited<ReturnType<typeof apiLogin>>, article: Awaited<ReturnType<typeof goods>>, quantity: number, confirm: boolean) {
  const supplier = await activeContact(session, 'supplier')
  const res = await apiPost(session, '/warehouse/movement', {
    type: 'receipt', date: new Date().toISOString(), toWarehouseId: article.warehouse._id, contactId: supplier._id,
    lines: [{ productId: article.id, quantity, unitCost: 1, totalCost: quantity }], totalAmount: quantity,
  })
  expect(res.status, 'a draft movement').toBeLessThan(300)
  const { stockMovement } = await res.json()
  const id = String(stockMovement._id || stockMovement.id)
  if (confirm) expect((await apiPost(session, `/warehouse/movement/${id}/confirm`, {})).status).toBeLessThan(300)
  return id
}

/** Every request the page makes that would save, issue or receive a document. */
function writes(page: Page): string[] {
  const seen: string[] = []
  page.on('request', (r) => {
    const url = r.url()
    if (!/\/invoices(\/|\?|$)/.test(url)) return
    if (r.method() === 'PUT' || (r.method() === 'POST' && /\/invoices(\/[0-9a-f]{24}\/(send|receive))?(\?|$)/.test(url))) seen.push(`${r.method()} ${url}`)
  })
  return seen
}

test.describe('A document is issued only with its party (#1263)', () => {
  test('a sales invoice without its customer: „Issue and print" and „Issue" refuse before anything happens', async ({ page }) => {
    const draft = await partylessDraft('outgoing')
    const session = await apiLogin()
    const before = (await apiGet(session, `/invoices/${draft.id}`)).invoice
    await loginForApp(page)
    await page.goto(`/invoicing/invoices/${draft.id}/edit`)
    await expect(page.locator(NUMBER)).toHaveText(draft.invoiceNumber, { timeout: 15000 })
    const sent = writes(page)

    // The button says what to do first.
    await expect(page.getByTestId('issue-and-print')).toHaveAttribute('title', 'Choose the customer')

    await page.getByTestId('issue-and-print').click()
    // No Print dialog; the reason at the top of the form; the party field marked and focused.
    await expect(page.getByTestId('form-refusal')).toContainText('Choose the customer')
    await expect(page.getByTestId('export-confirm')).toHaveCount(0)
    const party = page.locator('.v-autocomplete').first()
    await expect(party).toHaveClass(/v-input--error/)
    await expect(party.locator('input')).toBeFocused()

    // „Issue" the same.
    await headerBar(page).locator('[data-action="issue"]').getByRole('button').click()
    await expect(page.getByTestId('form-refusal')).toContainText('Choose the customer')
    await expect(page.getByTestId('issue-payment-confirm')).toHaveCount(0)

    // Nothing was saved, issued or asked; the document is the draft it was, on its own page.
    expect(sent).toEqual([])
    await expect(page).toHaveURL(new RegExp(`/invoicing/invoices/${draft.id}/edit`))
    const after = (await apiGet(session, `/invoices/${draft.id}`)).invoice
    expect({ status: after.status, number: after.invoiceNumber, updatedAt: after.updatedAt })
      .toEqual({ status: 'draft', number: draft.invoiceNumber, updatedAt: before.updatedAt })
  })

  test('a supplier bill without its supplier: „Save and receive" refuses; with one chosen it receives and returns', async ({ page }) => {
    const draft = await partylessDraft('incoming')
    const session = await apiLogin()
    const supplier = await activeContact(session, 'supplier')
    await loginForApp(page)
    await page.goto(`/invoicing/bills/${draft.id}/edit`)
    await expect(page.locator(NUMBER)).toHaveText(draft.invoiceNumber, { timeout: 15000 })
    const sent = writes(page)

    await headerBar(page).locator('[data-action="receive"]').getByRole('button').click()
    await expect(page.getByTestId('form-refusal')).toContainText('Choose the supplier')
    const party = page.locator('.v-autocomplete').first()
    await expect(party).toHaveClass(/v-input--error/)
    expect(sent).toEqual([])
    expect((await apiGet(session, `/invoices/${draft.id}`)).invoice.status).toBe('draft')

    // Chosen, what was said of it goes; „Save and receive" receives the bill and returns to the bills (#1264).
    await party.locator('input').fill(supplier.companyName)
    await page.locator('.v-overlay--active .v-list-item').filter({ hasText: supplier.companyName }).first().click()
    await expect(page.getByTestId('form-refusal')).toHaveCount(0)
    await headerBar(page).locator('[data-action="receive"]').getByRole('button').click()
    await page.waitForURL(/\/invoicing\/bills(\?|$)/, { timeout: 20000 })
    await expect(leaveDialog(page)).toHaveCount(0)
    const stored = (await apiGet(session, `/invoices/${draft.id}`)).invoice
    expect({ status: stored.status, contactId: String(stored.contactId?._id || stored.contactId) }).toEqual({ status: 'received', contactId: String(supplier._id) })
  })
})

test.describe('The save actions return to the list (#1264)', () => {
  test('a document: „Save" and „Issue" land on its list, and the issue went through', async ({ page }) => {
    const draft = await draftDocument('invoice', 'outgoing')
    const session = await apiLogin()
    await loginForApp(page)
    await page.goto(`/invoicing/invoices/${draft.id}/edit`)
    await expect(page.locator(NUMBER)).toHaveText(draft.invoiceNumber, { timeout: 15000 })

    // Saved: the list, and nothing asks about unsaved changes.
    const saved = page.waitForResponse((r) => r.url().includes(`/invoices/${draft.id}`) && r.request().method() === 'PUT')
    await headerBar(page).locator('[data-action="save"]').getByRole('button').click()
    expect((await saved).status()).toBe(200)
    await page.waitForURL(/\/invoicing\/invoices(\?|$)/)
    await expect(leaveDialog(page)).toHaveCount(0)

    // Issued from its form: the payment question over the form, then the list.
    await page.goto(`/invoicing/invoices/${draft.id}/edit`)
    await expect(page.locator(NUMBER)).toHaveText(draft.invoiceNumber, { timeout: 15000 })
    await headerBar(page).locator('[data-action="issue"]').getByRole('button').click()
    await answerIssuePayment(page)
    await page.waitForURL(/\/invoicing\/invoices(\?|$)/, { timeout: 20000 })
    expect((await apiGet(session, `/invoices/${draft.id}`)).invoice.status).not.toBe('draft')
  })

  test('a refused issue stays on the document, and says why', async ({ page }) => {
    const draft = await draftDocument('invoice', 'outgoing')
    await loginForApp(page)
    await page.goto(`/invoicing/invoices/${draft.id}/edit`)
    await expect(page.locator(NUMBER)).toHaveText(draft.invoiceNumber, { timeout: 15000 })
    // The server refuses this issue: what it says stays on the form, and so does the person.
    await page.route(new RegExp(`/invoices/${draft.id}/send`), (route) => route.fulfill({
      status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'e2e_refused', message: 'E2E refused this issue' }),
    }))
    await headerBar(page).locator('[data-action="issue"]').getByRole('button').click()
    await answerIssuePayment(page)
    await expect(page.getByText('E2E refused this issue').first()).toBeVisible({ timeout: 15000 })
    await expect(page).toHaveURL(new RegExp(`/invoicing/invoices/${draft.id}/edit`))
    await expect(page.locator(NUMBER)).toHaveText(draft.invoiceNumber)
  })

  test('an order: a client order\'s „Confirm" saves what was typed and lands on the client orders', async ({ page }) => {
    const session = await apiLogin()
    const client = await activeContact(session, 'customer')
    const article = await goods(session)
    const res = await apiPost(session, '/invoicing/internal-orders', {
      contactId: client._id, issueDate: today(), requestedDeliveryDate: today(),
      lines: [{ productId: article.id, description: article.name, quantity: 2, unit: 'pcs' }],
    })
    expect(res.status, 'a draft client order').toBeLessThan(300)
    const { internalOrder } = await res.json()
    await loginForApp(page)
    await page.goto(`/invoicing/internal-orders/${internalOrder._id}/edit`)
    await expect(page.locator('.form-paper-header').getByText(internalOrder.orderNumber)).toBeVisible({ timeout: 15000 })

    await page.getByRole('textbox', { name: 'Notes' }).fill('E2E confirmed with this note')
    await headerBar(page).getByRole('button', { name: /^confirm$/i }).click()
    await page.waitForURL(/\/invoicing\/internal-orders(\?|$)/, { timeout: 20000 })
    await expect(leaveDialog(page)).toHaveCount(0)
    const stored = (await apiGet(session, `/invoicing/internal-orders/${internalOrder._id}`)).internalOrder
    expect({ status: stored.status, notes: stored.notes }).toEqual({ status: 'confirmed', notes: expect.stringContaining('E2E confirmed with this note') })
  })

  test('a stock movement: „Save and confirm" books it and lands on the movements', async ({ page }) => {
    test.setTimeout(60000)
    const session = await apiLogin()
    const id = await receipt(session, await goods(session), 1, false)
    await loginForApp(page)
    // Loaded before it is pressed: a press on a form still loading validates an empty one and books nothing.
    const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().includes(`/warehouse/movement/${id}`))
    await page.goto(`/inventory/movements/${id}`)
    await loaded
    await page.waitForLoadState('networkidle')
    const confirm = headerBar(page).getByRole('button', { name: /^save and confirm$/i })
    await expect(confirm).toBeVisible({ timeout: 15000 })
    const confirmed = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/movement/${id}/confirm`), { timeout: 30000 })
    await confirm.click()
    expect((await confirmed).status()).toBe(200)
    await page.waitForURL(/\/inventory\/movements(\?|$)/, { timeout: 20000 })
    await expect(leaveDialog(page)).toHaveCount(0)
    expect((await apiGet(session, `/warehouse/movement/${id}`)).stockMovement.status).toBe('completed')
  })

  test('a reservation: a new quantity saved on its page lands on the reservations', async ({ page }) => {
    const session = await apiLogin()
    const client = await activeContact(session, 'customer')
    const article = await goods(session)
    await receipt(session, article, 5, true)
    const made = await apiPost(session, '/invoicing/reservations', {
      source: 'stock', productId: article.id, warehouseId: article.warehouse._id, contactId: client._id, quantity: 2,
    })
    expect(made.status, 'a reservation from stock').toBeLessThan(300)
    const { reservation } = await made.json()

    await loginForApp(page)
    await page.goto(`/invoicing/reservations/${reservation._id}`, { waitUntil: 'networkidle' })
    await expect(page.getByTestId('reservation-number')).toHaveText(reservation.reservationNumber, { timeout: 15000 })
    await headerBar(page).getByRole('button', { name: 'Change quantity' }).click()
    const dialog = page.locator('.v-overlay--active .v-card').filter({ hasText: 'Change quantity' })
    await dialog.getByRole('spinbutton').fill('3')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await page.waitForURL(/\/invoicing\/reservations(\?|$)/, { timeout: 20000 })
    expect((await apiGet(session, `/invoicing/reservations/${reservation._id}`)).reservation.quantity).toBe(3)
  })
})

test.describe('A new draft is the first row of the list „Save" returns to (#1296)', () => {
  /** Puts `article` on the form's first line through its search. */
  async function firstLine(page: Page, article: { sku: string }) {
    const search = page.locator('tbody tr').filter({ has: page.getByPlaceholder(/search products/i) }).first().getByPlaceholder(/search products/i)
    await search.click()
    await page.keyboard.type(article.sku, { delay: 20 })
    await page.locator('.pld-overlay .pld-item').filter({ hasText: article.sku }).first().click()
  }

  /** The POST that creates the document, and what it answered. */
  const created = (page: Page, path: RegExp) => page.waitForResponse((r) => r.request().method() === 'POST' && path.test(new URL(r.url()).pathname))

  test('a new sales invoice: „Save" lands on the sales invoices, the draft their first row', async ({ page }) => {
    const session = await apiLogin()
    const customer = await activeContact(session, 'customer')
    const article = await goods(session)
    await loginForApp(page)
    await page.goto('/invoicing/invoices/new')
    await expect(page.getByRole('heading', { name: /new invoice/i })).toBeVisible({ timeout: 15000 })
    await page.locator('.v-autocomplete').first().locator('input').fill(customer.companyName)
    await page.locator('.v-overlay--active .v-list-item').filter({ hasText: customer.companyName }).first().click()
    await firstLine(page, article)

    const saved = created(page, /\/invoices$/)
    await headerBar(page).locator('[data-action="save"]').getByRole('button').click()
    const { invoice } = await (await saved).json()
    expect({ status: invoice.status, number: invoice.invoiceNumber }).toEqual({ status: 'draft', number: expect.stringMatching(/^DRF-/) })
    await page.waitForURL(/\/invoicing\/invoices(\?|$)/, { timeout: 20000 })
    await expect(page.locator('.v-main tbody tr').first().getByRole('link', { name: invoice.invoiceNumber, exact: true })).toBeVisible({ timeout: 15000 })
  })

  test('a new client order: „Save" lands on the client orders, the draft their first row', async ({ page }) => {
    const session = await apiLogin()
    const client = await activeContact(session, 'customer')
    const article = await goods(session)
    await loginForApp(page)
    await page.goto('/invoicing/internal-orders/new')
    const customer = page.getByRole('combobox', { name: /customer/i })
    await expect(customer).toBeVisible({ timeout: 15000 })
    await customer.fill(client.companyName)
    await page.locator('.v-overlay--active .v-list-item').filter({ hasText: client.companyName }).first().click()
    await page.getByLabel(/requested delivery/i).first().fill(today())
    await firstLine(page, article)

    const saved = created(page, /\/internal-orders$/)
    await headerBar(page).getByRole('button', { name: /^save$/i }).click()
    const { internalOrder } = await (await saved).json()
    expect({ status: internalOrder.status, number: internalOrder.orderNumber }).toEqual({ status: 'draft', number: expect.stringMatching(/^DRF-/) })
    await page.waitForURL(/\/invoicing\/internal-orders(\?|$)/, { timeout: 20000 })
    await expect(page.locator('.v-main tbody tr').first().getByRole('link', { name: internalOrder.orderNumber, exact: true })).toBeVisible({ timeout: 15000 })
  })
})
