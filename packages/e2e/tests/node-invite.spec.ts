import { test, expect } from '@playwright/test'
import { NO_CLOUD_LOG, NO_SERVER_FRONT, NO_STACK, activationLink, adminSession, fillSignIn, homeOf, node, server } from './helpers/node'
import { openSelect } from './helpers/vuetify'

/**
 * B29 (#1098): a person joins an org that lives on its own server, by invitation. The org's admin,
 * signed in at the server in the shop, invites an address; lgrai.app records the invitation and mails
 * its link; the person accepts there (a newcomer registers and activates first); the server's round
 * takes the join with its person, and the admin's list on the server says Joined. With a local password
 * set on lgrai.app, the newcomer then signs in at the server in the shop. A linked server
 * makes nobody locally: its "add user" opens the invitation, and its API refuses the local form.
 *
 * The org is `E2E_HOMED_ORG_SLUG`, which lives on the server from the start. The newcomer stays a
 * member of it (the state rule in `helpers/node.ts`).
 */
test.skip(!node.cloudUrl, NO_STACK)

/** The server asks lgrai.app for accepted joins every 30 seconds, and a join is listed once recorded. */
const JOINED_WITHIN = 90_000
/**
 * The role the newcomer is invited with, by its name in the seeded org: not the one the dialog opens on
 * and not the admin's, so the users page naming it at the end proves the role travelled with the join.
 */
const ROLE = 'Accountant'
/** How often the newcomer's local password is tried at the server before it must have arrived (the lock counts refusals). */
const SIGN_IN_TRIES = 4

/** The org's admin, signed in on the server's own sign-in page with the local password. */
async function adminAtServer(page: Parameters<typeof fillSignIn>[0]) {
  await page.goto(`${node.masterUrl}/auth/login`, { waitUntil: 'domcontentloaded' })
  await fillSignIn(page, node.homed.email, node.homed.localPassword)
  await page.waitForURL(u => u.origin === new URL(node.masterUrl).origin && !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
}

test.describe('a person joins the org on the server by invitation', () => {
  test('a newcomer invited at the server registers and accepts on lgrai.app, and the server has them', async ({ page, browser }) => {
    test.skip(!node.masterUrl, NO_SERVER_FRONT)
    test.skip(!node.cloudLog, NO_CLOUD_LOG)
    test.setTimeout(300_000)
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const email = `invite-${stamp}@e2e.invalid`
    /** #1411: the one the newcomer chooses at the activation; `registered`, typed at the registration, never signs in. */
    const password = `nc-${stamp}-${Math.random().toString(36).slice(2, 10)}`
    const registered = `rg-${stamp}-${Math.random().toString(36).slice(2, 10)}`
    const dialog = page.getByRole('dialog')
    const invitation = page.getByRole('row').filter({ hasText: email })
    let shownFirst = ''
    let invitePath = ''

    await test.step('the org lives on the server', async () => {
      const home = await homeOf(await adminSession(node.homed))
      expect(home.home, 'the org lives on the server').toBe('master')
      expect(home.server?.name).toBe(node.nodeName)
    })

    await test.step(`the admin, signed in at the server, invites an address as ${ROLE} through lgrai.app`, async () => {
      await adminAtServer(page)
      // The dialog opens on the org's default role, which the page knows once its roles have answered.
      const roles = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith('/roles'))
      await page.goto(`${node.masterUrl}/settings/invites`, { waitUntil: 'domcontentloaded' })
      await roles
      await page.getByRole('button', { name: 'Create Invite' }).click()
      await expect(dialog.locator('[data-testid="invite-via-cloud"]')).toBeVisible()
      await dialog.locator('[data-testid="invite-email"] input').fill(email)
      const roleField = dialog.locator('[data-testid="invite-role-select"]')
      shownFirst = (await roleField.locator('.v-select__selection-text').allInnerTexts()).join('|')
      expect(shownFirst, 'the dialog opens on another role than the one invited with').not.toBe(ROLE)
      await openSelect(dialog, /role/i)
      // The menu opens scrolled to the role already chosen and renders only the options in view: as a
      // person does, scroll it up to the role wanted (alphabetically first in the seeded org) and click it.
      const wanted = page.getByRole('option', { name: ROLE, exact: true })
      await expect(async () => {
        await page.getByRole('listbox', { name: /role/i }).hover({ timeout: 2_000 })
        await page.mouse.wheel(0, -1_000)
        await wanted.click({ timeout: 2_000 })
      }).toPass({ timeout: 15_000 })
      await expect(roleField.locator('.v-select__selection-text'), 'the field shows the role chosen').toHaveText(ROLE)
      await dialog.locator('[data-testid="invite-send"]').click()
    })

    await test.step('the result shows the link, and the list shows the invitation', async () => {
      await expect(dialog.locator('[data-testid="invite-result-status"]')).toBeVisible({ timeout: 30_000 })
      const link = await dialog.locator('[data-testid="invite-result-link"] input').inputValue()
      invitePath = new URL(link, node.cloudUrl).pathname
      expect(invitePath, link).toMatch(/^\/invite\/[^/]+$/)
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toBeHidden()
      await expect(invitation).toHaveCount(1, { timeout: 15_000 })
      await expect(invitation.locator('[data-testid="invite-state"]')).toBeVisible()
      await expect(invitation, 'the invitation names the role it was made with').toContainText(ROLE)
    })

    // The newcomer, in a browser of their own, on lgrai.app.
    const newcomer = await browser.newContext({ baseURL: node.cloudUrl, ignoreHTTPSErrors: true })
    try {
      const guest = await newcomer.newPage()

      await test.step('on lgrai.app the newcomer opens the link and registers', async () => {
        await guest.goto(invitePath, { waitUntil: 'domcontentloaded' })
        await expect(guest.locator('[data-testid="invite-on-server"]')).toBeVisible({ timeout: 15_000 })
        await guest.getByRole('link', { name: 'Register to join' }).click()
        await guest.waitForURL(u => u.pathname === '/auth/register', { timeout: 15_000 })
        await guest.getByLabel('First Name').fill('Nova')
        await guest.getByLabel('Last Name').fill('Joiner')
        await guest.getByLabel('Email', { exact: true }).fill(email)
        await guest.getByLabel('Username').fill(`nova${stamp}`)
        // #1411: the password registered never signs in; the activation link's reader chooses the account's own.
        await guest.getByLabel('Password', { exact: true }).fill(registered)
        await guest.getByRole('button', { name: 'Register' }).click()
        await expect(guest.getByText('Check your email')).toBeVisible({ timeout: 15_000 })
      })

      await test.step('the activation link lgrai.app mailed, read from its log, asks for the password and activates the account', async () => {
        await guest.goto(await activationLink(email), { waitUntil: 'domcontentloaded' })
        // #1411: opening the link proves the address, so its reader chooses the password here, and is signed in.
        await expect(guest.getByRole('button', { name: /activate and sign in/i })).toBeVisible({ timeout: 15_000 })
        await guest.getByLabel(/^new password$/i).fill(password)
        await guest.getByLabel(/repeat the new password/i).fill(password)
        await guest.getByRole('button', { name: /activate and sign in/i }).click()
        await guest.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
      })

      await test.step('the newcomer signs in, accepts, and the page says the server adds them when it connects', async () => {
        await guest.goto('/auth/login', { waitUntil: 'domcontentloaded' })
        await fillSignIn(guest, email, password)
        await guest.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
        await guest.goto(invitePath, { waitUntil: 'domcontentloaded' })
        await guest.locator('[data-testid="invite-join"]').click()
        const state = guest.locator('[data-testid="invite-join-state"]')
        await expect(state).toContainText('Invitation accepted', { timeout: 15_000 })
        await expect(state.locator('[data-state="accepted"]')).toContainText("The organization's server adds you the next time it connects")
      })
    } finally {
      await newcomer.close()
    }

    const accepted = Date.now()
    await test.step(`back at the server, the invitation says Joined within ${JOINED_WITHIN / 1000} s (the server's round)`, async () => {
      await expect(async () => {
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(invitation.locator('[data-testid="invite-state"]')).toHaveText('Joined', { timeout: 5_000 })
      }).toPass({ timeout: JOINED_WITHIN, intervals: [3_000] })
      console.log(`node-invite: invited as ${ROLE} (the dialog opened on "${shownFirst}"), Joined ${Math.round((Date.now() - accepted) / 1000)} s after the acceptance`)
    })

    await test.step('and the users page lists the newcomer with the role they were invited with', async () => {
      await page.goto(`${node.masterUrl}/settings/users`, { waitUntil: 'domcontentloaded' })
      const member = page.getByRole('row').filter({ hasText: email })
      await expect(member).toHaveCount(1, { timeout: 15_000 })
      await expect(member, 'the newcomer has the role they were invited with').toContainText(ROLE)
    })

    // The newcomer in the shop: a local password set on lgrai.app, which the server's credential feed takes.
    const local = `nc-local-${stamp}-${Math.random().toString(36).slice(2, 10)}`
    const later = await browser.newContext({ baseURL: node.cloudUrl, ignoreHTTPSErrors: true })
    try {
      const guest = await later.newPage()
      await test.step('on lgrai.app the newcomer sets a local password for the org on the server', async () => {
        await guest.goto('/auth/login', { waitUntil: 'domcontentloaded' })
        await fillSignIn(guest, email, password)
        await guest.waitForURL(u => !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
        await guest.goto('/account', { waitUntil: 'domcontentloaded' })
        const card = guest.locator('[data-testid="onprem-credentials"]')
        const row = card.locator(`[data-testid="onprem-${node.homed.orgSlug}-password"]`)
        await expect(row, 'the account page lists the org on the server, with no local password yet').toContainText('Not set', { timeout: 15_000 })
        await row.getByRole('button', { name: 'Set' }).click()
        const dialog = guest.getByRole('dialog')
        await dialog.getByLabel('Current password').fill(password)
        await dialog.getByLabel('Local password', { exact: true }).fill(local)
        await dialog.getByLabel('Repeat the local password').fill(local)
        await dialog.locator('[data-testid="onprem-save"]').click()
        await expect(dialog).toBeHidden()
        await expect(card).toContainText('Saved. The server receives it within a minute while it is online.')
      })
    } finally {
      await later.close()
    }

    await test.step("at the server, once its credential feed has the password, it signs the newcomer in, into the org", async () => {
      // As node-onprem-credentials asks: each refused sign-in counts toward the lock (a success clears
      // the count), so at most `SIGN_IN_TRIES` of them, 30 s apart, the feed's own tick.
      let tries = 0
      let answer = 0
      let orgName = ''
      await expect.poll(async () => {
        if (tries < SIGN_IN_TRIES) {
          tries += 1
          const r = await server('/api/auth/login', { body: { orgSlug: node.homed.orgSlug, username: email, password: local } })
          answer = r.status
          orgName = String(r.json?.org?.name ?? '')
        }
        return answer
      }, { message: `the server holds the newcomer's local password (asked ${SIGN_IN_TRIES} times at most)`, timeout: 120_000, intervals: [30_000] }).toBe(200)
      const shop = await browser.newContext({ ignoreHTTPSErrors: true })
      try {
        const there = await shop.newPage()
        await there.goto(`${node.masterUrl}/auth/login`, { waitUntil: 'domcontentloaded' })
        await fillSignIn(there, email, local)
        await there.waitForURL(u => u.origin === new URL(node.masterUrl).origin && !u.pathname.startsWith('/auth/'), { timeout: 30_000 })
        expect(orgName, 'the server names the org it signs the newcomer into').not.toBe('')
        await expect(there.getByTestId('org-switcher')).toContainText(orgName, { timeout: 15_000 })
      } finally {
        await shop.close()
      }
    })
  })

  test('a linked server makes nobody locally: "add user" opens the invitation, and the API refuses the form', async ({ page }) => {
    test.skip(!node.masterUrl, NO_SERVER_FRONT)
    test.setTimeout(120_000)

    await test.step('on the users page, "add user" opens the invitation through lgrai.app and no local form', async () => {
      await adminAtServer(page)
      await page.goto(`${node.masterUrl}/settings/users`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.locator('[data-testid="invite-via-cloud"]')).toBeVisible()
      await expect(dialog.locator('[data-testid="invite-email"]')).toBeVisible()
      await expect(dialog.getByLabel('Password', { exact: true }), 'the local form asks for a password').toHaveCount(0)
    })

    await test.step("the admin's own session asking the server for a local user is answered 409 invite_only", async () => {
      const signIn = await server('/api/auth/login', { body: { orgSlug: node.homed.orgSlug, username: node.homed.email, password: node.homed.localPassword } })
      expect(signIn.status, JSON.stringify(signIn.json).slice(0, 200)).toBe(200)
      const orgId = String(signIn.json.org?.id ?? signIn.json.user?.orgId ?? '')
      const stamp = Date.now().toString(36)
      const r = await server(`/api/org/${orgId}/user`, {
        token: String(signIn.json.token),
        body: { email: `local-${stamp}@e2e.invalid`, username: `local${stamp}`, password: `local-${stamp}-password`, firstName: 'Local', lastName: 'Person' },
      })
      expect(r.status, JSON.stringify(r.json).slice(0, 300)).toBe(409)
      expect(r.json?.code, JSON.stringify(r.json).slice(0, 300)).toBe('invite_only')
    })
  })
})
