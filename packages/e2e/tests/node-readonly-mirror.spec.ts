import { test, expect } from '@playwright/test'
import { NO_STACK, adminSession, cloud, cloudSignIn, homeOf, node } from './helpers/node'

/**
 * FR-20.75, FR-20.69: lgrai.app's copy of an org that lives on its own server, as the org's admin meets
 * it on the cloud. The banner above every page names the server and says the copy is read-only; a
 * write is refused, in words, and nothing is written; a report still runs on the copy; and the Servers
 * page shows the server as the org's home.
 *
 * The org is `node.homed` (`E2E_HOMED_ORG_SLUG`): the stack moved it to the server before the run, and
 * this spec only reads it (the state rule in `helpers/node.ts`).
 */
test.skip(!node.cloudUrl || !node.homed.orgSlug, NO_STACK)

test.describe('the cloud copy of an org that lives on its server', () => {
  test('the banner names the server, a write is refused, a report runs, the Servers page shows the home', async ({ page }) => {
    test.setTimeout(120_000)
    const session = await adminSession(node.homed)
    // Where the org lives, before anything else: on the server, which is online.
    const home = await homeOf(session)
    expect(home.home, 'the cloud says the org lives on a server').toBe('master')
    expect(home.server?.name).toBe(node.nodeName)
    expect(home.online, 'the server holds both of its sockets').toBe(true)
    const banner = page.locator('[data-test="home-banner"]')
    const readOnly = `This organization is written on its server ${node.nodeName}: here you see a read-only copy`

    await cloudSignIn(page, node.homed)

    await test.step('a write is refused, in words, and nothing is written', async () => {
      const name = `E2E mirror write ${Date.now().toString(36)}`
      // What the page is told: 409, with the code it translates.
      const direct = await cloud(`/api/org/${session.orgId}/invoicing/contact`, { token: session.token, body: { type: 'customer', companyName: name } })
      expect(direct.status, JSON.stringify(direct.json).slice(0, 200)).toBe(409)
      expect(direct.json?.code).toBe('org_home_elsewhere')

      await page.goto('/invoicing/contacts/new', { waitUntil: 'domcontentloaded' })
      await expect(banner).toContainText(readOnly, { timeout: 15_000 })
      await page.getByRole('textbox', { name: 'Company Name *' }).fill(name)
      await page.getByRole('button', { name: 'Save' }).first().click()
      await expect(page.locator('[data-testid="form-refusal"]')).toContainText('Read-only here: this organization is written on its server.')
      // The form stays, with what was typed: a saved contact would have gone back to the list.
      await expect(page).toHaveURL(/\/invoicing\/contacts\/new$/)
      await expect(page.getByRole('textbox', { name: 'Company Name *' })).toHaveValue(name)
      const listed = await cloud(`/api/org/${session.orgId}/invoicing/contact?search=${encodeURIComponent(name)}`, { token: session.token })
      expect(listed.status).toBe(200)
      expect(listed.json?.contacts, 'nothing was written').toHaveLength(0)
    })

    await test.step('a report runs on the copy', async () => {
      // What the copy holds: the org's stock, as the server held it at the move.
      const run = await cloud(`/api/org/${session.orgId}/reports/inventory-valuation/run`, { token: session.token, body: { params: {} } })
      expect(run.status, JSON.stringify(run.json).slice(0, 200)).toBe(200)
      const first = run.json?.rows?.[0]
      expect(first?.sku, 'the copy holds the org stock').toBeTruthy()

      await page.goto('/reports/inventory-valuation', { waitUntil: 'domcontentloaded' })
      await expect(banner).toContainText(readOnly, { timeout: 15_000 })
      // The page runs it by itself; its first row is the API's first row (the largest value).
      const rows = page.locator('tbody tr:not(.totals-row)')
      await expect(rows.first()).toContainText(first.sku, { timeout: 30_000 })
      await expect(rows).toHaveCount(Math.min(run.json.rows.length, 25))
    })

    await test.step('the Servers page shows the server as the org home', async () => {
      await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
      const ours = page.locator('tbody tr').filter({ has: page.getByText(node.nodeName, { exact: true }) })
      await expect(ours).toHaveCount(1, { timeout: 15_000 })
      await expect(ours).toContainText('Full')
      await expect(ours).toContainText('Active')
      // The org can go back to the cloud from here, and nowhere else to.
      await expect(ours.locator('[data-test="move-back"]')).toBeVisible()
      await expect(ours.locator('[data-test="move-here"]')).toHaveCount(0)
      // What the cloud keeps of it while the server is its home: its records, and its files as they arrive.
      const mirror = await cloud(`/api/org/${session.orgId}/nodes/mirror`, { token: session.token })
      expect(mirror.status).toBe(200)
      const m = mirror.json?.mirror
      expect(m?.home, 'the cloud mirrors the org from this server').toBe(home.server?.id)
      expect(m?.referenced, 'the org has files').toBeGreaterThan(0)
      const files = page.locator('[data-test="mirror-files"]')
      await expect(files).toContainText(`While ${node.nodeName} is the organization's home, lgrai.app keeps a copy of its records.`)
      await expect(files.getByRole('checkbox', { name: 'Copy the files too' })).toBeChecked({ checked: m.files === true })
      await expect(files.locator('[data-test="mirror-files-status"]')).toContainText(
        m.complete ? `All ${m.referenced} files are on lgrai.app.` : `${m.held} of ${m.referenced} files are on lgrai.app.`,
      )
    })

    await test.step('the org address card says what lgrai.app answers for it', async () => {
      const r = await cloud(`/api/org/${session.orgId}/address`, { token: session.token })
      expect(r.status).toBe(200)
      const card = page.locator('[data-test="org-address"]')
      await expect(card).toContainText('Address on the internet')
      const { address, request } = r.json
      if (address) {
        await expect(card.locator('[data-test="org-address-current"]')).toContainText(address.url)
      } else if (request.ok) {
        await expect(card.locator('[data-test="org-address-request"]')).toContainText(`Ask for ${request.url}`)
      } else {
        // The stand-in's org holds no licence: nothing to ask for, and the card says why.
        await expect(card.locator('[data-test="org-address-request"]')).toHaveCount(0)
        const why = card.locator('[data-test="org-address-why-not"]')
        if (request.reason === 'no_licence') await expect(why).toHaveText("The organization's licence does not include its own server.")
        else await expect(why).not.toBeEmpty()
      }
    })
  })
})
