import { test, expect } from '@playwright/test'
import { NO_SERVER_FRONT, NO_STACK, adminSession, cloud, cloudSignIn, homeOf, moveToServer, node, server } from './helpers/node'

/**
 * FR-20.40: a person's local password for their org's server, set ahead of an outage on the cloud's
 * account page (`/account`): the card lists the org with its server, refuses the person's own cloud
 * password, and keeps another, which the server receives sealed. Then, on the server's own sign-in
 * page in the shop, that password signs its owner in and the cloud one no longer does.
 *
 * The org is `E2E_ORG_SLUG`, wherever it lives by now: the password is set on the cloud either way.
 * The sign-in needs the org on the server: after the move's journey it is there, and alone this spec
 * moves it there through the API first. The stack hands its admin over without a local password, and
 * this spec leaves the one it set (the state rule in `helpers/node.ts`).
 */
test.skip(!node.cloudUrl, NO_STACK)

/**
 * How often the server's sign-in may be asked before it holds the local password: one fewer than the
 * refusals that lock a name from one address (`loginThrottle.perAccountAndIp` in `packages/config`,
 * 5 within its 15-minute window, which then refuses even the right password for 15 minutes).
 */
const SIGN_IN_TRIES = 4

test.describe('a local password for the server, set on the cloud', () => {
  // The sign-in uses the password the first test set: it does not run without it. And no retry: a
  // second attempt would start from what the first left behind (a password set), not from the stack's.
  test.describe.configure({ mode: 'serial', retries: 0 })
  let local = ''
  let orgName = ''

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
      local = `e2e-local-${Date.now().toString(36)}`
      orgName = before.orgName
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

  test('on the server, in the shop, the local password signs its owner in and the cloud one does not', async ({ page }) => {
    test.skip(!node.masterUrl, NO_SERVER_FRONT)
    test.setTimeout(300_000)
    const session = await adminSession()
    if ((await homeOf(session)).home === 'here') await moveToServer(session)
    const home = await homeOf(session)
    expect(home.home, 'the org lives on the server').toBe('master')
    expect(home.server?.name).toBe(node.nodeName)

    // The server learns the password from the cloud's credential feed ("within a minute", the card
    // says) or with the move, and only a sign-in shows that it has. Each refused sign-in counts toward
    // the lock (a success clears the count): at most `SIGN_IN_TRIES`, 30 s apart, the feed's own tick.
    let tries = 0
    let answer = 0
    await expect.poll(async () => {
      if (tries < SIGN_IN_TRIES) {
        tries += 1
        answer = (await server('/api/auth/login', { body: { orgSlug: node.orgSlug, username: node.email, password: local } })).status
      }
      return answer
    }, { message: `the server holds the local password (asked ${SIGN_IN_TRIES} times at most)`, timeout: 120_000, intervals: [30_000] }).toBe(200)

    const username = page.getByRole('textbox', { name: /username/i })
    const password = page.getByRole('textbox', { name: /password/i })
    // Not "Sign in with LGR", which the server's page offers beside it.
    const signIn = page.getByRole('button', { name: 'Sign In', exact: true })
    await page.goto(`${node.masterUrl}/auth/login`, { waitUntil: 'domcontentloaded' })

    // A server never holds the lgrai.app password (FR-20.40): the person's cloud one does not sign in there.
    await test.step('the cloud password is refused on the server', async () => {
      await username.fill(node.email)
      await password.fill(node.password)
      await signIn.click()
      await expect(page.getByRole('alert').filter({ hasText: 'The username or password is not right.' })).toBeVisible({ timeout: 15_000 })
      expect(new URL(page.url()).pathname).toBe('/auth/login')
    })

    await test.step('the local password signs the admin in, into the org, and the server takes a write', async () => {
      await password.fill(local)
      await signIn.click()
      await page.waitForURL(u => u.origin === new URL(node.masterUrl).origin && !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
      // The shell names the org the server signed the admin into.
      await expect(page.getByTestId('org-switcher')).toContainText(orgName, { timeout: 15_000 })
      // From the page, with the session the server gave it: who it names, and a write the org's home takes.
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
      const me = await fromPage('/api/auth/me')
      expect(me.status).toBe(200)
      expect(me.body?.user?.email).toBe(node.email)
      expect(String(me.body?.user?.orgId)).toBe(session.orgId)
      expect(me.body?.org?.name).toBe(orgName)
      // The cloud refuses the same write (`org_home_elsewhere`, the move's journey): here is the org's
      // home. Just after a move the server may still hold it frozen until its next tick learns the move
      // ended, and a refused write writes nothing, so it is asked until it is taken.
      const name = `E2E on the server ${Date.now().toString(36)}`
      await expect.poll(async () => (await fromPage(`/api/org/${session.orgId}/invoicing/contact`, { type: 'customer', companyName: name })).status, {
        message: 'the server takes a write for the org', timeout: 30_000, intervals: [1_000],
      }).toBe(200)
    })
  })
})
