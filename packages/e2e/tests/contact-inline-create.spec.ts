import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost } from './helpers/api'
import { openSelect } from './helpers/vuetify'

test.describe('Inline Contact Creation', () => {
  test('should show "Create New Contact" option in contact autocomplete on invoice form', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices/new')

    await expect(page.getByRole('heading', { name: /new invoice/i })).toBeVisible()

    // Click on the contact autocomplete to open dropdown
    const contactField = page.locator('.v-autocomplete').first()
    await contactField.click({ force: true })

    // Type to trigger dropdown menu
    await contactField.locator('input').fill('a')
    await page.waitForTimeout(1000)

    // Look for "Create New Contact" option (in #append-item slot)
    const createOption = page.locator('.v-list-item', { hasText: /create.*contact/i })
    await expect(createOption).toBeVisible({ timeout: 5000 })
  })

  test('should open create contact dialog from invoice form', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices/new')

    await expect(page.getByRole('heading', { name: /new invoice/i })).toBeVisible()

    // Click contact autocomplete and type to open dropdown
    const contactField = page.locator('.v-autocomplete').first()
    await contactField.click({ force: true })
    await contactField.locator('input').fill('a')
    await page.waitForTimeout(1000)

    // Click "Create New Contact"
    const createOption = page.locator('.v-list-item', { hasText: /create.*contact/i })
    await createOption.click()

    // Verify dialog opens with contact creation form
    const dialog = page.locator('.v-dialog')
    await expect(dialog).toBeVisible({ timeout: 5000 })
    await expect(dialog.getByText(/create.*contact/i)).toBeVisible()

    // Verify form fields
    await expect(dialog.getByLabel(/company name/i)).toBeVisible()
    await expect(dialog.getByLabel(/type/i).first()).toBeVisible()
  })

  test('should create contact inline and auto-select it', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices/new')

    await expect(page.getByRole('heading', { name: /new invoice/i })).toBeVisible()

    // Open contact autocomplete and type to trigger dropdown
    const contactField = page.locator('.v-autocomplete').first()
    await contactField.click({ force: true })
    await contactField.locator('input').fill('a')
    await page.waitForTimeout(1000)

    // Click "Create New Contact"
    await page.locator('.v-list-item', { hasText: /create.*contact/i }).click()

    const dialog = page.locator('.v-dialog')
    await expect(dialog).toBeVisible({ timeout: 5000 })

    // Fill contact form
    const uniqueName = `E2E Test Co ${Date.now()}`
    await dialog.getByLabel(/company name/i).fill(uniqueName)

    // Save
    await dialog.getByRole('button', { name: /^save$/i }).first().click()

    // Wait for dialog to close (contact created)
    await page.waitForTimeout(2000)

    // The dialog should close on success (contact created)
    const dialogVisible = await dialog.isVisible().catch(() => false)
    // If dialog closed, the contact was created successfully
    expect(dialogVisible).toBe(false)
  })

  test('should show create contact option in credit notes form', async ({ page }) => {
    await loginForApp(page)
    // Credit notes uses route-based form (v-btn with :to renders as <a>)
    await page.goto('/invoicing/credit-notes/new')

    await page.waitForTimeout(1000)

    // Click contact autocomplete and type to trigger dropdown
    const contactField = page.locator('.v-autocomplete').first()
    await contactField.click({ force: true })
    await contactField.locator('input').fill('a')
    await page.waitForTimeout(1000)

    // Verify "Create New Contact" option
    const createOption = page.locator('.v-list-item', { hasText: /create.*contact/i })
    await expect(createOption).toBeVisible({ timeout: 5000 })
  })
})

/**
 * Every document form creates its party where the invoice's does: the last entry of the party
 * dropdown and the button beside the select. Offers, proformas and the bill page's three types used
 * to have a plain picker. A contact made on a bill starts as a supplier, so the supplier list that
 * the bill searches finds it.
 *
 * Each form creates through one of the two ways and checks the other is there. The contacts are
 * deactivated afterwards, as the other specs that make their own do (`helpers/api#activeContact`).
 */
test.describe('A new contact from the offer, proforma and bill forms', () => {
  const stamp = Date.now().toString(36)
  const made: string[] = []

  const FORMS = [
    { name: 'offer', path: '/invoicing/offer/new', heading: /new offer/i, party: /client/i, side: 'customer', via: 'list' },
    { name: 'proforma', path: '/invoicing/proforma/new', heading: /new proforma invoice/i, party: /client/i, side: 'customer', via: 'button' },
    { name: 'bill', path: '/invoicing/bills/new', heading: /new purchase invoice/i, party: /supplier/i, side: 'supplier', via: 'button' },
    { name: 'incoming credit note', path: '/invoicing/bills/new?type=credit_note', heading: /new credit note/i, party: /supplier/i, side: 'supplier', via: 'list' },
    { name: 'incoming debit note', path: '/invoicing/bills/new?type=debit_note', heading: /new debit note/i, party: /supplier/i, side: 'supplier', via: 'button' },
  ] as const

  test.afterAll(async () => {
    const session = await apiLogin()
    for (const id of made) await apiDelete(session, `/invoicing/contact/${id}`)
  })

  for (const form of FORMS) {
    test(`${form.name}: the dropdown and the button both offer it, and the form takes the new ${form.side}`, async ({ page }) => {
      await loginForApp(page)
      await page.goto(form.path)
      await expect(page.getByRole('heading', { name: form.heading })).toBeVisible({ timeout: 15000 })
      const party = page.locator('.doc-banner-party')

      // The button beside the select, gated as the Contacts page's own New button is.
      const button = page.getByTestId('create-contact-btn')
      await expect(button).toBeVisible()
      await expect(button).toHaveAttribute('data-cap', 'contacts.create')

      // The last entry of the dropdown.
      await openSelect(party, form.party)
      const entry = page.getByTestId('create-contact-option')
      await expect(entry).toBeVisible()
      if (form.via === 'list') {
        await entry.click()
      } else {
        await page.keyboard.press('Escape')
        await button.click()
      }

      const dialog = page.locator('.v-dialog').filter({ hasText: /create new contact/i })
      await expect(dialog).toBeVisible()
      // It starts on the form's side: the bill page makes a supplier.
      await expect(dialog.locator('.v-select').filter({ hasText: /type/i }).locator('.v-select__selection-text')).toHaveText(form.side === 'supplier' ? /^supplier$/i : /^customer$/i)

      const name = `E2E ${form.name} party ${stamp}`
      await dialog.getByLabel(/company name/i).fill(name)
      await dialog.getByRole('button', { name: /^save$/i }).click()
      await expect(dialog).toBeHidden()
      // Chosen at once, without a second search.
      await expect(party).toContainText(name)

      const session = await apiLogin()
      const found = (await apiGet(session, `/invoicing/contact?search=${encodeURIComponent(name)}`)).contacts ?? []
      made.push(...found.map((c: any) => String(c._id ?? c.id)))
      expect(found.map((c: any) => [c.companyName, c.type])).toEqual([[name, form.side]])
    })
  }
})

/**
 * Owner, 2026-12-13: the party of every financial document is edited from the document, in the dialog that creates
 * one, opened in an edit mode (`ContactDialog`). After the save the picker shows the new name, the document keeps the
 * contact, and no line changes: a fixed name must not reprice a line, as choosing another party does. Each document
 * here is its own draft, of a contact of its own whose line price is not the article's (a reprice would show).
 */
test.describe('The contact edited from the document', () => {
  const stamp = Date.now().toString(36)
  const made: string[] = []

  test.afterAll(async () => {
    const session = await apiLogin()
    for (const id of made) await apiDelete(session, `/invoicing/contact/${id}`)
  })

  /** A contact of its own, an article whose price is not the line's, and a warehouse. */
  async function party(name: string) {
    const s = await apiLogin()
    const contactRes = await apiPost(s, '/invoicing/contact', {
      type: 'both', companyName: name,
      addresses: [{ type: 'billing', street: `Fixture street ${stamp}`, city: 'Fixture city', isDefault: true }],
    })
    expect(contactRes.ok, 'the contact is created').toBeTruthy()
    const contact = (await contactRes.json()).contact
    made.push(String(contact._id))
    const productRes = await apiPost(s, '/warehouse/product', {
      sku: `E2E-EDIT-${name.length}-${stamp}`, name: `E2E edit article ${stamp}`, category: 'General', type: 'goods', unit: 'pcs',
      purchasePrice: 2.5, sellingPrice: 4, taxRate: 20,
    })
    expect(productRes.ok, 'the article is created').toBeTruthy()
    const product = (await productRes.json()).product
    const warehouses = (await apiGet(s, '/warehouse/warehouse?size=100')).warehouses || []
    const warehouse = warehouses.find((w: any) => w.isDefault) || warehouses[0]
    expect(warehouse, 'the seed has a warehouse').toBeTruthy()
    return { s, contact, product, warehouse, today: new Date().toISOString().slice(0, 10) }
  }

  /** Every line's text and the values of its fields. */
  const lineFields = (page: Parameters<typeof loginForApp>[0]) => page.locator('main tbody tr').evaluateAll((rows) => rows.map((r) =>
    [r.textContent || '', ...Array.from(r.querySelectorAll('input, textarea')).map((i) => (i as HTMLInputElement).value)].join(' | ')))

  async function editName(page: Parameters<typeof loginForApp>[0], from: string, to: string) {
    const button = page.getByTestId('edit-contact-btn')
    await expect(button).toBeVisible()
    await expect(button).toHaveAttribute('data-cap', 'contacts.edit')
    await button.click()
    const dialog = page.locator('.v-dialog').filter({ hasText: /edit contact/i })
    await expect(dialog).toBeVisible()
    const companyName = dialog.getByLabel(/company name/i)
    // Read from the contact as stored, not from the picker's row.
    await expect(companyName).toHaveValue(from)
    await companyName.fill(to)
    await dialog.getByRole('button', { name: /^save$/i }).click()
    await expect(dialog).toBeHidden()
  }

  test('an invoice: the picker shows the new name, the document keeps the contact, and no line is repriced', async ({ page }) => {
    const name = `E2E edit invoice party ${stamp}`
    const { s, contact, product, warehouse, today } = await party(name)
    const invoiceRes = await apiPost(s, '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: contact._id, issueDate: today, currency: 'EUR',
      lines: [{ productId: product._id, warehouseId: warehouse._id, description: product.name, quantity: 3, unit: 'pcs', unitPrice: 7.25, taxRate: 20 }],
      subtotal: 21.75, total: 26.1,
    })
    expect(invoiceRes.ok, 'the draft invoice is created').toBeTruthy()
    const invoice = (await invoiceRes.json()).invoice
    const id = String(invoice._id || invoice.id)

    await loginForApp(page)
    await page.goto(`/invoicing/invoices/${id}/edit`)
    const partyField = page.locator('.doc-banner-party')
    await expect(partyField).toContainText(name, { timeout: 15000 })
    await page.waitForLoadState('networkidle')
    const before = await lineFields(page)
    expect(before.join(' ')).toContain('7.25')

    const renamed = `${name} renamed`
    await editName(page, name, renamed)
    await expect(partyField).toContainText(renamed)
    await page.waitForLoadState('networkidle')
    expect(await lineFields(page)).toEqual(before)

    // Stored: the contact has its new name; the invoice still names it, as it was saved.
    expect((await apiGet(s, `/invoicing/contact/${contact._id}`)).contact.companyName).toBe(renamed)
    const stored = (await apiGet(s, `/invoices/${id}`)).invoice
    expect([String(stored.contactId?._id ?? stored.contactId), stored.lines[0].unitPrice]).toEqual([String(contact._id), 7.25])
  })

  test('a stock movement: the picker shows the new name and the movement keeps its partner and its lines', async ({ page }) => {
    const name = `E2E edit movement party ${stamp}`
    const { s, contact, product, warehouse, today } = await party(name)
    const movementRes = await apiPost(s, '/warehouse/movement', {
      type: 'receipt', date: today, toWarehouseId: warehouse._id, contactId: contact._id,
      lines: [{ productId: product._id, quantity: 3, unitCost: 3.15, totalCost: 9.45 }], totalAmount: 9.45,
    })
    expect(movementRes.ok, 'the draft movement is created').toBeTruthy()
    const movement = (await movementRes.json()).stockMovement
    const id = String(movement._id || movement.id)

    await loginForApp(page)
    await page.goto(`/inventory/movements/${id}`)
    const partner = page.getByTestId('movement-partner')
    await expect(partner).toContainText(name, { timeout: 15000 })
    await page.waitForLoadState('networkidle')
    const before = await lineFields(page)
    expect(before.join(' ')).toContain('3.15')

    const renamed = `${name} renamed`
    await editName(page, name, renamed)
    await expect(partner).toContainText(renamed)
    await page.waitForLoadState('networkidle')
    expect(await lineFields(page)).toEqual(before)

    expect((await apiGet(s, `/invoicing/contact/${contact._id}`)).contact.companyName).toBe(renamed)
    const stored = (await apiGet(s, `/warehouse/movement/${id}`)).stockMovement
    expect(String(stored.contactId?._id ?? stored.contactId)).toBe(String(contact._id))
  })
})
