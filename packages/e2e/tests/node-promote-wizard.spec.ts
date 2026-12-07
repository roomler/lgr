import { test, expect } from '@playwright/test'
import { NO_CUT, NO_STACK, adminSession, cloud, cloudSignIn, cutOff, homeOf, moveToServer, node, relink } from './helpers/node'

/**
 * FR-20.81: when the org's server is gone for good, its admin makes the cloud's copy the org's home
 * again from the Servers page. The page offers it only for a server the cloud cannot hear, and asks
 * for evidence, not a confirmation: what happened to the server, its tills disconnected, the org's
 * name typed. A switched-off server must have been silent for 24 hours; a destroyed one need not.
 *
 * The org is `E2E_ORG_SLUG` on the server (moved there through the API first when the spec runs
 * alone). The cut (`E2E_NODE_CUT_FILE`) takes the ONE server offline for both orgs: the link is put
 * back in a `finally`, and the spec waits until the cloud says the server is online again, which
 * `node-readonly-mirror` (after this file by name) asserts.
 *
 * The promotion itself needs a copy on the cloud to promote: the mirror's pages, which only a real
 * supervisor sends (`E2E_NODE_SUPERVISOR`). The stand-in has none, so its copy check fails and Start is
 * disabled from the moment the dialog opens, whatever the evidence: there the steps that read Start
 * skip (`NO_COPY`), and the refusal is asked where it is made, of the call Start sends, with the
 * evidence the dialog holds. Where a supervisor runs, the copy becomes the org's home and its legal
 * numbering stays locked until the site's last numbers are recorded. That leaves the org on the
 * cloud (the state rule in `helpers/node.ts`).
 */
test.skip(!node.cloudUrl, NO_STACK)
test.skip(!node.cutFile, NO_CUT)

/** Why a step that reads Start runs only where the cloud holds a copy of the org to promote. */
const NO_COPY = 'no copy of the org on the cloud (only a real supervisor sends it, E2E_NODE_SUPERVISOR): '
  + 'Start is disabled from the moment the dialog opens, whatever the evidence, so reading it here proves nothing'

test.describe("promoting the cloud's copy when the server is gone", () => {
  test.describe.configure({ retries: 0 })

  test('offered only for a server the cloud cannot hear, on evidence; the link comes back', async ({ page }) => {
    test.setTimeout(300_000)
    const session = await adminSession()
    if ((await homeOf(session)).home === 'here') await moveToServer(session)
    expect((await homeOf(session)).home, 'the org lives on the server').toBe('master')
    // The other org on the same server: what a cut takes offline too, and what the link's return is read on.
    const other = await adminSession(node.homed)
    const orgName = String((await cloud('/api/auth/me', { token: session.token })).json?.org?.name ?? '')
    const orgSlug = node.orgSlug

    const row = page.locator('tbody tr').filter({ has: page.getByText(node.nodeName, { exact: true }) })
    const promote = row.locator('[data-test="promote"]')
    const dialog = page.getByRole('dialog').filter({ has: page.locator('[data-test="promote-checks"]') })
    const check = (title: string) => dialog.locator('[data-test="promote-checks"] .v-list-item').filter({ hasText: title })
    const start = dialog.locator('[data-test="start-promote"]')
    const silence = dialog.getByText('promoting a switched-off server needs 24 hours of silence', { exact: false })
    const destroyed = dialog.getByLabel('It is destroyed, or gone for good')
    const tills = dialog.getByLabel('Its tills are disconnected from it')
    const typedName = dialog.getByLabel(`Type ${orgSlug} to confirm`)

    await cloudSignIn(page)
    await page.goto('/settings/servers', { waitUntil: 'domcontentloaded' })
    await expect(row).toHaveCount(1, { timeout: 15_000 })

    await test.step('while the cloud hears the server, there is nothing to promote: the org is moved back instead', async () => {
      await expect(row.locator('[data-test="move-back"]')).toBeVisible()
      await expect(promote).toHaveCount(0)
    })

    try {
      await test.step('cut off: the cloud hears neither org\'s server, and the page offers the promotion', async () => {
        await cutOff(session)
        expect((await homeOf(other)).online, 'one server: the other org\'s goes offline with it').toBe(false)
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(promote).toBeVisible({ timeout: 15_000 })
      })

      await test.step('the dialog checks the server is gone', async () => {
        await promote.click()
        await expect(dialog).toContainText(`Make lgrai.app's copy the home of ${orgName}`, { timeout: 15_000 })
        for (const title of ['The organization lives on one of its servers', 'No other move is under way', 'The server is not connected']) {
          await expect(check(title).locator('.mdi-check-circle'), title).toHaveCount(1)
        }
        if (node.supervisor) {
          await expect(check('lgrai.app keeps a copy of it').locator('.mdi-check-circle')).toHaveCount(1)
          await expect(dialog.locator('[data-test="promote-loss"]')).toContainText('are not on lgrai.app')
        } else {
          // The stand-in sends the cloud no page of the server: there is no copy to promote.
          await expect(check('lgrai.app keeps a copy of it').locator('.mdi-close-circle')).toHaveCount(1)
          await expect(check('lgrai.app keeps a copy of it')).toContainText('lgrai.app holds no mirror of this organisation to promote')
          await expect(dialog.locator('[data-test="promote-loss"]')).toContainText('lgrai.app holds no change from this server.')
        }
      })

      await test.step('with a copy to promote, nothing starts before the evidence is given', async step => {
        step.skip(!node.supervisor, NO_COPY)
        await expect(start).toBeDisabled()
      })

      await test.step('a switched-off server needs a day of silence; a destroyed one does not', async () => {
        await dialog.getByLabel('It is switched off').check()
        await expect(silence).toBeVisible()
        await destroyed.check()
        await expect(silence).toHaveCount(0)
        await tills.check()
      })

      await test.step('with a copy to promote, a mistyped org name keeps it back', async step => {
        step.skip(!node.supervisor, NO_COPY)
        await typedName.fill(`${orgSlug}-not`)
        await expect(start).toBeDisabled()
      })
      await typedName.fill(orgSlug)

      if (!node.supervisor) {
        await test.step('every piece of evidence given, the cloud refuses the promotion: it holds no copy', async () => {
          // What the dialog holds is what Start sends; Start is disabled here, so the call is made as it would make it.
          await expect(destroyed).toBeChecked()
          await expect(tills).toBeChecked()
          await expect(typedName).toHaveValue(orgSlug)
          const r = await cloud(`/api/org/${session.orgId}/moves/promote`, {
            token: session.token, body: { hardware: 'destroyed', tillsDisconnected: true, slug: orgSlug },
          })
          expect(`${r.status} ${r.json?.code}`, `the promotion is refused: ${JSON.stringify(r.json).slice(0, 300)}`).toBe('409 preflight_failed')
          const failing = (r.json?.checks ?? []).filter((c: any) => !c.ok).map((c: any) => c.name)
          expect(failing, 'only the copy is missing: the home, no move under way and the lost connection pass').toEqual(['mirror'])
          const home = await homeOf(session)
          expect(`${home.home} ${home.state} ${home.moving} ${home.server?.name}`, 'the org still lives on the server, and no promotion started')
            .toBe(`master active false ${node.nodeName}`)
        })

        await test.step('Cancel closes the dialog: the row\'s promote action takes a click again', async () => {
          await dialog.getByRole('button', { name: 'Cancel' }).click()
          await expect(dialog).toBeHidden()
          // An open dialog's overlay covers the row: a trial click waits until nothing does, and clicks nothing.
          await promote.click({ trial: true, timeout: 10_000 })
        })
      } else {
        await test.step('promoted: the copy is the org\'s home, its legal numbering locked', async () => {
          await expect(start).toBeEnabled()
          await start.click()
          await expect(dialog).toBeHidden()
          await expect(page.getByText("lgrai.app's copy is the organization's home now").first()).toBeVisible({ timeout: 150_000 })
          const home = await homeOf(session)
          expect(home.home).toBe('here')
          expect(home.seriesFrozen?.since, 'the cloud froze the legal series at the promotion').toBeTruthy()
          // The lock as the cloud's page shows it: the card that asks for the site's last numbers, shown
          // while numbering is frozen. Not the server row's chip: only the server's own report sets that,
          // and the server is still cut off here.
          const lastNumbers = page.locator('[data-test="last-numbers"]')
          await expect(lastNumbers).toContainText('Legal numbering is frozen', { timeout: 15_000 })
          await expect(lastNumbers.locator('[data-test="last-numbers-reason"]'))
            .toHaveText("lgrai.app's copy became the organization's home when its server was lost.")
        })
      }
    } finally {
      await relink(other)
    }

    if (!node.supervisor) {
      await test.step('the link back: the server is heard again, and there is nothing to promote', async () => {
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(row.locator('[data-test="move-back"]')).toBeVisible({ timeout: 15_000 })
        await expect(promote).toHaveCount(0)
        const home = await homeOf(session)
        expect(`${home.home} ${home.online}`).toBe('master true')
      })
    }
  })
})
