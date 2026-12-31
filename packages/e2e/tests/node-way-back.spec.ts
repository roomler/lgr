import { test, expect } from '@playwright/test'
import { NO_STACK, adminSession, cloud, cloudSignIn, homeOf, node } from './helpers/node'

/**
 * FR-20.153 (B48): the way back and the settle of the org's server, asked on the cloud's Servers page: what is said before the
 * yes, the server's word that it has the ask, and the taking back.
 *
 * It ends with nothing asked: each ask is taken back here. ⚠ Only in the stand-in stack, which runs no update helper: a real one
 * would make the way back within the minute (the block's lane does that).
 */
test.skip(!node.cloudUrl || !node.homed.orgSlug, NO_STACK)

test('the way back and the settle are asked on the cloud, heard by the server, and taken back', async ({ page }) => {
  test.skip(node.supervisor, 'a real server would go back')
  test.setTimeout(180_000)
  const session = await adminSession(node.homed)
  expect((await homeOf(session)).home, 'the cloud says the org lives on a server').toBe('master')
  await cloudSignIn(page, node.homed)
  await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
  const card = page.locator('[data-test="server-way-back"]')
  const dialog = page.locator('[data-test="way-back-dialog"]')
  const shot = async (name: string) => {
    if (!process.env.E2E_SHOTS) return
    for (const lang of ['en', 'bg']) {
      await page.evaluate(l => localStorage.setItem('lgr_locale', l), lang)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await card.scrollIntoViewIfNeeded({ timeout: 15_000 })
      await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}-${lang}.png`, fullPage: true })
      if (name === 'can') {
        for (const which of ['way-back-ask', 'settle-ask']) {
          await card.locator(`[data-test="${which}"]`).click()
          await expect(dialog).toBeVisible()
          await page.waitForTimeout(400)
          await page.screenshot({ path: `${process.env.E2E_SHOTS}/${which}-${lang}.png` })
          await page.keyboard.press('Escape')
          await expect(dialog).toHaveCount(0)
        }
      }
    }
    await page.evaluate(() => localStorage.setItem('lgr_locale', 'en'))
    await page.reload({ waitUntil: 'domcontentloaded' })
  }
  await expect(card.locator('[data-test="way-back-intro"]')).toContainText('can go back to version', { timeout: 15_000 })
  await shot('can')

  for (const [button, before, now] of [['way-back-ask', 'The server restarts', 'Asked on'], ['settle-ask', 'there is no way back', 'Settling version']] as const) {
    await card.locator(`[data-test="${button}"]`).click()
    await expect(dialog).toContainText(before)
    await expect(dialog).toContainText('stands for 60 minutes')
    await expect(dialog.locator('[data-test="way-back-confirm"]')).toBeDisabled()
    await dialog.locator('[data-test="way-back-reason"] input').fill('A wrong total on every receipt')
    await dialog.locator('[data-test="way-back-confirm"]').click()
    await expect(dialog).toHaveCount(0)
    await expect(card.locator('[data-test="way-back-now"]')).toContainText(now)
    await expect(card).toContainText('A wrong total on every receipt')
    // The server's own API has it: the page follows by itself.
    const heard = async () => (await cloud(`/api/org/${session.orgId}/nodes`, { token: session.token })).json?.nodes?.find((n: any) => n.wayBack)?.wayBack?.asked?.heard?.state
    await expect.poll(heard, { timeout: 45_000 }).toBe('stands')
    await expect(card.locator('[data-test="way-back-heard"]')).toHaveCount(0, { timeout: 20_000 })
    if (button === 'way-back-ask') await shot('asked')
    await card.locator('[data-test="way-back-take-back"]').click()
    await expect(card.locator('[data-test="way-back-last"]')).toContainText('It was taken back', { timeout: 60_000 })
    await expect(card.locator(`[data-test="${button}"]`)).toBeVisible({ timeout: 60_000 })
  }
})
