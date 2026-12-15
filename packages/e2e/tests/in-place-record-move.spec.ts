import { test, expect, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { apiDelete, apiGet, apiLogin, apiPost, type ApiSession } from './helpers/api'

/**
 * #1274: an edit view that the router moves in place onto another record of the same kind shows that record.
 *
 * A change of the route's `:id` alone used to keep the mounted view, and an edit view reads its record once, on mount:
 * on article A's form, a move to article B's address went on showing A (reproduced on production), and a Save there
 * wrote A's values into B. The shell's `<router-view>` now mounts the view afresh for B
 * (`ui-shared/nav/record-view-key`), and the form's guard asks about A's unsaved edits first, as a leave to another page
 * does (`usePendingChanges`).
 *
 * The move is the app's own router (`$router.push`), as a link to a record of the kind already open makes it; the
 * restore from the Pending Changes panel, the move people make, is walked through the panel itself.
 */

interface Product { _id: string; sku: string; name: string }

let session: ApiSession
const made: string[] = []

test.beforeAll(async () => { session = await apiLogin() })

// A deactivated article is off the Products screen and the pickers, so the specs after this file do not meet these.
test.afterAll(async () => {
  for (const id of made) await apiDelete(session, `/warehouse/product/${id}`)
})

async function makeProduct(tag: string): Promise<Product> {
  const s = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
  const res = await apiPost(session, '/warehouse/product', { sku: `E2E-IPM-${tag}-${s}`, name: `E2E in place ${tag} ${s}`, category: 'General', type: 'goods', unit: 'pcs' })
  expect(res.ok, `create product: ${res.status}`).toBe(true)
  const { product } = await res.json()
  made.push(product._id)
  return product
}

async function stored(id: string): Promise<Product> {
  return (await apiGet(session, `/warehouse/product/${id}`)).product
}

const sku = (page: Page) => page.getByTestId('product-sku').locator('input')
const name = (page: Page) => page.getByTestId('product-name').locator('input')
const leaveDialog = (page: Page) => page.locator('.v-overlay--active .v-card').filter({ hasText: 'You have unsaved changes' })
const editUrl = (p: Product) => new RegExp(`/inventory/products/${p._id}/edit$`)

/** The article's form, with the article in it. */
async function openEdit(page: Page, p: Product) {
  await page.goto(`/inventory/products/${p._id}/edit`)
  await expect(name(page)).toHaveValue(p.name, { timeout: 10000 })
  await expect(sku(page)).toHaveValue(p.sku)
}

/** The element the app is mounted on, as Vue marks it. */
type AppHost = { __vue_app__?: { config: { globalProperties: { $router: { push: (to: string) => Promise<unknown> } } } } }

/** A move by the app's own router, as an in-app link makes it. Not awaited: the form's guard may ask first. */
async function routerPush(page: Page, path: string) {
  await page.evaluate((to) => {
    const host = document.querySelector('#app') as unknown as AppHost | null
    void host?.__vue_app__?.config.globalProperties.$router.push(to)
  }, path)
}

async function save(page: Page) {
  await page.getByRole('button', { name: /^save$/i }).first().click()
  await expect(page.getByText(/saved successfully/i).first()).toBeVisible({ timeout: 10000 })
}

/** Open the Pending Changes panel and restore the entry of `p`. */
async function restoreFromPanel(page: Page, p: Product) {
  await page.locator('.v-app-bar button').filter({ has: page.locator('.mdi-content-save-alert-outline') }).click()
  await page.locator('.v-navigation-drawer--right .v-list-item').filter({ hasText: p.sku }).click()
}

test('on article A\'s form, a move to article B\'s address shows B, and a Save there writes B, not A', async ({ page }) => {
  const a = await makeProduct('A')
  const b = await makeProduct('B')
  await loginForApp(page)
  await openEdit(page, a)

  await routerPush(page, `/inventory/products/${b._id}/edit`)
  await expect(page).toHaveURL(editUrl(b))
  await expect(sku(page)).toHaveValue(b.sku)
  await expect(name(page)).toHaveValue(b.name)
  // A was left untouched: nothing to ask about.
  await expect(leaveDialog(page)).toHaveCount(0)

  await name(page).fill(`${b.name} saved`)
  await save(page)
  const [afterA, afterB] = await Promise.all([stored(a._id), stored(b._id)])
  expect([afterB.sku, afterB.name]).toEqual([b.sku, `${b.name} saved`])
  expect([afterA.sku, afterA.name]).toEqual([a.sku, a.name])
})

test('on article A\'s form, a restore of article B\'s kept edit from the panel opens B with the edit in it', async ({ page }) => {
  const a = await makeProduct('A')
  const b = await makeProduct('B')
  await loginForApp(page)

  // B's edit, left unsaved for the list: the guard asks, and keeps it under Pending Changes.
  await openEdit(page, b)
  await name(page).fill(`${b.name} kept`)
  await page.getByTestId('form-back').click()
  await expect(leaveDialog(page)).toHaveCount(1)
  await leaveDialog(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).toHaveURL(/\/inventory\/products(\?|$)/)

  // On A's form, the panel restores B in place: B's form, with the kept edit applied, and the restore's query gone.
  await openEdit(page, a)
  await restoreFromPanel(page, b)
  await expect(page).toHaveURL(editUrl(b))
  await expect(sku(page)).toHaveValue(b.sku)
  await expect(name(page)).toHaveValue(`${b.name} kept`)
  await expect(leaveDialog(page)).toHaveCount(0)

  await save(page)
  const [afterA, afterB] = await Promise.all([stored(a._id), stored(b._id)])
  expect([afterB.sku, afterB.name]).toEqual([b.sku, `${b.name} kept`])
  expect([afterA.sku, afterA.name]).toEqual([a.sku, a.name])
})

test('an unsaved edit of article A, moved in place to article B, is asked about: Cancel stays on A, Confirm keeps it', async ({ page }) => {
  const a = await makeProduct('A')
  const b = await makeProduct('B')
  await loginForApp(page)
  await openEdit(page, a)
  await name(page).fill(`${a.name} unsaved`)

  // Asked, as a leave to another page is; Cancel stays on A with the edit.
  await routerPush(page, `/inventory/products/${b._id}/edit`)
  await expect(leaveDialog(page)).toHaveCount(1)
  await leaveDialog(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(leaveDialog(page)).toHaveCount(0)
  await expect(page).toHaveURL(editUrl(a))
  await expect(sku(page)).toHaveValue(a.sku)
  await expect(name(page)).toHaveValue(`${a.name} unsaved`)

  // Confirm: B is shown, and A's edit is kept under Pending Changes, from where it opens on A again.
  await routerPush(page, `/inventory/products/${b._id}/edit`)
  await expect(leaveDialog(page)).toHaveCount(1)
  await leaveDialog(page).getByRole('button', { name: 'Confirm' }).click()
  await expect(page).toHaveURL(editUrl(b))
  await expect(sku(page)).toHaveValue(b.sku)
  await expect(name(page)).toHaveValue(b.name)

  await restoreFromPanel(page, a)
  await expect(page).toHaveURL(editUrl(a))
  await expect(sku(page)).toHaveValue(a.sku)
  await expect(name(page)).toHaveValue(`${a.name} unsaved`)
  // Nothing was written on the way.
  expect((await stored(a._id)).name).toBe(a.name)
  expect((await stored(b._id)).name).toBe(b.name)
})
