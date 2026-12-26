import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { signInForUx } from './helpers/ux-budget'
import { apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'
import { draftDocument } from './helpers/draft-document'
import { collectDownloads, printDialog } from './helpers/form-action-bars'
import { listGeometry } from './helpers/list-geometry'

/**
 * A document's companion documents in the Bulgarian UI (owner, 2026-12-03): „Декларация за съответствие"
 * (CERT-…) and „Приемо-предавателен протокол" (PPP-…).
 *
 *   - Since FR-35 (2026-12-21) a proforma, an offer and a cash sale keep them one per document; a sales invoice, a
 *     credit and a debit note have them by their deliveries (`deliveries.spec`), and the old print issues such a
 *     document none (409 `companion_by_delivery`).
 *   - The Print dialog of a proforma says, under each box, the number the document already carries for it, or that the
 *     first print gives one.
 *   - A companion downloads under its own number, and a reprint is the same document: the same number, the same file
 *     name, nothing drawn from the series.
 *   - The sales list shows, in its column „Свързани документи", a badge counting an invoice's deliveries and
 *     certificates in place of the two numbers, under the document a row was made from when it has one; the list still
 *     fits 1366 px with its rows one line tall (FR-22.23). A column of their own did not: its header alone took 127 px.
 *
 * The numbering itself (first print, reprint, concurrent prints, edits and copies that cannot set one) is held against
 * the routes in `integration/companion-documents.flow`; this spec holds the screens to it.
 */
test.use({ viewport: { width: 1366, height: 768 } })

const API = process.env.BASE_URL || 'http://localhost:4001'
const NOT_YET = 'Още няма номер: дава се при първия печат'
const CERT = /^CERT-\d{4}-\d{5}$/
const PPP = /^PPP-\d{4}-\d{5}$/

/** An issued sales invoice, made through the API; answers its id and its issued number. */
async function issuedInvoice(session: ApiSession): Promise<{ id: string; number: string }> {
  const draft = await draftDocument('invoice', 'outgoing', `E2E companion ${Date.now().toString(36)}`)
  const sent = await apiPost(session, `/invoices/${draft.id}/send`, {})
  expect(sent.status, `issue: ${sent.status}`).toBeLessThan(300)
  const { invoice } = await apiGet(session, `/invoices/${draft.id}`)
  expect(invoice.status).not.toBe('draft')
  return { id: draft.id, number: invoice.invoiceNumber }
}

/** A companion asked of the old print through the API, as the Print dialog of a proforma asks for it. */
function oldPrint(session: ApiSession, id: string, doc: 'certificate' | 'ppprotocol'): Promise<Response> {
  return fetch(`${API}/api/org/${session.orgId}/invoicing/export/${id}?format=xlsx&doc=${doc}&locale=bg`, {
    headers: { Authorization: `Bearer ${session.token}` },
  })
}

/** FR-35: a delivery of everything on the invoice, with its PPP and a certificate over it; answers both numbers. */
async function deliveredWithCertificate(session: ApiSession, id: string): Promise<{ ppp: string; cert: string }> {
  const { lines } = await apiGet(session, `/invoices/${id}/deliveries`)
  const res = await apiPost(session, '/invoicing/deliveries', {
    invoiceId: id,
    lines: lines.filter((l: any) => l.remaining > 0).map((l: any) => ({ lineId: l.lineId, quantity: l.remaining })),
    withCertificate: true,
  })
  expect(res.status, `delivery: ${res.status}`).toBeLessThan(300)
  const made = await res.json()
  return { ppp: made.delivery.pppNumber, cert: made.certificate.number }
}

/** An issued proforma, made through the API; answers its id and its issued number. */
async function issuedProforma(session: ApiSession): Promise<{ id: string; number: string }> {
  const draft = await draftDocument('proforma', 'outgoing', `E2E companion PRF ${Date.now().toString(36)}`)
  expect((await apiPost(session, `/invoices/${draft.id}/send`, {})).status).toBeLessThan(300)
  return { id: draft.id, number: (await apiGet(session, `/invoices/${draft.id}`)).invoice.invoiceNumber }
}

/** An invoice made from an issued proforma, itself issued: its row names the proforma. Answers its id and number. */
async function invoiceFromProforma(session: ApiSession): Promise<{ id: string; number: string; proforma: string }> {
  const draft = await draftDocument('proforma', 'outgoing', `E2E companion PRF ${Date.now().toString(36)}`)
  expect((await apiPost(session, `/invoices/${draft.id}/send`, {})).status).toBeLessThan(300)
  const proforma = (await apiGet(session, `/invoices/${draft.id}`)).invoice.invoiceNumber
  const converted = await apiPost(session, `/invoices/${draft.id}/convert`, {})
  expect(converted.status, `convert: ${converted.status}`).toBeLessThan(300)
  const made = (await converted.json()).invoice
  const id = String(made._id || made.id)
  expect((await apiPost(session, `/invoices/${id}/send`, {})).status).toBeLessThan(300)
  return { id, number: (await apiGet(session, `/invoices/${id}`)).invoice.invoiceNumber, proforma }
}

/** The numbers the document stores for its companions. */
async function stored(session: ApiSession, id: string) {
  const { invoice } = await apiGet(session, `/invoices/${id}`)
  return { certificate: invoice.certificateNumber ?? null, ppprotocol: invoice.ppProtocolNumber ?? null }
}

test.describe('companion documents (Bulgarian UI)', () => {
  test('a proforma\'s Print dialog says each one\'s number: the first print gives it, a reprint keeps it and its file name', async ({ page }) => {
    const session = await apiLogin()
    const inv = await issuedProforma(session)
    await signInForUx(page)
    const downloads = collectDownloads(page)
    await page.goto(`/invoicing/proforma/${inv.id}/edit`, { waitUntil: 'networkidle' })

    await page.getByTestId('print-options').click()
    const dialog = printDialog(page)
    await expect(dialog).toBeVisible()
    // Never printed: neither has a number yet, and the dialog says when one comes.
    await expect(dialog.getByTestId('companion-number-certificate')).toHaveText(NOT_YET)
    await expect(dialog.getByTestId('companion-number-ppprotocol')).toHaveText(NOT_YET)

    // The first print of the declaration (in Excel: the same numbering, no PDF renderer needed).
    await dialog.getByRole('radio', { name: /excel/i }).check()
    await dialog.getByRole('checkbox', { name: 'Декларация за съответствие' }).check()
    await dialog.getByTestId('export-confirm').click()
    await expect.poll(() => downloads.length, { timeout: 60000 }).toBe(2)
    const first = await stored(session, inv.id)
    expect(first.certificate).toMatch(CERT)
    expect(first.ppprotocol).toBeNull()
    // The document under its number, the declaration under its own.
    expect(downloads.map((d) => d.suggestedFilename())).toEqual([`${inv.number}.xlsx`, `${first.certificate}.xlsx`])

    // Opened again, the dialog names it at once: the print said the number.
    await page.getByTestId('print-options').click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('companion-number-certificate')).toContainText(first.certificate)
    await expect(dialog.getByTestId('companion-number-ppprotocol')).toHaveText(NOT_YET)

    // A reprint: the same declaration, under the same number and the same file name.
    await dialog.getByRole('checkbox', { name: 'Декларация за съответствие' }).check()
    await dialog.getByTestId('export-confirm').click()
    await expect.poll(() => downloads.length, { timeout: 60000 }).toBe(4)
    expect(downloads[3].suggestedFilename()).toBe(`${first.certificate}.xlsx`)
    expect(await stored(session, inv.id)).toEqual(first)

    // Read again from the document after a reload.
    await page.reload({ waitUntil: 'networkidle' })
    await page.getByTestId('print-options').click()
    await expect(dialog.getByTestId('companion-number-certificate')).toContainText(first.certificate)
  })

  test('an invoice\'s first CERT/PPP comes by a delivery: the old print refuses it, and the list shows the deliveries badge', async ({ page }) => {
    const session = await apiLogin()
    const printed = await issuedInvoice(session)
    // FR-35: the old print issues an invoice no number; its first protocol and certificate come by a delivery.
    for (const doc of ['certificate', 'ppprotocol'] as const) {
      const refused = await oldPrint(session, printed.id, doc)
      expect(refused.status).toBe(409)
      expect((await refused.json()).code).toBe('companion_by_delivery')
    }
    const { cert, ppp } = await deliveredWithCertificate(session, printed.id)
    expect(cert).toMatch(CERT)
    expect(ppp).toMatch(PPP)
    // The fullest cell: the proforma an invoice was made from, and its deliveries badge under it.
    const dense = await invoiceFromProforma(session)
    await deliveredWithCertificate(session, dense.id)
    const plain = await issuedInvoice(session)

    await signInForUx(page)
    // The list opens on the number, the highest first, and the three just issued hold the highest of the issued: all
    // three are on its first page once the drafts, which come first (#1296), are filtered out.
    await page.goto('/invoicing/invoices?status=sent', { waitUntil: 'networkidle' })
    const head = page.locator('.v-data-table thead')
    await expect(head).toContainText('Свързани документи')
    await expect(head).not.toContainText('Допълнителни документи')
    const row = (number: string) => page.locator('.v-data-table tbody tr').filter({ hasText: number })
    // A delivery and a certificate: the badge counts both; the invoice-level numbers are no links of the row any more.
    await expect(row(printed.number).getByTestId('deliveries-badge')).toHaveText('2')
    await expect(row(printed.number).locator('[data-testid^="companion-"]')).toHaveCount(0)
    await expect(row(plain.number)).toHaveCount(1)
    await expect(row(plain.number).getByTestId('deliveries-badge')).toHaveText('0')
    await expect(row(dense.number).getByRole('link', { name: dense.proforma })).toBeVisible()
    await expect(row(dense.number).getByTestId('deliveries-badge')).toHaveText('2')

    // With the cells filled, the list still fits a laptop, and two documents stacked keep a row as tall as one.
    const geo = await listGeometry(page)
    expect(geo.hidden, 'no sideways scroll at 1366 px').toBeLessThanOrEqual(1)
    expect(geo.tallest, 'every row is one line tall').toBeLessThan(2 * geo.lineHeight)
    const height = (number: string) => row(number).evaluate((tr) => (tr as HTMLElement).offsetHeight)
    expect(await height(dense.number), 'two stacked: as tall as a row with one').toBe(await height(plain.number))

    // The badge opens the deliveries: each protocol and certificate downloads as a PDF named by its number, the same
    // document on every click.
    await row(printed.number).getByTestId('deliveries-badge').click()
    const panel = page.getByTestId('document-deliveries-dialog')
    for (const [number, testId] of [[ppp, 'delivery-print-'], [cert, 'certificate-print-'], [ppp, 'delivery-print-']] as const) {
      const download = page.waitForEvent('download')
      const target = testId === 'certificate-print-' ? panel.getByTestId(`${testId}${cert}`) : panel.locator(`[data-testid^="${testId}"]`).first()
      await target.click()
      const file = await download
      expect(file.suggestedFilename()).toBe(`${number}.pdf`)
      expect(readFileSync((await file.path())!).subarray(0, 4).toString()).toBe('%PDF')
    }

    // The documents carry no number of the old print: theirs are their deliveries'.
    expect(await stored(session, printed.id)).toEqual({ certificate: null, ppprotocol: null })
    expect(await stored(session, plain.id)).toEqual({ certificate: null, ppprotocol: null })
  })
})
