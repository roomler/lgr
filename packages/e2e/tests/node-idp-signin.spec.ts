import { test, expect } from '@playwright/test'
import { NO_SERVER_FRONT, NO_STACK, adminSession, cloud, homeOf, node, serverToCloudConsent } from './helpers/node'

/**
 * FR-20.39: "Sign in with LGR" on the server's own sign-in page in the shop. The server sends the
 * person to the cloud, which has them sign in there first, names the server and the org, and sends
 * them back to the server: empty-handed when they cancel, with a one-time code when they continue,
 * which the server redeems with the cloud for a session of its own.
 *
 * The org is `E2E_HOMED_ORG_SLUG`, which lives on the server from the start. Nothing here changes
 * where an org lives (the state rule in `helpers/node.ts`).
 *
 * The sign-in itself needs a cloud that signs with a key the server trusts (`E2E_NODE_IDP_TRUSTED`):
 * a lane's test build does, the stand-in stack's source tree does not. There the crossing runs both
 * ways with the person's Cancel, and the sign-in skips.
 */
test.skip(!node.cloudUrl, NO_STACK)
test.skip(!node.masterUrl, NO_SERVER_FRONT)

test.describe("signing in on the server with the cloud's sign-in", () => {
  /** The org on the server, by what the cloud says of it, and its name. */
  async function theOrg() {
    const session = await adminSession(node.homed)
    const home = await homeOf(session)
    expect(home.home, 'the org lives on the server').toBe('master')
    expect(home.server?.name).toBe(node.nodeName)
    const me = await cloud('/api/auth/me', { token: session.token })
    expect(me.status).toBe(200)
    return { session, name: String(me.json?.org?.name ?? '') }
  }
  const serverOrigin = () => new URL(node.masterUrl).origin

  test('the cloud names the server and the org, and a cancel brings the person back to the server, signed out', async ({ page }) => {
    test.setTimeout(120_000)
    const org = await theOrg()
    await serverToCloudConsent(page, node.homed)

    await test.step('the cloud asks, naming the server and the org it signs the person into', async () => {
      await expect(page.locator('[data-test="idp-server"]')).toHaveText(`${node.nodeName} asks to sign you in with your lgrai.app account.`, { timeout: 15_000 })
      await expect(page.getByText(`As a member of ${org.name}.`, { exact: true })).toBeVisible()
      await expect(page.locator('[data-test="idp-continue"]')).toBeEnabled()
    })

    await test.step('Cancel: back on the server, told so, with no code and no session', async () => {
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.waitForURL(u => u.origin === serverOrigin() && u.pathname === '/auth/idp/callback', { timeout: 30_000 })
      const back = new URL(page.url()).searchParams
      expect(back.get('error')).toBe('access_denied')
      expect(back.get('code'), 'the cloud gave no code').toBeNull()
      await expect(page.locator('[data-test="idp-callback-error"]')).toHaveText('The sign-in was cancelled.')
      await page.getByText('Back to sign-in', { exact: true }).click()
      await page.waitForURL(u => u.origin === serverOrigin() && u.pathname === '/auth/login', { timeout: 15_000 })
      await expect(page.locator('[data-test="sign-in-with-lgr"]')).toBeVisible()
      expect(await page.evaluate(() => sessionStorage.getItem('lgr_token') || localStorage.getItem('lgr_token')), 'no session on the server').toBeNull()
    })
  })

  test('Continue signs the person in on the server, into the org that lives there', async ({ page }) => {
    test.skip(!node.idpTrusted, 'the cloud signs with no key the server trusts (E2E_NODE_IDP_TRUSTED): a lane runs this')
    test.setTimeout(120_000)
    const org = await theOrg()
    await serverToCloudConsent(page, node.homed)
    await expect(page.locator('[data-test="idp-server"]')).toContainText(node.nodeName, { timeout: 15_000 })
    await page.locator('[data-test="idp-continue"]').click()

    // The server redeemed the code with the cloud and made its own session for the org it holds.
    await page.waitForURL(u => u.origin === serverOrigin() && !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
    await expect(page.getByTestId('org-switcher')).toContainText(org.name, { timeout: 15_000 })
    const me = await page.evaluate(async () => {
      const token = sessionStorage.getItem('lgr_token') || localStorage.getItem('lgr_token') || ''
      const res = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      return { status: res.status, body: await res.json().catch(() => null) }
    })
    expect(me.status).toBe(200)
    expect(me.body?.user?.email).toBe(node.homed.email)
    expect(String(me.body?.user?.orgId)).toBe(org.session.orgId)
  })
})
