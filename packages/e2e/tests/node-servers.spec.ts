import { test, expect } from '@playwright/test'
import { NO_STACK, cloudSignIn, node, registerWithCode, serverToken, spareServer } from './helpers/node'

/**
 * FR-20.2, FR-20.54, FR-20.59: the Servers page (`/settings/servers`) on the cloud, as the org's
 * admin uses it: a server registered with the code the page shows, its link level, and the org taken
 * off it (`scripts/node-stack.ts`, or a field lane).
 *
 * The server registered and removed here is a spare of the spec's own (an id and a key, registering
 * as `lgr-server register --code` does), never the one the project is pointed at: that one is
 * checked to stay as it was.
 */
test.skip(!node.cloudUrl, NO_STACK)

test.describe('the Servers page on the cloud', () => {
  test('a server registers with the code the page shows, at Control, then at Full, and is removed', async ({ page }) => {
    test.setTimeout(120_000)
    const spare = spareServer(`E2E spare ${Date.now().toString(36)}`)
    const rowOf = (name: string) => page.locator('tbody tr').filter({ has: page.getByText(name, { exact: true }) })
    const ours = rowOf(node.nodeName)
    const theirs = rowOf(spare.name)

    await cloudSignIn(page)
    await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
    // The org's own server, as the project found it: registered at Full.
    await expect(ours).toHaveCount(1, { timeout: 15_000 })
    await expect(ours).toContainText('Full')
    await expect(ours).toContainText('Active')
    await expect(theirs).toHaveCount(0)

    /** The page's code, typed into the server's setup: the dialog closes by itself once it is used. */
    async function registerAt(level: 'control' | 'full') {
      await page.locator('[data-test="add-server"]').click()
      const shown = page.locator('[data-test="server-code"]')
      await expect(shown).toBeVisible({ timeout: 15_000 })
      const code = (await shown.textContent())?.trim() ?? ''
      expect(code, 'the page shows a code to type').toMatch(/^[A-Z0-9-]{8,}$/)
      const r = await registerWithCode(spare, code, level)
      expect(r.status, `registered with the page's code: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
      expect(r.json.orgSlug).toBe(node.orgSlug)
      expect(r.json.linkLevel).toBe(level)
      // Nobody closes it: the page sees the code used (it asks every 3 s), says so, and lists the server.
      await expect(shown).toBeHidden({ timeout: 15_000 })
      await expect(page.getByText(`${spare.name} registered`)).toBeVisible()
    }

    // Registered at Control: listed and active. What lgrai.app relays for it follows the level while
    // the admin chose nothing: nothing at Control (FR-20.59). (Whether a move is offered depends on
    // where the org lives, which the move's journey changes: not asserted here.)
    await registerAt('control')
    await expect(theirs).toHaveCount(1)
    await expect(theirs).toContainText('Control')
    await expect(theirs).toContainText('Active')
    await expect(theirs.getByRole('checkbox', { name: 'Mail' })).not.toBeChecked()
    // Its key is good for a token now: what the removal below takes away.
    expect((await serverToken(spare)).status, 'a registered server gets a token').toBe(200)

    // Registered again, with a new code, at Full: the same row (one, not two), now Full, and the
    // relays on by the level's default.
    await registerAt('full')
    await expect(theirs).toHaveCount(1)
    await expect(theirs).toContainText('Full')
    await expect(theirs.getByRole('checkbox', { name: 'Mail' })).toBeChecked()

    // Removed: the dialog names it, the row leaves the list, and "Include removed" shows it removed.
    await theirs.locator('[data-test="remove-server"]').click()
    await expect(page.getByText(`Remove ${spare.name} from this organization?`)).toBeVisible()
    await page.locator('[data-test="confirm-remove"]').click()
    await expect(page.getByText(`${spare.name} removed from this organization`)).toBeVisible()
    await expect(theirs).toHaveCount(0)
    await page.getByRole('checkbox', { name: /include removed/i }).check()
    await expect(theirs).toHaveCount(1)
    await expect(theirs).toContainText('Removed')
    await expect(theirs.locator('[data-test="remove-server"]')).toHaveCount(0)
    // The cloud refuses its key from now on; nothing reaches the shop to stop it (FR-20.54).
    expect((await serverToken(spare)).status, 'a removed server gets no token').not.toBe(200)

    // The org's own server is as it was: removing one server touches no other.
    await expect(ours).toContainText('Full')
    await expect(ours).toContainText('Active')
  })
})
