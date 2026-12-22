import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'

/** #1502 (owner, 2026-12-22): a company already on file is not entered twice, and the page says which contact it is. */
test.describe('a new contact with the number of an existing one', () => {
  test('the page and the document dialog name the contact on file, and the document takes it', async ({ page }) => {
    // A number of this run's own, so a retry finds nothing of the run before.
    const eik = `7${String(Date.now()).slice(-8)}`
    const name = `E2E on file ${eik}`

    await loginForApp(page)
    const fill = async (scope: ReturnType<typeof page.locator>, company: string) => {
      await scope.getByLabel(/company name/i).fill(company)
      await scope.getByLabel(/tax number/i).fill(eik)
    }
    const form = page.locator('body')
    await page.goto('/invoicing/contacts/new')
    await fill(form, name)
    await page.getByRole('button', { name: /^save$/i }).click()
    await page.waitForURL(u => u.pathname.endsWith('/invoicing/contacts'))

    // The Contacts page.
    await page.goto('/invoicing/contacts/new')
    await fill(form, 'A second copy')
    await page.getByRole('button', { name: /^save$/i }).click()
    const refusal = page.getByTestId('contact-exists-dialog')
    await expect(refusal.getByTestId('contact-exists-card')).toContainText(name)
    await expect(refusal.getByTestId('contact-exists-card')).toContainText(eik)
    await expect(refusal.getByTestId('contact-exists-open')).toHaveAttribute('href', /\/invoicing\/contacts\/[0-9a-f]{24}\/edit$/)
    await expect(refusal.getByTestId('contact-exists-use')).toHaveCount(0)
    await page.screenshot({ path: test.info().outputPath('page.png') })
    await refusal.getByTestId('contact-exists-close').click()
    await expect(page.getByLabel(/company name/i)).toHaveValue('A second copy')

    // The dialog of a document: the contact on file goes on it.
    await page.goto('/invoicing/invoices/new')
    await page.getByTestId('create-contact-btn').click()
    const dialog = page.getByTestId('contact-dialog')
    await fill(dialog, 'A third copy')
    await dialog.getByTestId('contact-dialog-save').click()
    await expect(refusal.getByTestId('contact-exists-card')).toContainText(name)
    await page.screenshot({ path: test.info().outputPath('dialog.png') })
    await refusal.getByTestId('contact-exists-use').click()
    await expect(dialog).toBeHidden()
    await expect(page.locator('.v-autocomplete').filter({ hasText: name }).first()).toBeVisible()
  })

  test('an edit that takes the number of another contact says which one, on the page and in the document dialog (#1508)', async ({ page }) => {
    const stamp = String(Date.now()).slice(-8)
    const [held, own] = [`8${stamp}`, `6${stamp}`]
    await loginForApp(page)
    const save = page.getByRole('button', { name: /^save$/i })
    for (const [name, eik] of [[`E2E held ${held}`, held], [`E2E own ${own}`, own]]) {
      await page.goto('/invoicing/contacts/new')
      await page.getByLabel(/company name/i).fill(name)
      await page.getByLabel(/tax number/i).fill(eik)
      const [created] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/invoicing/contact')),
        save.click(),
      ])
      expect(created.status()).toBe(200)
      await page.waitForURL(u => u.pathname.endsWith('/invoicing/contacts'))
      if (eik === own) {
        const { contact } = await created.json()
        await page.goto(`/invoicing/contacts/${contact._id || contact.id}/edit`)
      }
    }

    const refusal = page.getByTestId('contact-exists-dialog')
    await expect(page.getByLabel(/tax number/i)).toHaveValue(own)
    await page.getByLabel(/tax number/i).fill(held)
    await save.click()
    await expect(refusal).toContainText(/your changes were not saved/i)
    await expect(refusal.getByTestId('contact-exists-card')).toContainText(`E2E held ${held}`)
    await refusal.getByTestId('contact-exists-close').click()
    // Its own number again, and the save goes through.
    await page.getByLabel(/tax number/i).fill(own)
    await save.click()
    await page.waitForURL(u => u.pathname.endsWith('/invoicing/contacts'))

    // The same edit from a document: there is no other contact to take here, only to open.
    await page.goto('/invoicing/invoices/new')
    const party = page.locator('.v-autocomplete').first()
    await party.click({ force: true })
    await party.locator('input').fill(own)
    await page.locator('.v-list-item', { hasText: `E2E own ${own}` }).click()
    await page.getByTestId('edit-contact-btn').click()
    const dialog = page.getByTestId('contact-dialog')
    await expect(dialog.getByLabel(/tax number/i)).toHaveValue(own)
    await dialog.getByLabel(/tax number/i).fill(held)
    await dialog.getByTestId('contact-dialog-save').click()
    await expect(refusal.getByTestId('contact-exists-card')).toContainText(`E2E held ${held}`)
    await expect(refusal.getByTestId('contact-exists-use')).toHaveCount(0)
  })
})
