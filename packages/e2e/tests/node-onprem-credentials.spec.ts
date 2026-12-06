import { test, expect } from '@playwright/test'
import { NO_STACK, adminSession, cloud, cloudSignIn, node } from './helpers/node'

/**
 * FR-20.40: a person's local password for their org's server, set ahead of an outage on the cloud's
 * account page (`/account`): the card lists the org with its server, refuses the person's own cloud
 * password, and keeps another, which the server receives sealed.
 *
 * The org is `E2E_ORG_SLUG`, wherever it lives by now: the password is set on the cloud either way.
 * The stack hands its admin over without a local password, and this spec leaves the one it set: it is
 * what a person does, and what the sign-in on the server below needs (the state rule in
 * `helpers/node.ts`).
 */
test.skip(!node.cloudUrl, NO_STACK)

test.describe('a local password for the server, set on the cloud', () => {
  test('the card lists the org and its server, refuses the cloud password, and keeps another', async ({ page }) => {
    test.setTimeout(120_000)
    const session = await adminSession()
    const onprem = async () => {
      const r = await cloud('/api/auth/onprem', { token: session.token })
      expect(r.status, JSON.stringify(r.json).slice(0, 200)).toBe(200)
      return (r.json?.orgs ?? []).find((o: any) => o.orgSlug === node.orgSlug)
    }
    // What the cloud holds to start with: the org, its server ready for sealed credentials, no password.
    const before = await onprem()
    expect(before?.servers?.map((s: any) => `${s.name}:${s.ready}`)).toEqual([`${node.nodeName}:true`])
    expect(before?.password, 'the stack hands the admin over without a local password').toBeNull()

    const card = page.locator('[data-testid="onprem-credentials"]')
    const org = card.locator(`[data-testid="onprem-org-${node.orgSlug}"]`)
    const password = org.locator(`[data-testid="onprem-${node.orgSlug}-password"]`)
    const dialog = page.getByRole('dialog')
    const save = dialog.locator('[data-testid="onprem-save"]')

    await cloudSignIn(page)
    await page.goto('/account', { waitUntil: 'domcontentloaded' })
    await expect(org).toContainText(before.orgName, { timeout: 15_000 })
    await expect(org).toContainText(node.nodeName)
    await expect(org).not.toContainText('not connected yet')
    await expect(password).toContainText('Local password')
    await expect(password).toContainText('Not set')

    await password.getByRole('button', { name: 'Set' }).click()
    await expect(dialog).toContainText(`Local password for ${before.orgName}`)

    await test.step('the cloud password is refused as a local one, and nothing is set', async () => {
      await dialog.getByLabel('Current password').fill(node.password)
      await dialog.getByLabel('Local password', { exact: true }).fill(node.password)
      await dialog.getByLabel('Repeat the local password').fill(node.password)
      await save.click()
      await expect(dialog).toContainText('Choose a local password different from your lgrai.app password.')
      await expect(dialog).toBeVisible()
      expect((await onprem())?.password, 'refused: nothing set').toBeNull()
    })

    await test.step('another one is kept, and the card says since when', async () => {
      const local = `e2e-local-${Date.now().toString(36)}`
      await dialog.getByLabel('Local password', { exact: true }).fill(local)
      await dialog.getByLabel('Repeat the local password').fill(local)
      await save.click()
      await expect(dialog).toBeHidden()
      await expect(card).toContainText('Saved. The server receives it within a minute while it is online.')
      const after = await onprem()
      expect(after?.password?.live, 'the cloud holds a live local password').toBe(true)
      expect(Date.now() - Date.parse(after.password.setAt), 'set just now').toBeLessThan(120_000)
      await expect(password).toContainText('Set on ')
      await expect(password).not.toContainText('Not set')
      await expect(password.getByRole('button', { name: 'Change' })).toBeVisible()
    })
  })

  // Waits for the server's LAN front for a browser (`E2E_NODE_MASTER_URL`), which the stand-in stack does not serve yet.
  test.fixme('the local password signs its owner in on the server, on its LAN', async () => {})
})
