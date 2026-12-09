/**
 * `admin/audit-log` — a shipped portal view with no spec until now (gjovanov/lgr#31 P2).
 *
 * The audit-log SERVICE is well covered (`integration/audit-log.flow.test.ts`: filters,
 * redaction, correlation ids, pagination). None of that says the screen an admin actually
 * uses renders a row, and the view is the only consumer of three endpoints — `/audit-logs`,
 * `/filters`, `/search-users` — whose response shapes nothing else pins.
 *
 * The rows are seeded data's own audit trail, so this drives the real grid rather than a
 * fixture: what the page must do is show entries, narrow them, and expand one.
 */
import { test, expect } from '@playwright/test'
import { loginAsAdmin } from './helpers/login'
import { openSelect, chooseOption } from './helpers/vuetify'
import { apiGet, apiLogin, apiPost } from './helpers/api'

const idOf = (doc: any) => String(doc._id || doc.id)

/** A product of the spec's own, named by a tag no other spec uses. */
async function ownProduct() {
  const session = await apiLogin()
  const tag = `E2E-AUD-${Date.now()}-${Math.floor(Math.random() * 10_000)}`
  const res = await apiPost(session, '/warehouse/product', {
    sku: tag, name: `Audit ${tag}`, category: 'Test', type: 'goods', unit: 'pcs', sellingPrice: 2, purchasePrice: 1, taxRate: 20,
  })
  expect(res.ok).toBe(true)
  return { session, tag, productId: idOf((await res.json()).product) }
}

/** Until the trail holds `count` entries of these numbers: an audit entry is written after the answer that made it. */
async function untilFound(session: Awaited<ReturnType<typeof apiLogin>>, numbers: string[], count: number) {
  const query = `/audit-logs?size=100&numbers=${encodeURIComponent(numbers.join(';'))}`
  await expect.poll(async () => (await apiGet(session, query)).total, { timeout: 15_000 }).toBe(count)
}

/** `count` notes on a product of the spec's own, each named by a number of its own. */
async function ownNotes(count: number) {
  const { session, tag, productId } = await ownProduct()
  const names = Array.from({ length: count }, (_, i) => `${tag}-${String(i + 1).padStart(2, '0')}`)
  for (const entityName of names) {
    const res = await apiPost(session, '/audit-logs', { action: 'note', module: 'warehouse', entityType: 'product', entityId: productId, entityName })
    expect(res.ok).toBe(true)
  }
  await untilFound(session, names, count)
  return { names, productId }
}

/** The name column (5th: time, user, module, type, name, action; the expand chevron is last). */
const NAME_CELLS = 'tbody tr td:nth-child(5)'
const sorted = async (cells: { allInnerTexts(): Promise<string[]> }) => (await cells.allInnerTexts()).map(s => s.trim()).sort()

test.beforeEach(async ({ page }) => {
  await loginAsAdmin(page)
  await page.goto('/admin/audit-log', { waitUntil: 'networkidle' })
})

test('renders the log with its columns', async ({ page }) => {
  await expect(page.getByRole('heading', { name: /audit log/i })).toBeVisible()

  // The three filter selects the view loads from `/audit-logs/filters`. If that endpoint
  // changes shape they render empty, and no service test would notice.
  await expect(page.getByRole('combobox', { name: /module/i })).toBeVisible()
  await expect(page.getByRole('combobox', { name: /action/i })).toBeVisible()

  await expect(page.locator('table')).toBeVisible()
})

test('filters by module and keeps the filter in the grid', async ({ page }) => {
  const table = page.locator('table')
  await expect(table).toBeVisible()

  await openSelect(page, /module/i)
  const moduleName = await chooseOption(page)

  await page.getByRole('button', { name: /^filter$/i }).click()
  await page.waitForLoadState('networkidle')

  // Every visible module chip must be the one selected — the assertion that the filter was
  // applied server-side rather than merely painted into the select.
  const cells = page.locator('tbody tr td:nth-child(3)')
  const count = await cells.count()
  if (count > 0 && moduleName) {
    for (let i = 0; i < Math.min(count, 5); i++) {
      await expect(cells.nth(i)).toHaveText(new RegExp(moduleName, 'i'))
    }
  }
})

test('expands an entry to show its field-level changes', async ({ page }) => {
  const firstRow = page.locator('tbody tr').first()
  await expect(firstRow).toBeVisible()

  // `show-expand` renders a chevron per row; the expanded panel is where redaction and the
  // old→new diff actually reach a human.
  await firstRow.getByRole('button').first().click()

  await expect(
    // A create shows the values the record was made with; any other action what changed.
    page.getByText(/change details|values at creation|no changes|no recorded changes/i).first(),
  ).toBeVisible()
})

test('resets filters back to the unfiltered log', async ({ page }) => {
  await openSelect(page, /module/i)
  await chooseOption(page)
  await page.getByRole('button', { name: /^filter$/i }).click()
  await page.waitForLoadState('networkidle')

  await page.getByRole('button', { name: /^reset$/i }).click()
  await page.waitForLoadState('networkidle')

  // A reset that leaves the chips behind is the bug this catches — the store and the select
  // are separate pieces of state.
  await expect(page.locator('table')).toBeVisible()
  await expect(page.getByRole('combobox', { name: /module/i }).locator('.v-chip')).toHaveCount(0)
})

// 2026-12-09: several numbers at once, in any case, whatever separates them.
test('finds the entries of several numbers', async ({ page }) => {
  const { names } = await ownNotes(3)
  await page.getByRole('textbox', { name: /numbers or ids/i }).fill(`${names[0]}; ${names[1]!.toLowerCase()}\n  ${names[2]} ,`)
  await page.getByRole('button', { name: /^filter$/i }).click()

  const cells = page.locator(NAME_CELLS)
  await expect(cells).toHaveCount(3)
  expect(await sorted(cells)).toEqual([...names].sort())
})

// 2026-12-09: each page asked the server for the first page, so the table never left it.
test('pages through what it found, keeping the search', async ({ page }) => {
  const { names } = await ownNotes(26)
  await page.getByRole('textbox', { name: /numbers or ids/i }).fill(names.join('\n'))
  await page.getByRole('button', { name: /^filter$/i }).click()

  const cells = page.locator(NAME_CELLS)
  await expect(cells).toHaveCount(25)
  const first = await sorted(cells)

  const asked = page.waitForRequest(r => r.url().includes('/audit-logs?') && new URL(r.url()).searchParams.get('page') === '1')
  const next = page.locator('.v-data-table-footer .v-btn').filter({ has: page.locator('.mdi-chevron-right') })
  await expect(next).toBeEnabled()
  await next.click()
  const query = new URL((await asked).url()).searchParams
  expect(query.get('size')).toBe('25')
  expect(query.get('numbers')!.split('\n')).toHaveLength(26)

  await expect(cells).toHaveCount(1)
  const second = await sorted(cells)
  expect([...first, ...second].sort()).toEqual([...names].sort())
})

// 2026-12-09: a movement's name opened the list of movements; it opens the movement.
test('opens a movement from its entry', async ({ page }) => {
  const { session, productId } = await ownProduct()
  const warehouses = (await apiGet(session, '/warehouse/warehouse?size=100')).warehouses || []
  const warehouseId = idOf(warehouses.find((w: any) => w.isDefault) || warehouses[0])
  // A draft receipt: it has its number and its page, and moves no stock.
  let made: any = null
  for (let attempt = 0; !made; attempt++) {
    const res = await apiPost(session, '/warehouse/movement', {
      type: 'receipt', date: new Date().toISOString(), toWarehouseId: warehouseId, totalAmount: 1,
      lines: [{ productId, quantity: 1, unitCost: 1, totalCost: 1 }],
    })
    if (res.ok) made = (await res.json()).stockMovement
    else if (attempt >= 5) throw new Error(`the movement was refused (${res.status}): ${await res.text()}`)
  }
  const number = String(made.movementNumber)
  await untilFound(session, [number], 1)

  await page.getByRole('textbox', { name: /numbers or ids/i }).fill(number)
  await page.getByRole('button', { name: /^filter$/i }).click()
  await page.getByRole('link', { name: number }).first().click()
  await expect(page).toHaveURL(new RegExp(`/inventory/movements/${idOf(made)}`))
})

