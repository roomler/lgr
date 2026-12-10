import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { badgeInk } from './helpers/ink'

/**
 * The Products list's stock badges, one per warehouse: dark green on a pale green while a warehouse has some (owner,
 * 2026-12-10, later: "make the Stock badge text darker, e.g. dark green, dark red, so there is more contrast between
 * the text and its background"). Read as the eye gets it, in both themes: at least 4.5:1, what WCAG asks of body text.
 * In the dark theme the ink is a LIGHT green on a dark tint, which is what contrast means there. The red of a
 * warehouse below zero is the till's badge's colour, which `till-product-rows.spec.ts` reads.
 *
 * Articles used: one this spec creates per worker (`E2E-INK-<ts>`), 4 received, deactivated after.
 */
const apiBase = process.env.BASE_URL || 'http://localhost:4001'
let prefix = ''
let call: (method: string, path: string, body?: unknown) => Promise<any>
let productId = ''

test.beforeAll(async () => {
  const login = await (await fetch(`${apiBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgSlug: 'acme-corp', username: 'admin', password: 'test123' }),
  })).json()
  const orgId = login.org?.id || login.org?._id
  call = async (method, path, body) => {
    const res = await fetch(`${apiBase}/api/org/${orgId}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    expect(res.ok, `${method} ${path}`).toBe(true)
    return res.json()
  }
  prefix = `E2E-INK-${Date.now()}${Math.random().toString(36).slice(2, 5)}`
  const warehouses = (await call('GET', '/warehouse/warehouse?size=100')).warehouses || []
  const warehouse = (warehouses.find((w: any) => w.isDefault) || warehouses[0])._id
  const { product } = await call('POST', '/warehouse/product', {
    sku: prefix, name: `E2E Ink ${prefix}`, category: 'Test', type: 'goods', unit: 'pcs', purchasePrice: 1, sellingPrice: 2, taxRate: 20,
  })
  productId = product.id || product._id
  const { stockMovement } = await call('POST', '/warehouse/movement', {
    type: 'receipt', date: new Date().toISOString(), toWarehouseId: warehouse,
    lines: [{ productId, quantity: 4, unitCost: 1, totalCost: 4 }], totalAmount: 4,
  })
  await call('POST', `/warehouse/movement/${stockMovement.id || stockMovement._id}/confirm`, {})
})

test.afterAll(async () => {
  if (productId) await call('DELETE', `/warehouse/product/${productId}`)
})

for (const theme of ['light', 'dark'] as const) {
  test(`a warehouse with stock, ${theme} theme: green text that reads against its badge`, async ({ page }) => {
    // The theme the app starts in (`ui-shared/plugins/vuetify.ts`), set before it loads.
    await page.addInitScript((t) => localStorage.setItem('lgr_theme', t), theme)
    await loginForApp(page)
    await page.goto(`/inventory/products?q=${prefix}`)
    const badge = page.getByTestId('product-stock-badge')
    await expect(badge).toHaveCount(1, { timeout: 15000 })
    await expect(badge).toHaveClass(/text-stock-in/)
    const ink = await badgeInk(badge)
    expect(ink.hue, `the badge's text (${ink.text})`).toBe('green')
    expect(ink.contrast, `the badge's text against its background (${ink.text} on ${ink.background})`).toBeGreaterThanOrEqual(4.5)
  })
}
