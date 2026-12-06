import { test, expect } from '@playwright/test'
import { NO_STACK, adminSession, cloud, cloudSignIn, homeOf, node, serverId } from './helpers/node'

/**
 * FR-20.79: the org moved from the cloud to its server in the browser, from the Servers page, as its
 * admin does it: the checks, the people without a local password ticked one by one, a move started and
 * aborted, then the move to the end.
 *
 * The org is `E2E_ORG_SLUG`, which the stack hands over on the cloud with the server registered at
 * Full. This is the one spec that moves it, and it leaves it on the server (the state rule in
 * `helpers/node.ts`).
 */
test.skip(!node.cloudUrl, NO_STACK)

test.describe('moving the org to its server from the Servers page', () => {
  test('the checks, an aborted move, then the move to the end', async ({ page }) => {
    test.setTimeout(240_000)
    const session = await adminSession()
    // Where the org lives, before anything else: on the cloud, where a move starts.
    const before = await homeOf(session)
    expect(before.home, 'the move journey starts from an org on the cloud: a fresh stack hands it over there').toBe('here')
    const contact = (companyName: string) => cloud(`/api/org/${session.orgId}/invoicing/contact`, { token: session.token, body: { type: 'customer', companyName } })

    const row = page.locator('tbody tr').filter({ has: page.getByText(node.nodeName, { exact: true }) })
    const dialog = page.getByRole('dialog').filter({ has: page.locator('[data-test="move-checks"]') })
    const banner = page.locator('[data-test="move-banner"]')
    const homeBanner = page.locator('[data-test="home-banner"]')
    const credentials = dialog.locator('[data-test="check-credentials"]')
    const start = dialog.locator('[data-test="start-move"]')
    const nobody = dialog.locator('[data-test="allow-missing"]')

    /** The dialog's checks: all of them pass but one, the admin's local password, until they are ticked. */
    async function openChecks() {
      await row.locator('[data-test="move-here"]').click()
      await expect(dialog).toContainText(`to ${node.nodeName}`, { timeout: 15_000 })
      // What the server and the org have to show, each green: the stand-in supervisor's part named.
      for (const name of ['home', 'no_move', 'registered', 'full', 'version', 'seal_key', 'connected', 'healthy', 'disk', 'no_job_running']) {
        await expect(dialog.locator(`[data-test="check-${name}"] .mdi-check-circle`), `the check ${name} passes`).toHaveCount(1)
      }
      // And red: one check, the people without a local password.
      await expect(dialog.locator('[data-test^="check-"] .mdi-close-circle')).toHaveCount(1)
      await expect(credentials.locator('.mdi-close-circle')).toHaveCount(1)
      await expect(credentials).toContainText('Everyone has a local password for the server')
      await expect(dialog).toContainText('People without a local password for the server')
      await expect(nobody).toHaveCount(1)
      await expect(nobody).toContainText(node.email)
      await expect(start).toBeDisabled()
      // Ticked: the check settles, and the move may start.
      await nobody.getByRole('checkbox').check()
      await expect(credentials.locator('.mdi-check-circle')).toHaveCount(1)
      await expect(start).toBeEnabled()
    }

    await cloudSignIn(page)
    await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
    await expect(row).toHaveCount(1, { timeout: 15_000 })
    await expect(row.locator('[data-test="move-here"]')).toBeVisible()
    await expect(row.locator('[data-test="move-back"]')).toHaveCount(0)

    await test.step('the move is refused while someone has no local password and nobody said they may go without', async () => {
      const refused = await cloud(`/api/org/${session.orgId}/moves/`, { token: session.token, body: { nodeId: await serverId(session) } })
      expect(refused.status, JSON.stringify(refused.json).slice(0, 300)).toBe(409)
      expect(refused.json?.code).toBe('preflight_failed')
      const failing = (refused.json?.checks ?? []).filter((c: any) => !c.ok).map((c: any) => c.name)
      expect(failing, 'only the local passwords stand in the way').toEqual(['credentials'])
      // What a freeze changes: the home's state and `moving` (the home stays `here` while a move runs).
      const after = await homeOf(session)
      expect(`${after.home} ${after.state} ${after.moving}`, 'a refused move freezes nothing').toBe('here active false')
    })

    await test.step('a move started, then aborted: the org stays on the cloud and is written again', async () => {
      await openChecks()
      await start.click()
      await expect(dialog).toBeHidden()
      await expect(banner).toContainText(`A move to ${node.nodeName} is under way`)
      // The shell's banner above the page says the org is frozen, and the cloud refuses a write.
      await expect(homeBanner).toContainText('This organization is moving: nothing can be written until the move ends.')
      const frozen = await contact(`E2E frozen ${Date.now().toString(36)}`)
      expect(frozen.status).toBe(409)
      expect(frozen.json?.code).toBe('org_home_elsewhere')
      await banner.locator('[data-test="abort-move"]').click()
      await expect(banner).toContainText('Aborted: the organization stays on lgrai.app')
      await expect(page.getByText('The move was aborted')).toBeVisible()
      await expect(homeBanner).toBeHidden()
      const home = await homeOf(session)
      expect(home.home).toBe('here')
      expect(home.moving).toBe(false)
      // Written again (a refused write writes nothing, so asking until it is taken writes it once).
      const name = `E2E after the abort ${Date.now().toString(36)}`
      await expect.poll(async () => (await contact(name)).status, { timeout: 15_000 }).toBe(200)
    })

    await test.step('the move to the end: the server is the org home, and the cloud keeps a read-only copy', async () => {
      await openChecks()
      await start.click()
      await expect(dialog).toBeHidden()
      await expect(banner).toContainText(`A move to ${node.nodeName} is under way`)
      // Freezing, copying, the server's check of the copy: then the page says where the org lives now.
      await expect(page.getByText(`${node.nodeName} is the organization's home now`).first()).toBeVisible({ timeout: 150_000 })
      await expect(banner).toContainText(`${node.nodeName} is the organization's home now`)
      await expect(row.locator('[data-test="move-back"]')).toBeVisible()
      await expect(row.locator('[data-test="move-here"]')).toHaveCount(0)
      // The shell's banner: a read-only copy, of the org written on that server. (Online or offline:
      // the home's change closes the server's bulk socket, and it may look in before it is back.)
      await expect(homeBanner).toContainText(node.nodeName)
      await expect(homeBanner).toContainText('read-only copy, as of')
      const after = await homeOf(session)
      expect(after.home).toBe('master')
      expect(after.state).toBe('active')
      expect(after.server?.name).toBe(node.nodeName)
      const refused = await contact(`E2E after the move ${Date.now().toString(36)}`)
      expect(refused.status).toBe(409)
      expect(refused.json?.code).toBe('org_home_elsewhere')
    })
  })
})
