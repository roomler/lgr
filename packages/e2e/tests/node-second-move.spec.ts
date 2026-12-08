import { test, expect } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { NO_SERVER_FRONT, NO_STACK, adminSession, cloud, cloudSignIn, homeOf, moveToServer, node, server, serverId } from './helpers/node'

/**
 * FR-20.80 (B31): a second move to the same server. An org moved to its server and back leaves a
 * read-only copy there, and the next move to that server takes the copy over: the checks on the
 * Servers page say so in a line of their own (`take_over`) before the admin starts the move.
 *
 * The org is `E2E_SPARE_ORG_SLUG`, an org of its own that a lane hands over on the cloud with the
 * server registered for it at Full. A spec cannot make one: a server joins an org by a request signed
 * with its own key, which only its supervisor holds. The spec leaves the org on the server.
 *
 * By name this file runs after `node-readonly-mirror` and before `node-servers`. That is right by the
 * rule in `helpers/node.ts`: it moves only its own org, which no other spec reads, and it leaves the
 * one server linked and online, as it found it once the cut of `node-promote-wizard` was put back.
 *
 * This journey has not run anywhere yet: no lane hands over an org of its own today, so its first run
 * belongs to the lane that does.
 */
const NO_SUPERVISOR = 'no real supervisor runs the server (E2E_NODE_SUPERVISOR): a move back needs the server\'s mirror, which only a real supervisor sends'
const NO_SPARE = 'no org of its own handed over (E2E_SPARE_ORG_SLUG): only a lane can hand one over, with the server registered for it'

test.skip(!node.cloudUrl, NO_STACK)
test.skip(!node.supervisor, NO_SUPERVISOR)
test.skip(!node.spare.orgSlug, NO_SPARE)
test.skip(!node.masterUrl, NO_SERVER_FRONT)

test.describe('a second move to the same server', () => {
  // No retry: a second attempt would start from where the first left the org, not from the lane's.
  test.describe.configure({ retries: 0 })

  test('there and back through the API, then to the same server again in the browser', async ({ page }) => {
    test.setTimeout(900_000)
    const org = node.spare
    const session = await adminSession(org)
    const moves = `/api/org/${session.orgId}/moves`
    const local = `lp-${randomBytes(12).toString('hex')}`
    const name = `E2E second move ${Date.now().toString(36)}`
    let contactId = ''
    /** The admin signed in at the server, with the local password that travels with a move. */
    const onServer = async () => {
      const r = await server('/api/auth/login', { body: { orgSlug: org.orgSlug, username: org.email, password: local } })
      expect(r.status, `the admin signs in at the server: ${JSON.stringify(r.json).slice(0, 200)}`).toBe(200)
      return String(r.json.token)
    }

    const row = page.locator('tbody tr').filter({ has: page.getByText(node.nodeName, { exact: true }) })
    const dialog = page.getByRole('dialog').filter({ has: page.locator('[data-test="move-checks"]') })
    const start = dialog.locator('[data-test="start-move"]')

    await test.step('the spare org lives on the cloud', async () => {
      const before = await homeOf(session)
      expect(before.home, 'a lane hands the spare org over on the cloud').toBe('here')
    })

    await test.step('it moves to the server through the API, its admin with a local password', async () => {
      const set = await cloud(`/api/auth/onprem/${session.orgId}/password`, { method: 'PUT', token: session.token, body: { secret: local, currentPassword: org.password } })
      expect(set.status, `the local password is set: ${JSON.stringify(set.json).slice(0, 200)}`).toBe(200)
      await moveToServer(session)
    })

    await test.step('one contact is written at the server', async () => {
      const made = await server(`/api/org/${session.orgId}/invoicing/contact`, { token: await onServer(), body: { type: 'customer', companyName: name } })
      expect(made.status, JSON.stringify(made.json).slice(0, 200)).toBe(200)
      contactId = String(made.json?.contact?._id ?? '')
      expect(contactId).not.toBe('')
    })

    await test.step('it moves back through the API, and the cloud is its home again', async () => {
      await expect.poll(async () => {
        const r = await cloud(`${moves}/preflight`, { token: session.token, body: { to: 'global' } })
        return r.json?.ok === true ? 'ok' : JSON.stringify((r.json?.checks ?? []).filter((c: any) => !c.ok))
      }, { message: 'the move back passes its checks', timeout: 120_000, intervals: [2_000] }).toBe('ok')
      const started = await cloud(`${moves}/`, { token: session.token, body: { to: 'global' } })
      expect(started.status, `the move back starts: ${JSON.stringify(started.json).slice(0, 300)}`).toBe(200)
      await expect.poll(async () => (await cloud(`${moves}/current`, { token: session.token })).json?.move?.state, {
        message: 'the move back ends', timeout: 300_000, intervals: [2_000],
      }).toMatch(/^(done|aborted)$/)
      const move = (await cloud(`${moves}/current`, { token: session.token })).json?.move
      expect(`${move?.kind} ${move?.state}`, `the move back ended: ${JSON.stringify(move).slice(0, 300)}`).toBe('to_global done')
      const home = await homeOf(session)
      expect(`${home.home} ${home.state}`).toBe('here active')
    })

    await test.step('in the browser, the move to the same server: its line for the old copy passes', async () => {
      // The checks settled first: the change of home closed the server's bulk socket, and it comes back.
      const nodeId = await serverId(session)
      await expect.poll(async () => {
        const r = await cloud(`${moves}/preflight`, { token: session.token, body: { nodeId } })
        return (r.json?.checks ?? []).filter((c: any) => !c.ok && c.name !== 'credentials').map((c: any) => c.name).join(' ') || 'ready'
      }, { message: 'the checks pass, but for people without a local password, whom the admin ticks', timeout: 120_000, intervals: [2_000] }).toBe('ready')
      await cloudSignIn(page, org)
      await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
      await expect(row).toHaveCount(1, { timeout: 15_000 })
      await row.locator('[data-test="move-here"]').click()
      await expect(dialog).toContainText(`to ${node.nodeName}`, { timeout: 15_000 })
      const oldCopy = dialog.locator('[data-test="check-take_over"]')
      await expect(oldCopy.locator('.mdi-check-circle'), 'the line for the old copy passes').toHaveCount(1)
      await expect(oldCopy).toContainText("lgrai.app's record says")
      await expect(dialog.locator('[data-test^="check-old_copy"]')).toHaveCount(0)
      // Whoever has no local password for the server goes without one, ticked as the person does it.
      for (const box of await dialog.locator('[data-test="allow-missing"]').getByRole('checkbox').all()) await box.check()
      await expect(start).toBeEnabled()
    })

    await test.step("the move runs, and the server is the org's home again", async () => {
      await start.click()
      await expect(dialog).toBeHidden()
      await expect(page.getByText(`${node.nodeName} is the organization's home now`).first()).toBeVisible({ timeout: 300_000 })
      // Online again before the next spec: the change of home closes the server's bulk socket.
      await expect.poll(async () => {
        const h = await homeOf(session)
        return `${h.home} ${h.server?.name} ${h.state} ${h.online}`
      }, { message: 'the cloud says the org lives on the server, online', timeout: 60_000, intervals: [1_000] }).toBe(`master ${node.nodeName} active true`)
    })

    await test.step('the contact written at the server before is still there', async () => {
      const r = await server(`/api/org/${session.orgId}/invoicing/contact/${contactId}`, { token: await onServer() })
      expect(r.status, JSON.stringify(r.json).slice(0, 200)).toBe(200)
      expect(r.json?.contact?.companyName).toBe(name)
    })
  })
})
