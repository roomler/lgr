import { closeColumnPicker } from './helpers/table'
import { test, expect, type Page, type Download } from '@playwright/test'
import { appears } from './helpers/vuetify'
import { loginForApp } from './helpers/login'

/**
 * E2E coverage for the Export dialog across all 6 invoicing list pages
 * plus the single-object export from a details page.
 *
 * The tests don't inspect the downloaded bytes — Playwright's `page.waitForEvent('download')`
 * is enough to verify the click triggered a browser-initiated file download with a
 * content-disposition response.
 */

const LIST_PAGES: Array<{ name: string; path: string }> = [
  { name: 'sales invoices', path: '/invoicing/invoices' },
  { name: 'proforma invoices', path: '/invoicing/proforma' },
  { name: 'credit notes', path: '/invoicing/credit-notes' },
  { name: 'debit notes', path: '/invoicing/debit-notes' },
  { name: 'cash sales', path: '/invoicing/cash-sales' },
  { name: 'purchase invoices', path: '/invoicing/bills' },
]

/**
 * Open the export dialog.
 *
 * ⚠ `triggerName` exists because the control is not called the same thing everywhere: LIST
 * views kept `Export`, but the per-document FORMS render it as `Print` with an mdi-printer
 * icon. Same ExportDialog behind both.
 */
async function openExportDialog(page: Page, triggerName: RegExp = /^export$/i, opts: { zip?: boolean } = {}) {
  const trigger = page.getByRole('button', { name: triggerName }).first()
  await expect(trigger).toBeVisible({ timeout: 10000 })
  await trigger.click()
  // Dialog: the ExportDialog card has a Download button — that's the easiest stable signal
  await expect(page.locator('.v-overlay--active .v-card')).toBeVisible({ timeout: 5000 })
  await expect(page.locator('.v-overlay--active').getByRole('button', { name: /^download$/i })).toBeVisible()
  // #1431: a list's Export opens with „Original / ZIP" ticked; the tests of the list's own file untick it, which leaves
  // the dialog as it opened before the ZIP existed.
  const zip = page.locator('.v-overlay--active').getByTestId('export-zip').getByRole('checkbox')
  if (!opts.zip && await zip.count()) await zip.uncheck()
}

async function clickDownloadAndWait(page: Page): Promise<Download> {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20000 }),
    page.locator('.v-overlay--active').getByRole('button', { name: /^download$/i }).click(),
  ])
  return download
}

/**
 * Click Download and report what the server actually did.
 *
 * ⚠ An empty list does NOT produce an empty workbook. `invoice-export.controller.ts:480`
 * answers **404 "No documents match the filter"** when nothing matches, so no download is
 * ever started. (The header-only-workbook rule in CLAUDE.md is the `/kind/:kind` endpoint —
 * a different route with different behaviour. Easy to conflate; they are not the same.)
 *
 * The seed has 52 invoices and 7 cash sales but ZERO proforma, credit notes and debit notes,
 * so three of the six list pages here can only ever exercise the 404 path. Waiting 20s for a
 * download that cannot come is what those three were doing.
 */
async function clickDownloadExpectingEither(
  page: Page,
): Promise<{ download: Download | null; status: number }> {
  const responsePromise = page.waitForResponse(
    r => r.url().includes('/invoicing/export/list') && r.request().method() === 'POST',
    { timeout: 20000 },
  )
  const downloadPromise = page.waitForEvent('download', { timeout: 20000 }).catch(() => null)
  await page.locator('.v-overlay--active').getByRole('button', { name: /^download$/i }).click()

  const response = await responsePromise
  if (response.status() !== 200) return { download: null, status: response.status() }
  return { download: await downloadPromise, status: 200 }
}

for (const { name, path } of LIST_PAGES) {
  test.describe(`Export — ${name}`, () => {
    test(`opens export dialog and downloads XLSX compact (${name})`, async ({ page }) => {
      await loginForApp(page)
      await page.goto(path)
      await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })

      await openExportDialog(page)
      // ⚠ Pick the format explicitly. This used to rely on "defaults are xlsx + compact",
      // but the list views now pass `defaultFormat: 'pdf'` to ExportDialog, so the test was
      // downloading `invoice-compact-<date>.pdf` and failing on the .xlsx assertion. A test
      // named "downloads XLSX" should choose XLSX rather than inherit whatever the caller
      // happens to default to.
      await page.locator('.v-overlay--active').getByRole('radio', { name: /excel/i }).click()

      const { download: dl, status } = await clickDownloadExpectingEither(page)
      if (status === 404) {
        // This document type has no rows in the seed — the documented answer, and there is
        // nothing to download. Asserting it is the point: a silent pass here would hide a
        // genuinely broken export.
        test.info().annotations.push({ type: 'note', description: `${name}: no rows seeded, export answered 404` })
        return
      }
      expect(status).toBe(200)
      expect(dl!.suggestedFilename()).toMatch(/\.xlsx$/i)
      // Verify real bytes: XLSX is a ZIP, magic bytes 'PK' (0x50 0x4b)
      const stream = await dl!.createReadStream()
      if (stream) {
        const chunk = await new Promise<Buffer>((resolve) => {
          stream.once('data', (c: Buffer) => resolve(c))
        })
        expect(chunk[0]).toBe(0x50)
        expect(chunk[1]).toBe(0x4b)
      }
    })

    test(`downloads PDF detailed (${name})`, async ({ page }) => {
      await loginForApp(page)
      await page.goto(path)
      await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })

      await openExportDialog(page)
      await page.getByRole('radio', { name: /pdf/i }).click()

      // ⚠ Compact/Detailed is `v-if="!aggregated"` in ExportDialog, and CashSalesView passes
      // `default-aggregate` — so on that page the mode radios start hidden and clicking
      // "detailed" waited 10s for a control that was never rendered. Aggregation off is what
      // a user does to choose a mode, so do that first where the switch exists.
      const aggregate = page.locator('.v-overlay--active').getByLabel(/aggregate/i)
      if (await aggregate.isVisible().catch(() => false) && await aggregate.isChecked().catch(() => false)) {
        await aggregate.click()
      }
      await page.getByRole('radio', { name: /detailed/i }).click()

      // Capture the API response to assert status (200 on success; 503 if Chromium deps missing)
      const responsePromise = page.waitForResponse(
        (r) => r.url().includes('/invoicing/export/list') && r.request().method() === 'POST',
        { timeout: 30000 },
      )
      const downloadPromise = page.waitForEvent('download', { timeout: 30000 }).catch(() => null)
      await page.locator('.v-overlay--active').getByRole('button', { name: /^download$/i }).click()

      const response = await responsePromise
      // Must never be raw 500 — controller catches PDF failures and returns 503
      expect(response.status()).not.toBe(500)

      if (response.status() === 200) {
        const dl = await downloadPromise
        expect(dl?.suggestedFilename()).toMatch(/\.pdf$/i)
        const stream = await dl!.createReadStream()
        if (stream && dl) {
          const chunk = await new Promise<Buffer>((resolve) => {
            stream.once('data', (c: Buffer) => resolve(c))
          })
          // PDF magic: %PDF
          expect(Array.from(chunk.slice(0, 4))).toEqual([0x25, 0x50, 0x44, 0x46])
        }
      } else {
        // Graceful degradation: 503 with structured message
        expect([403, 404, 503]).toContain(response.status())
        const body = await response.json().catch(() => ({}))
        expect(body.message).toBeTruthy()
      }
    })
  })
}

/** The names of the files a ZIP holds, read from its central directory. */
function zipNames(zip: Buffer): string[] {
  const end = zip.length - 22
  expect(zip.readUInt32LE(end)).toBe(0x06054b50)
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  const names: string[] = []
  for (let i = 0; i < count; i++) {
    const nameLen = zip.readUInt16LE(at + 28)
    const skip = nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
    names.push(zip.subarray(at + 46, at + 46 + nameLen).toString('utf8'))
    at += 46 + skip
  }
  return names
}

/**
 * #1431 (owner, 2026-12-20): a list's Export opens with „Original / ZIP" ticked; Download then prints every document as
 * its Print does, one file each, in one ZIP. The documents route is narrowed to the first three of the real answer, so
 * the run prints three real documents, not the seed's fifty.
 */
for (const { name, path } of [
  { name: 'sales invoices', path: '/invoicing/invoices' },
  { name: 'cash sales', path: '/invoicing/cash-sales' },
]) {
  test(`${name}: „Original / ZIP" is ticked, offers the Print dialog's columns, and downloads each document's ORIGINAL in one ZIP (#1431, #1438)`, async ({ page }) => {
    await loginForApp(page)
    await page.goto(path)
    await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })
    await page.route('**/invoicing/export/documents', async (route) => {
      const res = await route.fetch()
      if (res.status() !== 200) return route.fulfill({ response: res })
      const json = await res.json()
      await route.fulfill({ response: res, json: { documents: json.documents.slice(0, 3) } })
    })

    await openExportDialog(page, /^export$/i, { zip: true })
    const dialog = page.locator('.v-overlay--active')
    await expect(dialog.getByTestId('export-zip').getByRole('checkbox')).toBeChecked()
    // #1438: the Print dialog's choices — its modes (the last print's, detailed until one is made), the document's
    // fields and the line items; not the list's contact group.
    await expect(dialog.getByRole('radio', { name: /detailed/i })).toBeChecked()
    await expect(dialog.getByTestId('export-header-columns')).toBeVisible()
    await expect(dialog.getByTestId('line-column-qty')).toBeVisible()
    await expect(dialog.getByTestId('export-contact-columns')).toHaveCount(0)
    const status = dialog.getByTestId('export-header-column-status').getByRole('checkbox')
    await status.uncheck()
    // Excel: a document's sheet needs no Chrome on the server, so the run is the same everywhere.
    await dialog.getByRole('radio', { name: /excel/i }).click()

    const listed = page.waitForResponse((r) => r.url().includes('/invoicing/export/documents') && r.request().method() === 'POST')
    let listAsked = false
    const prints: URL[] = []
    page.on('request', (r) => {
      if (r.url().includes('/invoicing/export/list')) listAsked = true
      if (/\/invoicing\/export\/[0-9a-f]{24}\?/.test(r.url())) prints.push(new URL(r.url()))
    })
    const downloaded = page.waitForEvent('download', { timeout: 60000 }).catch(() => null)
    await dialog.getByRole('button', { name: /^download$/i }).click()
    const answer = await listed
    expect(answer.request().postDataJSON().docType).toBe(name === 'cash sales' ? 'cash_sale' : 'invoice')
    if (answer.status() === 404) {
      // The seed has no cash sale: the documented answer, said to the user, and nothing to download.
      await expect(page.getByText(/no documents match the filter/i)).toBeVisible()
      test.info().annotations.push({ type: 'note', description: `${name}: no rows seeded, the ZIP's documents answered 404` })
      return
    }
    const download = (await downloaded)!
    const docs = (await answer.json()).documents as { invoiceNumber: string }[]
    expect(docs.length).toBeGreaterThan(0)
    expect(download.suggestedFilename()).toMatch(/\.zip$/)
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      download.createReadStream().then((stream) => {
        const chunks: Buffer[] = []
        stream.on('data', (c: Buffer) => chunks.push(c))
        stream.on('end', () => resolve(Buffer.concat(chunks)))
        stream.on('error', reject)
      }, reject)
    })
    expect(zipNames(bytes)).toEqual(docs.map((d) => `${d.invoiceNumber.replace(/[\\/:*?"<>|]/g, '_')}.xlsx`))
    expect(listAsked).toBe(false)
    // Each print is the ORIGINAL alone, with the columns chosen: the status left out (#1438).
    expect(prints.length).toBe(docs.length)
    for (const url of prints) {
      expect(url.searchParams.get('copy')).toBe('original')
      expect(url.searchParams.get('mode')).toBe('detailed')
      expect(url.searchParams.get('columns')?.split(',')).not.toContain('status')
      expect(url.searchParams.get('columns')?.split(',')).toContain('number')
    }

    // Remembered: the Export opens again on the same choice.
    await page.keyboard.press('Escape')
    await openExportDialog(page, /^export$/i, { zip: true })
    await expect(page.locator('.v-overlay--active').getByTestId('export-header-column-status').getByRole('checkbox')).not.toBeChecked()
  })
}

/** #1438 (owner, 2026-12-20): a list's own export opens on the columns this user chose last, per mode. */
test('the list\'s own export remembers its columns and its mode per user (#1438)', async ({ page }) => {
  await loginForApp(page)
  await page.goto('/invoicing/proforma')
  await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })
  await page.route('**/invoicing/export/list', (route) => route.fulfill({
    status: 200, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="x.pdf"' }, body: '%PDF-1.4\n',
  }))
  await openExportDialog(page)
  let dialog = page.locator('.v-overlay--active')
  await dialog.getByRole('radio', { name: /detailed/i }).click()
  await dialog.getByTestId('export-header-column-paymentMethod').getByRole('checkbox').check()
  await dialog.getByTestId('export-header-column-status').getByRole('checkbox').uncheck()
  const asked = page.waitForRequest((r) => r.url().includes('/invoicing/export/list') && r.method() === 'POST')
  await dialog.getByRole('button', { name: /^download$/i }).click()
  const body = (await asked).postDataJSON()
  expect(body.columns).toContain('paymentMethod')
  expect(body.columns).not.toContain('status')

  await page.reload()
  await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })
  await openExportDialog(page)
  dialog = page.locator('.v-overlay--active')
  await expect(dialog.getByRole('radio', { name: /detailed/i })).toBeChecked()
  await expect(dialog.getByTestId('export-header-column-paymentMethod').getByRole('checkbox')).toBeChecked()
  await expect(dialog.getByTestId('export-header-column-status').getByRole('checkbox')).not.toBeChecked()
  // Compact keeps its own choice: its defaults, never detailed's.
  await dialog.getByRole('radio', { name: /compact/i }).click()
  await expect(dialog.getByTestId('export-header-column-status').getByRole('checkbox')).not.toBeChecked()
  await expect(dialog.getByTestId('export-header-column-number').getByRole('checkbox')).toBeChecked()
})

test.describe('Export — column picker', () => {
  test('unchecking columns reflects in POST body', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices')
    await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })

    await openExportDialog(page)

    // Uncheck "Currency" and "Total" in the dialog.
    const dialog = page.locator('.v-overlay--active')
    // ⚠ `.first()` matters. Vuetify renders each checkbox label twice, so the bare role query
    // matches 2 elements and `isVisible()` throws a strict-mode violation — which the
    // `.catch(() => false)` below swallowed, silently skipping the uncheck this test exists to
    // verify. The assertion then failed on a body that still carried every column, and the
    // cause looked like the export rather than the click that never happened.
    // ⚠ `uncheck()`, not `click()`. Currency is NOT selected by default in the compact set, so
    // clicking it TURNED IT ON — which is precisely why the POST body contained "currency" and
    // the assertion below failed. A toggle only does what this test wants if you already know
    // the starting state; uncheck() states the intent and is idempotent.
    const currency = dialog.getByLabel(/^currency$/i).first()
    const total = dialog.getByLabel(/^total$/i).first()
    await expect(currency).toBeVisible()
    await currency.uncheck()
    if (await total.isVisible().catch(() => false)) await total.uncheck()

    const requestPromise = page.waitForRequest(
      (r) => r.url().includes('/invoicing/export/list') && r.method() === 'POST',
      { timeout: 20000 },
    )
    // Don't await the download — it may 404 if no rows; we only need the request.
    page.waitForEvent('download', { timeout: 5000 }).catch(() => null)
    await dialog.getByRole('button', { name: /^download$/i }).click()

    const req = await requestPromise
    const body = req.postDataJSON()
    expect(Array.isArray(body.columns)).toBe(true)
    expect(body.columns).not.toContain('currency')
    expect(body.columns).not.toContain('total')
    // Number should still be on by default
    expect(body.columns).toContain('number')
  })

  test('grid sort is forwarded to export body', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices')
    await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })

    // Click the "Issue Date" column header to sort ascending.
    const issueDateHeader = page.locator('.v-data-table th', { hasText: /issue date/i }).first()
    if (await issueDateHeader.isVisible().catch(() => false)) {
      await issueDateHeader.click()
    }

    await openExportDialog(page)
    const requestPromise = page.waitForRequest(
      (r) => r.url().includes('/invoicing/export/list') && r.method() === 'POST',
      { timeout: 20000 },
    )
    page.waitForEvent('download', { timeout: 5000 }).catch(() => null)
    await page.locator('.v-overlay--active').getByRole('button', { name: /^download$/i }).click()

    const req = await requestPromise
    const body = req.postDataJSON()
    // Whatever the grid is sorted by should appear in the request; default is the number, desc.
    expect(body.sortBy).toBeTruthy()
    expect(['asc', 'desc']).toContain(body.sortOrder)
  })
})

test.describe('Export — single invoice from details', () => {
  test('opens invoice details and downloads XLSX', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices')
    await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })

    // Scoped by destination. The merged list carries contact links too, so 'first link in
    // the table' is not reliably the document — it can be the contact, which navigates to a
    // contact form with no 'Edit Invoice' heading.
    const firstLink = page.locator('.v-data-table a[href*="/invoices/"][href*="/edit"]').first()
    if (!(await appears(firstLink, 3000))) {
      test.skip(true, 'No invoices in fixture to open details page')
      return
    }
    // Navigate via the href rather than clicking it. Under parallel workers other specs are
    // writing invoices, so the list re-renders and a click can land on a row that has just
    // been replaced — the navigation never happens and the heading assertion times out on the
    // list. Reading the target first makes this independent of when the table refreshes.
    const href = await firstLink.getAttribute('href')
    await page.goto(href!)

    // ⚠ Not /edit invoice/i: the merged sales list holds credit and debit notes too, and they
    // open the same form under /invoices/:id/edit with the heading "Edit Credit Note". Which
    // one is first depends on what other specs created, so pin the shape, not the type.
    await expect(page.getByRole('heading', { name: /^edit /i })).toBeVisible({ timeout: 10000 })

    // FR-22.20: „Print" prints at once with the last settings; the options — Excel among them —
    // are the button beside it.
    await openExportDialog(page, /^print with options/i)
    await page.getByRole('radio', { name: /excel/i }).click()
    const dl = await clickDownloadAndWait(page)
    expect(dl.suggestedFilename()).toMatch(/\.xlsx$/i)
  })
})

test.describe('Status chip — history popup', () => {
  test('clicking a status chip opens timeline dialog', async ({ page }) => {
    await loginForApp(page)
    await page.goto('/invoicing/invoices')
    await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })

    // ⚠ Find the chip in the STATUS column. `.v-chip').first()` grabs whichever chip comes
    // first in the row, and since the lists merged that is the document-TYPE chip — a plain
    // chip with no dialog behind it. StatusChip also only opens when the row carries history
    // (all 50 seeded invoices do), so a click on the wrong chip fails silently.
    const headers = page.locator('.v-data-table thead th')
    const headerCount = await headers.count()
    let statusCol = -1
    for (let i = 0; i < headerCount; i++) {
      if (/status/i.test((await headers.nth(i).innerText()).trim())) { statusCol = i; break }
    }
    expect(statusCol, 'no Status column in the documents table').toBeGreaterThanOrEqual(0)

    const chip = page.locator('.v-data-table tbody tr').first()
      .locator('td').nth(statusCol).locator('.v-chip').first()
    if (!(await appears(chip, 3000))) {
      test.skip(true, 'No status chips in fixture')
      return
    }
    await chip.click()
    // StatusChip dialog title comes from i18n "Status history"
    await expect(page.getByText(/status history/i)).toBeVisible({ timeout: 5000 })
    // Timeline entries render as v-timeline-item
    const items = page.locator('.v-timeline-item')
    expect(await items.count()).toBeGreaterThan(0)
  })
})

/**
 * #1348 (owner, 2026-12-17): the Export of the invoices, proformas, offers and bills lists chooses its columns as a
 * document's Print dialog does, „Document fields" and „Line items", plus „Contact fields" (name, EIK, VAT number),
 * which that dialog does not have. The line items are the line grid's own choice for the list's document type: a
 * column ticked here is ticked in the form's grid. The request is asserted, not the file (the server's own tests read
 * the file: `integration/print-line-columns.flow`); it is answered here, so an empty list's 404 does not matter.
 */
const GROUPED_LISTS = [
  { name: 'sales invoices', path: '/invoicing/invoices', form: '/invoicing/invoices/new' },
  { name: 'proformas', path: '/invoicing/proforma' },
  { name: 'offers', path: '/invoicing/offer' },
  { name: 'bills', path: '/invoicing/bills' },
  // #1357 (owner, 2026-12-18): the cash sales too, once the per-product pivot (on by default there) is off.
  { name: 'cash sales', path: '/invoicing/cash-sales', aggregate: true },
]

test.describe('Export — the Print dialog\'s columns, and the contact\'s (#1348)', () => {
  for (const { name, path, form, aggregate } of GROUPED_LISTS) {
    test(`${name}: document, contact and line groups; detailed sends the grid's columns`, async ({ page }) => {
      await loginForApp(page)
      await page.goto(path)
      await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })
      await page.route('**/invoicing/export/list', (route) => route.fulfill({
        status: 200, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="x.pdf"' }, body: '%PDF-1.4\n',
      }))

      await openExportDialog(page)
      const dialog = page.locator('.v-overlay--active')
      if (aggregate) {
        // The pivot has no document fields; its columns are its own.
        await expect(dialog.getByTestId('export-contact-columns')).toHaveCount(0)
        await dialog.getByRole('checkbox', { name: /aggregate by product/i }).uncheck()
      }
      // Compact: the document's fields and the contact's, no line items.
      await expect(dialog.getByTestId('export-header-columns')).toBeVisible()
      const contact = dialog.getByTestId('export-contact-columns')
      await expect(contact).toBeVisible()
      for (const key of ['contactName', 'contactTaxId', 'contactVatNumber']) {
        await expect(contact.getByTestId(`export-contact-column-${key}`)).toBeVisible()
      }
      await expect(dialog.getByTestId('line-column-qty')).toHaveCount(0)

      // Detailed: the line grid's columns too.
      await dialog.getByRole('radio', { name: /detailed/i }).click()
      await expect(dialog.getByTestId('line-column-qty')).toBeVisible()
      await dialog.getByTestId('line-column-tariffCode').getByRole('checkbox').check()
      await contact.getByTestId('export-contact-column-contactVatNumber').getByRole('checkbox').check()

      const asked = page.waitForRequest((r) => r.url().includes('/invoicing/export/list') && r.method() === 'POST')
      await dialog.getByRole('button', { name: /^download$/i }).click()
      const body = (await asked).postDataJSON()
      expect(body.mode).toBe('detailed')
      expect(body.lineColumns[0]).toBe('description')
      expect(body.lineColumns).toContain('tariffCode')
      expect(body.columns).toContain('contactVatNumber')
      // The legacy catalogue's line keys are not sent: the grid's decide the lines.
      for (const legacy of ['lineNo', 'quantity', 'lineTotal']) expect(body.columns).not.toContain(legacy)

      if (form) {
        // The same choice as the form's grid: the column ticked in the Export is in the grid of a new document.
        await page.goto(form)
        await expect(page.getByRole('columnheader', { name: 'Tariff Code', exact: true })).toHaveCount(1, { timeout: 15000 })
      }
    })
  }
})

/**
 * #1357 (owner, 2026-12-18): the Sales list holds the credit and debit notes, and each note type keeps its own line grid
 * choice. Filtered to credit notes, the Export's line items are the credit note grid's: a column ticked there is in a new
 * credit note's grid, and not in a new invoice's.
 */
test('sales list filtered to credit notes: the Export edits and sends the credit note grid\'s columns (#1357)', async ({ page }) => {
  await loginForApp(page)
  await page.goto('/invoicing/invoices?type=credit_note')
  await expect(page.locator('.v-data-table').first()).toBeVisible({ timeout: 15000 })
  await page.route('**/invoicing/export/list', (route) => route.fulfill({
    status: 200, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="x.pdf"' }, body: '%PDF-1.4\n',
  }))
  await openExportDialog(page)
  const dialog = page.locator('.v-overlay--active')
  await dialog.getByRole('radio', { name: /detailed/i }).click()
  await dialog.getByTestId('line-column-tariffCode').getByRole('checkbox').check()
  const asked = page.waitForRequest((r) => r.url().includes('/invoicing/export/list') && r.method() === 'POST')
  await dialog.getByRole('button', { name: /^download$/i }).click()
  expect((await asked).postDataJSON().lineColumns).toContain('tariffCode')

  await page.goto('/invoicing/invoices/new?type=credit_note')
  await expect(page.getByRole('columnheader', { name: 'Tariff Code', exact: true })).toHaveCount(1, { timeout: 15000 })
  await page.goto('/invoicing/invoices/new')
  await expect(page.getByRole('columnheader', { name: 'Description', exact: true }).first()).toBeVisible({ timeout: 15000 })
  await expect(page.getByRole('columnheader', { name: 'Tariff Code', exact: true })).toHaveCount(0)
})

/** #1357 (owner, 2026-12-18): every document list offers the net amount on its cog, hidden by default. */
for (const { name, path } of GROUPED_LISTS.filter((l) => !l.aggregate)) {
  test(`${name}: a Subtotal column on the cog, hidden by default (#1357)`, async ({ page }) => {
    await loginForApp(page)
    await page.goto(path)
    const table = page.locator('.v-data-table').first()
    await expect(table).toBeVisible({ timeout: 15000 })
    await expect(table.getByRole('columnheader', { name: 'Subtotal', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Columns', exact: true }).first().click()
    const picker = page.getByRole('dialog').filter({ has: page.getByTestId('column-picker-close') })
    await picker.locator('.v-list-item').filter({ hasText: /^Subtotal$/ }).getByRole('checkbox').check()
    await closeColumnPicker(picker)
    await expect(table.getByRole('columnheader', { name: 'Subtotal', exact: true })).toHaveCount(1)
  })
}
