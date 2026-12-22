import { test, expect } from '@playwright/test'
import { NO_STACK, adminSession, cloud, cloudSignIn, homeOf, node } from './helpers/node'

/**
 * FR-20.70, B32: the org's administrator has the cloud's copy made equal to its server again, from the Servers
 * page, and sees it run and end.
 *
 * It needs a server whose supervisor sends pages: the stand-in stack has none, so the cloud holds no page of the
 * org there and the card offers no reconcile. The org is `node.homed`, and nothing in it changes: the server
 * sends again what the copy holds already (the state rule in `helpers/node.ts`).
 */
test.skip(!node.cloudUrl || !node.homed.orgSlug, NO_STACK)

test('an administrator reconciles the copy from the Servers page', async ({ page }) => {
  test.setTimeout(300_000)
  const session = await adminSession(node.homed)
  const home = await homeOf(session)
  expect(home.home, 'the cloud says the org lives on a server').toBe('master')
  const read = async () => (await cloud(`/api/org/${session.orgId}/nodes/mirror`, { token: session.token })).json?.mirror
  const before = await read()
  test.skip(before?.ask?.why === 'no_copy', 'no supervisor runs here: the server has sent the cloud no page of the org to reconcile')

  await cloudSignIn(page, node.homed)
  await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
  const card = page.locator('[data-test="mirror-files"]')
  await card.locator('[data-test="mirror-reconcile-start"]').click({ timeout: 15_000 })
  await expect(card.locator('[data-test="mirror-reconcile-progress"]')).toBeVisible()
  await expect(card.locator('[data-test="mirror-reconcile-start"]'), 'one at a time').toHaveCount(0)

  // The server takes the ask on its next tick, a minute at most; the card follows by itself.
  await expect(card.locator('[data-test="mirror-reconcile-start"]')).toBeVisible({ timeout: 240_000 })
  const after = (await read())?.reconcile
  expect(after?.byHand).toBe(true)
  expect(new Date(after.doneAt).getTime()).toBeGreaterThan(new Date(before?.reconcile?.doneAt ?? 0).getTime())
  await expect(card.locator('[data-test="mirror-reconcile"]')).toContainText('as asked for')
})
