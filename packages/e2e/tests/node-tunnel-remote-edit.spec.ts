import { test, expect } from '@playwright/test'
import { NO_STACK, adminSession, cloud, homeOf, node, serverToCloudConsent } from './helpers/node'

/**
 * FR-20.72: a person away from the shop opens the org's address on the cloud, which carries the
 * request through the server's tunnel to the server itself. There they sign in with "Sign in with
 * LGR" (a local password is not offered through the tunnel), and what they write is written on the
 * server, the org's home: the cloud refuses the same write on its read-only copy, which then receives
 * the edit from the server.
 *
 * The org is `E2E_HOMED_ORG_SLUG`, which lives on the server from the start; nothing here changes where
 * an org lives. It needs what only a field lane has: a real supervisor's tunnel and mirror
 * (`E2E_NODE_SUPERVISOR`), the org's address (`E2E_NODE_ADDRESS_URL`), and a cloud whose sign-in the
 * server trusts (`E2E_NODE_IDP_TRUSTED`). The stand-in stack has none of them, and it skips there.
 */
test.skip(!node.cloudUrl, NO_STACK)
test.skip(!node.supervisor || !node.addressUrl || !node.idpTrusted,
  'needs a lane: a real supervisor\'s tunnel and mirror, the org\'s address, a trusted sign-in (E2E_NODE_SUPERVISOR, E2E_NODE_ADDRESS_URL, E2E_NODE_IDP_TRUSTED)')

test.describe('editing the org on its server from away, through the tunnel', () => {
  test('signed in at the org\'s address, an edit is the server\'s, and then the cloud copy\'s', async ({ page }) => {
    test.setTimeout(300_000)
    const session = await adminSession(node.homed)
    const home = await homeOf(session)
    expect(`${home.home} ${home.server?.name} ${home.online}`, 'the org lives on the server, which is online').toBe(`master ${node.nodeName} true`)
    const orgName = String((await cloud('/api/auth/me', { token: session.token })).json?.org?.name ?? '')
    const address = new URL(node.addressUrl).origin

    await test.step('the address serves the server\'s own sign-in, and Sign in with LGR comes back to it', async () => {
      await serverToCloudConsent(page, node.homed, node.addressUrl)
      await expect(page.locator('[data-test="idp-server"]')).toContainText(node.nodeName, { timeout: 15_000 })
      await page.locator('[data-test="idp-continue"]').click()
      await page.waitForURL(u => u.origin === address && !u.pathname.startsWith('/auth/'), { timeout: 60_000 })
      await expect(page.getByTestId('org-switcher')).toContainText(orgName, { timeout: 15_000 })
    })

    const name = `E2E from away ${Date.now().toString(36)}`
    const contacts = `/api/org/${session.orgId}/invoicing/contact`
    await test.step('a write through the tunnel is taken by the server, and read back there', async () => {
      const fromPage = (path: string, body?: unknown) => page.evaluate(async ({ path, body }) => {
        const token = sessionStorage.getItem('lgr_token') || localStorage.getItem('lgr_token') || ''
        const res = await fetch(path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: 'no-store',
        })
        return { status: res.status, body: await res.json().catch(() => null) }
      }, { path, body })
      const written = await fromPage(contacts, { type: 'customer', companyName: name })
      expect(written.status, JSON.stringify(written.body).slice(0, 200)).toBe(200)
      const read = await fromPage(`${contacts}?search=${encodeURIComponent(name)}`)
      expect((read.body?.contacts ?? []).map((c: any) => c.companyName)).toEqual([name])
    })

    await test.step('the cloud refuses the same write, and its read-only copy receives the edit', async () => {
      const refused = await cloud(contacts, { token: session.token, body: { type: 'customer', companyName: `${name} on the cloud` } })
      expect(refused.status).toBe(409)
      expect(refused.json?.code).toBe('org_home_elsewhere')
      await expect.poll(async () => ((await cloud(`${contacts}?search=${encodeURIComponent(name)}`, { token: session.token })).json?.contacts ?? []).map((c: any) => c.companyName), {
        message: 'the mirror brings the edit to the cloud', timeout: 120_000, intervals: [2_000],
      }).toEqual([name])
    })
  })
})
