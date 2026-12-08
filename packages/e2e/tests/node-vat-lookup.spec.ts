import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NO_SERVER_FRONT, NO_STACK, fillSignIn, node } from './helpers/node'
import { NO_VAT_STAND_IN, VAT_STAND_IN, vatCalls } from './helpers/vat-stand-in'

/**
 * FR-20 B37: a clerk at the server checks an EU VAT number on a new contact. The server holds no key for
 * the VAT service, so it asks the cloud over its link at Full, and the cloud checks with its own key. The
 * service is the stand-in stack's (`helpers/vat-stand-in.ts`): a number it knows, a number it fails on,
 * and any other, which it does not know.
 *
 * At the server's front, signed in as the admin of the org that lives there. Each journey ends before
 * Save: no contact is made.
 */
test.skip(!node.cloudUrl, NO_STACK)
test.skip(!node.masterUrl, NO_SERVER_FRONT)
test.skip(!VAT_STAND_IN.url, NO_VAT_STAND_IN)

/** What the page says, in its language (English here): the catalogue the app itself reads. */
const en = JSON.parse(readFileSync(join(__dirname, '..', '..', 'ui-shared', 'src', 'locales', 'en.json'), 'utf8'))

const vatField = (page: Page) => page.getByLabel('VAT Number', { exact: true })
const companyName = (page: Page) => page.getByLabel(/^Company Name/)
const street = (page: Page) => page.getByLabel(/^Street/)
const snackbar = (page: Page, text: string) => page.locator('.v-snackbar').filter({ hasText: text })
const callsFor = async (id: string) => (await vatCalls()).filter(c => c.id === id)

/** The number typed into the VAT field, and the field's own lookup pressed. */
async function lookUp(page: Page, vatNumber: string) {
  await vatField(page).fill(vatNumber)
  await page.locator('.v-input').filter({ has: vatField(page) }).getByRole('button', { name: en.invoicing.lookupCompany }).click()
}

test.describe('an EU VAT number checked at the server, through the cloud', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${node.masterUrl}/auth/login`, { waitUntil: 'domcontentloaded' })
    await fillSignIn(page, node.homed.email, node.homed.localPassword)
    await page.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
    await page.goto(`${node.masterUrl}/invoicing/contacts/new`, { waitUntil: 'domcontentloaded' })
    await expect(vatField(page)).toBeVisible({ timeout: 15_000 })
    await expect(companyName(page)).toHaveValue('')
    await expect(street(page)).toHaveCount(0)
  })

  test('a number the service knows: the form holds the company, and only the cloud asked', async ({ page }) => {
    const before = (await callsFor(VAT_STAND_IN.known)).length
    await lookUp(page, VAT_STAND_IN.known)
    await expect(snackbar(page, en.invoicing.companyFound)).toBeVisible({ timeout: 20_000 })
    const company = VAT_STAND_IN.company
    await expect(companyName(page)).toHaveValue(company.name)
    await expect(street(page)).toHaveValue(company.street)
    await expect(page.getByLabel('City', { exact: true })).toHaveValue(company.city)
    await expect(page.getByLabel('Postal Code', { exact: true })).toHaveValue(company.postalCode)
    // Asked once, with the cloud's key. The server has no key and no address of the service, and no call
    // the stand-in ever took came without that key.
    expect((await callsFor(VAT_STAND_IN.known)).length - before, 'the service is asked once for the number').toBe(1)
    expect((await vatCalls()).filter(c => !c.keyed), 'every call the service took came from the cloud').toEqual([])
  })

  test('a number the service fails on: the page says the check could not run, and the form holds no company', async ({ page }) => {
    const before = (await callsFor(VAT_STAND_IN.failing)).length
    await lookUp(page, VAT_STAND_IN.failing)
    await expect(snackbar(page, en.invoicing.vatLookupUnavailable.cloud_lookup_unavailable)).toBeVisible({ timeout: 20_000 })
    await expect(snackbar(page, en.invoicing.companyNotFound)).toHaveCount(0)
    await expect(companyName(page)).toHaveValue('')
    await expect(street(page)).toHaveCount(0)
    expect((await callsFor(VAT_STAND_IN.failing)).length - before, 'the cloud asked the service, which failed').toBe(1)
  })

  test('a number the service does not know: the page says so, as it does today', async ({ page }) => {
    await lookUp(page, VAT_STAND_IN.unknown)
    await expect(snackbar(page, en.invoicing.companyNotFound)).toBeVisible({ timeout: 20_000 })
    await expect(companyName(page)).toHaveValue('')
    await expect(street(page)).toHaveCount(0)
  })
})
