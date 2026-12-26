import { test, expect, type Page } from '@playwright/test'
import { rowOf } from './helpers/row-actions'
import { signInForUx } from './helpers/ux-budget'
import { activeContact, apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'
import { collectDownloads, printDialog } from './helpers/form-action-bars'

/**
 * FR-35 (#1437) §6, in the Bulgarian UI: a sales invoice handed over in two goes.
 *
 *   1. Its Print dialog makes the first, PARTIAL delivery with its protocol (PPP), printed with the invoice, each file
 *      named by its own number.
 *   2. Its Deliveries button adds a second delivery for the rest, and a certificate (CERT) over both.
 *   3. The sales list's badge counts them (two deliveries, one certificate) and opens them all.
 *   4. A storno of one delivery from there says first that it reverses the certificate covering it, and does.
 *
 * And (#1620) an invoice whose void did not reverse its deliveries: the list and its page say so, and one press on
 * either finishes it.
 *
 * The rules themselves (over-delivery, tenancy, numbering, R7) are held against the routes in
 * `integration/deliveries.flow`; this spec holds the screens to them.
 */
test.use({ viewport: { width: 1366, height: 768 } })

const PPP = /^PPP-\d{4}-\d{5}$/
const CERT = /^CERT-\d{4}-\d{5}$/

/** An issued invoice of one line of 4 pieces, paid by bank transfer (which requires delivery by default, R6). */
async function issuedInvoice(session: ApiSession): Promise<{ id: string; number: string }> {
  const contact = await activeContact(session, 'customer')
  expect(contact, 'a seeded, active customer').toBeTruthy()
  const made = await apiPost(session, '/invoices', {
    type: 'invoice',
    direction: 'outgoing',
    contactId: contact._id,
    issueDate: new Date().toISOString().split('T')[0],
    currency: 'EUR',
    exchangeRate: 1,
    paymentMethod: 'bank_transfer',
    lines: [{ description: `E2E delivery ${Date.now().toString(36)}`, quantity: 4, unit: 'pcs', unitPrice: 25, discount: 0, taxRate: 20, taxAmount: 20, lineTotal: 120 }],
    subtotal: 100,
    discountTotal: 0,
    taxTotal: 20,
    total: 120,
  })
  expect(made.status, `draft: ${made.status}`).toBeLessThan(300)
  const { invoice } = await made.json()
  const id = String(invoice._id || invoice.id)
  const sent = await apiPost(session, `/invoices/${id}/send`, {})
  expect(sent.status, `issue: ${sent.status}`).toBeLessThan(300)
  return { id, number: (await apiGet(session, `/invoices/${id}`)).invoice.invoiceNumber }
}

/** What the document's deliveries read now (`GET /invoices/:id/deliveries`). */
const deliveriesOf = (session: ApiSession, id: string) => apiGet(session, `/invoices/${id}/deliveries`)

const deliveriesDialog = (page: Page) => page.getByTestId('document-deliveries-dialog')

test.describe('deliveries of a sales invoice (FR-35)', () => {
  test('a partial delivery from the Print dialog, the rest with a certificate over both, the badge, a storno', async ({ page }) => {
    test.setTimeout(180_000)
    const session = await apiLogin()
    const inv = await issuedInvoice(session)
    await signInForUx(page)
    const downloads = collectDownloads(page)

    // ── 1. Print with a delivery of 1 of the 4: the invoice, then its PPP, in Excel (no PDF renderer needed) ──
    await page.goto(`/invoicing/invoices/${inv.id}/edit`, { waitUntil: 'networkidle' })
    await page.getByTestId('print-options').click()
    const dialog = printDialog(page)
    await expect(dialog).toBeVisible()
    // An invoice's protocols and certificates are its deliveries': no old CERT/PPP boxes.
    await expect(dialog.getByTestId('companion-number-certificate')).toHaveCount(0)
    await dialog.getByRole('radio', { name: /excel/i }).check()
    await dialog.getByTestId('print-delivery-create').locator('input').check()
    await dialog.getByTestId('print-delivery-lines-toggle').click()
    const qty = dialog.getByTestId('delivery-qty-0').locator('input')
    await expect(qty).toHaveValue('4')
    await qty.fill('1')
    await qty.blur()
    await dialog.getByTestId('export-confirm').click()
    await expect.poll(() => downloads.length, { timeout: 60000 }).toBe(2)

    let state = await deliveriesOf(session, inv.id)
    expect(state.deliveryStatus).toBe('partial')
    expect(state.deliveryCount).toBe(1)
    expect(state.certificateCount).toBe(0)
    const first = state.deliveries[0]
    expect(first.pppNumber).toMatch(PPP)
    expect(first.lines.map((l: any) => l.quantity)).toEqual([1])
    expect(downloads.map((d) => d.suggestedFilename())).toEqual([`${inv.number}.xlsx`, `${first.pppNumber}.xlsx`])

    // ── 2. The form's Deliveries button: the rest, then a certificate over both ──
    await page.getByTestId('document-deliveries').first().click()
    const panel = deliveriesDialog(page)
    await expect(panel).toBeVisible()
    await expect(panel.getByTestId(`delivery-row-${first.number}`)).toBeVisible()
    await expect(panel.getByTestId('document-delivery-required')).toBeVisible()
    await panel.getByTestId('delivery-add').click()
    const create = page.getByTestId('delivery-create-dialog')
    await expect(create).toBeVisible()
    // What remains, by default: the 3 not delivered yet.
    await expect(create.getByTestId('delivery-qty-0').locator('input')).toHaveValue('3')
    await create.getByTestId('delivery-received-by').locator('input').fill('Иван Петров')
    await create.getByTestId('delivery-print-after').locator('input').uncheck()
    await create.getByTestId('delivery-create-confirm').click()
    await expect(create).toBeHidden()

    state = await deliveriesOf(session, inv.id)
    expect(state.deliveryStatus).toBe('full')
    const second = state.deliveries.find((d: any) => d._id !== first._id)
    expect(second.receivedBy).toBe('Иван Петров')
    await expect(panel.getByTestId(`delivery-row-${second.number}`)).toBeVisible()
    await expect(panel.getByTestId('document-delivery-required')).toHaveCount(0)
    // Nothing remains: no new delivery is offered.
    await expect(panel.getByTestId('delivery-add')).toHaveCount(0)

    await panel.getByTestId('certificate-add').click()
    await expect(panel.getByTestId(`certificate-pick-${first.number}`).locator('input')).toBeChecked()
    await expect(panel.getByTestId(`certificate-pick-${second.number}`).locator('input')).toBeChecked()
    const certified = page.waitForResponse((r) => r.url().endsWith('/invoicing/delivery-certificates') && r.request().method() === 'POST')
    await panel.getByTestId('certificate-pick-confirm').click()
    expect((await certified).status()).toBeLessThan(300)
    state = await deliveriesOf(session, inv.id)
    expect(state.certificateCount).toBe(1)
    const cert = state.certificates[0]
    expect(cert.number).toMatch(CERT)
    expect(cert.deliveryIds.map(String).sort()).toEqual([first._id, second._id].map(String).sort())
    await expect(panel.getByTestId(`certificate-row-${cert.number}`)).toBeVisible()
    await page.keyboard.press('Escape')

    // ── 3. The sales list: the badge counts 2 deliveries + 1 certificate and opens them ──
    await page.goto('/invoicing/invoices?status=sent', { waitUntil: 'networkidle' })
    const row = page.locator('.v-data-table tbody tr').filter({ hasText: inv.number })
    const badge = row.getByTestId('deliveries-badge')
    await expect(badge).toHaveText('3')
    // The invoice-level CERT/PPP links are gone: they live in the dialog.
    await expect(row.locator('[data-testid^="companion-"]')).toHaveCount(0)
    await badge.click()
    const listPanel = deliveriesDialog(page)
    await expect(listPanel.getByTestId(`delivery-row-${first.number}`)).toContainText(first.pppNumber)
    await expect(listPanel.getByTestId(`delivery-row-${second.number}`)).toContainText(cert.number)
    await expect(listPanel.getByTestId(`certificate-row-${cert.number}`)).toBeVisible()

    // ── 4. A storno of the first delivery says it takes the certificate with it, and does ──
    await listPanel.getByTestId(`delivery-storno-${first.number}`).click()
    const storno = page.getByTestId('delivery-storno-dialog')
    await expect(storno.getByTestId('delivery-storno-warning')).toContainText(cert.number)
    await expect(storno.getByTestId('delivery-storno-confirm')).toBeDisabled()
    await storno.getByTestId('delivery-storno-reason').locator('textarea').first().fill('Грешен камион')
    await storno.getByTestId('delivery-storno-confirm').click()
    await expect(storno).toBeHidden()

    state = await deliveriesOf(session, inv.id)
    expect(state.deliveries.find((d: any) => d._id === first._id).status).toBe('storno')
    expect(state.certificates.find((c: any) => c._id === cert._id).status).toBe('storno')
    expect(state.deliveryStatus).toBe('partial')
    expect(state.deliveryCount).toBe(1)
    expect(state.certificateCount).toBe(0)
    // The row's badge follows at once: one delivery left, and required again (bank transfer, not full).
    await page.keyboard.press('Escape')
    await expect(badge).toHaveText('1')
    await expect(badge).toHaveClass(/text-warning/)
  })

  /**
   * An issued invoice, wholly delivered with a certificate, that the page is told is voided: what a void whose storno of
   * the deliveries failed leaves (`integration/deliveries.flow` makes that one in the database, and holds the route to
   * finishing it). Only the reads are told so: a press on the screen reaches the real route, which voids the invoice
   * and reverses its deliveries, and from then on every read is the server's.
   */
  async function halfVoided(page: Page, session: ApiSession) {
    const inv = await issuedInvoice(session)
    const [line] = (await deliveriesOf(session, inv.id)).lines
    const made = await apiPost(session, '/invoicing/deliveries', { invoiceId: inv.id, lines: [{ lineId: line.lineId, quantity: 4 }], withCertificate: true })
    expect(made.status, `delivery: ${made.status}`).toBeLessThan(300)
    let told = true
    const presses: number[] = []
    let refuseNext = false
    await page.route((url) => /\/api\/org\/[^/]+\/invoices(\/[^/]+)?$/.test(url.pathname), async (route) => {
      if (route.request().method() !== 'GET' || !told) return route.fallback()
      const response = await route.fetch()
      const body = await response.json().catch(() => null)
      for (const doc of [body?.invoice, ...(body?.invoices ?? [])]) if (String(doc?._id ?? doc?.id) === inv.id) doc.status = 'voided'
      await route.fulfill({ response, json: body })
    })
    await page.route(`**/invoices/${inv.id}/void`, async (route) => {
      if (refuseNext) {
        refuseNext = false
        presses.push(409)
        return route.fulfill({ status: 409, json: { code: 'deliveries_not_reversed', message: `${inv.number} is voided, but its deliveries were not reversed. Void it again to reverse them.` } })
      }
      const response = await route.fetch()
      told = false
      presses.push(response.status())
      await route.fulfill({ response })
    })
    return { ...inv, presses, refuseOnce: () => { refuseNext = true } }
  }

  /** The void is finished: the invoice voided, its one delivery and its certificate reversed. */
  async function expectFinished(session: ApiSession, id: string) {
    const state = await deliveriesOf(session, id)
    expect([state.invoice.status, state.deliveryCount, state.certificateCount]).toEqual(['voided', 0, 0])
    expect([...state.deliveries, ...state.certificates].map((x: any) => x.status)).toEqual(['storno', 'storno'])
  }

  test('a void whose deliveries still stand: the list says so, and one press finishes it', async ({ page }) => {
    test.setTimeout(120_000)
    const session = await apiLogin()
    await signInForUx(page)
    const inv = await halfVoided(page, session)
    await page.goto(`/invoicing/invoices?q=${inv.number}`, { waitUntil: 'networkidle' })
    const row = rowOf(page, inv.number)
    await expect(row.getByTestId('void-unfinished')).toContainText('Доставките са в сила')

    // Refused again: it is said, and the row still offers it.
    inv.refuseOnce()
    await row.getByTestId('void-finish').click()
    await expect(page.getByText('its deliveries were not reversed')).toBeVisible()
    await expect(row.getByTestId('void-finish')).toBeEnabled()

    await row.getByTestId('void-finish').click()
    await expect(row.getByTestId('void-unfinished')).toHaveCount(0)
    await expect(row.getByTestId('deliveries-badge')).toHaveCount(0)
    expect(inv.presses).toEqual([409, 200])
    await expectFinished(session, inv.id)
  })

  test('and so does its page', async ({ page }) => {
    test.setTimeout(120_000)
    const session = await apiLogin()
    await signInForUx(page)
    const inv = await halfVoided(page, session)
    await page.goto(`/invoicing/invoices/${inv.id}/edit`, { waitUntil: 'networkidle' })
    const alert = page.getByTestId('void-unfinished')
    await expect(alert).toContainText('Документът е анулиран, но доставките му още са в сила.')
    await alert.getByTestId('void-finish').click()
    await expect(alert).toHaveCount(0)
    expect(inv.presses).toEqual([200])
    await expectFinished(session, inv.id)

    // Finished, it offers nothing, however it is opened.
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByTestId('document-deliveries').first()).toBeVisible()
    await expect(page.getByTestId('void-unfinished')).toHaveCount(0)
  })
})
