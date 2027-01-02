import { test, expect, type Page } from '@playwright/test'
import { signInForUx, uxApi } from './helpers/ux-budget'

/**
 * #1833: past sixty lines a document draws the fields of the rows in view and shows the others as text. A sale of 700
 * lines had 2,800 fields, opened in 12 s and held 725 MB. What a person does in the grid stays: the keyboard walks
 * every line, a new line comes at the end, the page's find reads every line, and the save holds them all.
 */

type Api = Awaited<ReturnType<typeof uxApi>>
let api: Api
let products: any[]
const contacts: Record<'customer' | 'supplier', any> = {} as any
let papers = 0
let stamp = ''
const today = () => new Date().toISOString().split('T')[0]

test.beforeAll(async () => {
  // Here, not above: a worker that gets this file a second time runs this again, and the same codes were refused.
  stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  api = await uxApi()
  products = await Promise.all(Array.from({ length: 70 }, async (_, i) => (await api.post('/warehouse/product', {
    sku: `E2E-LD-${stamp}-${i}`, name: `E2E дълъг ${stamp} ${String(i).padStart(2, '0')}`, category: 'General', type: 'goods', unit: 'pcs', purchasePrice: 2, sellingPrice: 10 + i, taxRate: 20,
  })).product))
  for (const type of ['customer', 'supplier'] as const) contacts[type] = (await api.post('/invoicing/contact', { type, companyName: `E2E дълъг ${type} ${stamp}` })).contact
})

/** A draft of `count` lines; line `i` is of `i % 5 + 1` pieces at 1.00. */
async function draft(count: number, over: Record<string, unknown> = {}): Promise<string> {
  const incoming = over.direction === 'incoming'
  const answer = await api.post('/invoices', {
    type: 'invoice', direction: 'outgoing', contactId: contacts[incoming ? 'supplier' : 'customer']._id, issueDate: today(), dueDate: today(), currency: 'EUR',
    subtotal: 0, taxTotal: 0, total: 0, ...(incoming ? { reference: `LD-${stamp}-${++papers}` } : {}),
    lines: Array.from({ length: count }, (_, i) => ({ productId: products[i % 70]._id, description: `ред ${i + 1} ${products[i % 70].name}`, quantity: i % 5 + 1, unit: 'pcs', unitPrice: 1, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 })),
    ...over,
  })
  expect(answer.invoice?._id, JSON.stringify(answer)).toBeTruthy()
  return answer.invoice._id
}

/** The issued document a note corrects, of the note's own side. */
async function issued(over: object): Promise<string> {
  // A line of no article: nothing to book in a warehouse.
  const lines = [{ description: 'услуга', quantity: 1, unit: 'pcs', unitPrice: 1, discount: 0, taxRate: 20, taxAmount: 0, lineTotal: 0 }]
  const id = await draft(1, 'direction' in over ? { direction: 'incoming', lines } : { lines })
  const { invoice } = await api.post(`/invoices/${id}/send`)
  expect(invoice?._id).toBeTruthy()
  return id
}

const rows = (page: Page) => page.locator('.line-table tbody tr')
const qty = (page: Page, line: number) => rows(page).nth(line - 1).locator('input[type="number"]').first()
/** The line on the screen, with its fields. */
async function goTo(page: Page, line: number) {
  await rows(page).nth(line - 1).scrollIntoViewIfNeeded()
  await expect(qty(page, line)).toBeVisible()
}
const lineOfCursor = (page: Page) => page.evaluate(() => {
  const row = document.activeElement?.closest('.line-table tbody tr')
  return row ? Array.from(row.parentElement!.children).indexOf(row) + 1 : 0
})
async function save(page: Page, id: string) {
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes(`/invoices/${id}`), { timeout: 30000 })
  await page.keyboard.press('Control+s')
  expect((await saved).ok()).toBe(true)
}

test('a sale of three hundred lines: fields in view only, the keyboard walks every line, the save holds them all', async ({ page }) => {
  test.setTimeout(180_000)
  const id = await draft(300)
  await signInForUx(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  await expect(qty(page, 1)).toBeEnabled()
  const count = await rows(page).count()
  expect(count).toBeGreaterThanOrEqual(300)
  expect(await page.locator('.line-table tbody input').count()).toBeLessThan(300)

  // Out of view: no field, its number and its text, on a row as tall as one with fields.
  const far = rows(page).nth(249)
  await expect(far.locator('input')).toHaveCount(0)
  await expect(far).toContainText('250')
  await expect(far).toContainText(`ред 250 ${products[249 % 70].name}`)
  const height = async (line: number) => (await rows(page).nth(line - 1).boundingBox())!.height
  expect(Math.abs(await height(250) - await height(1))).toBeLessThanOrEqual(1)
  // The page's own find reaches it, and its fields are there when it does.
  await expect(async () => {
    expect(await page.evaluate((text) => {
      getSelection()?.removeAllRanges()
      const found = (window as any).find(text)
      // Ctrl+F brings what it found to the screen; a find from a script does not.
      getSelection()?.anchorNode?.parentElement?.scrollIntoView({ block: 'center' })
      return found
    }, 'ред 250 ')).toBe(true)
  }).toPass({ timeout: 5000 })
  await expect(qty(page, 250)).toHaveValue('5')
  await expect(rows(page).first().locator('input')).toHaveCount(0)

  // Enter down the quantities, from the first line to the last: no line is skipped.
  await goTo(page, 1)
  await qty(page, 1).click()
  for (let line = 2; line <= 300; line++) {
    await page.keyboard.press('Enter')
    expect(await lineOfCursor(page)).toBe(line)
  }
  await page.keyboard.press('Control+a')
  await page.keyboard.type('77')
  await expect(rows(page).nth(299)).toContainText('77')
  // Enter goes on from the last line to a new one, and Shift+Enter comes back. (Not Tab: off the last line's price it
  // leaves the grid once the price list has opened, in a short document as in a long one.)
  await page.keyboard.press('Enter')
  expect(await lineOfCursor(page)).toBe(301)
  await page.keyboard.press('Shift+Enter')
  expect(await lineOfCursor(page)).toBe(300)
  // Tab and Shift+Tab cross from line to line in the middle of the document.
  await goTo(page, 150)
  await qty(page, 150).click()
  for (const [key, line] of [['Tab', 151], ['Shift+Tab', 150]] as const) {
    for (let i = 0; i < 8 && await lineOfCursor(page) !== line; i++) await page.keyboard.press(key)
    expect(await lineOfCursor(page)).toBe(line)
  }
  await goTo(page, 300)

  // The row left behind the screen keeps the cursor and what is typed in it.
  await qty(page, 300).click()
  await goTo(page, 1)
  expect(await lineOfCursor(page)).toBe(300)

  await save(page, id)
  const { invoice } = await api.get(`/invoices/${id}`)
  expect(invoice.lines.map((l: any) => l.quantity)).toEqual(Array.from({ length: 300 }, (_, i) => i === 299 ? 77 : i % 5 + 1))
  expect(invoice.lines.every((l: any) => l.unitPrice === 1)).toBe(true)
})

test('a new article at the end of a long sale is priced though its row has left the screen', async ({ page }) => {
  const id = await draft(65)
  await signInForUx(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  await expect(qty(page, 1)).toBeEnabled()
  // The first blank line at the end: typed or scanned, Enter takes the article.
  if (await rows(page).count() === 65) await page.getByRole('button', { name: /Добави ред/ }).click()
  await rows(page).nth(65).scrollIntoViewIfNeeded()
  const field = rows(page).nth(65).getByTestId('product-field').locator('input')
  await field.click()
  await field.pressSequentially(products[7].sku)
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue(products[7].name)
  // The pick puts the cursor in the line's quantity, a moment after.
  await expect(qty(page, 66)).toBeFocused()
  await goTo(page, 1)
  await qty(page, 1).click()
  await expect(rows(page).nth(65).locator('input')).toHaveCount(0)
  await expect(rows(page).nth(65)).toContainText('17.0000')
  await save(page, id)
  const { invoice } = await api.get(`/invoices/${id}`)
  expect(invoice.lines).toHaveLength(66)
  expect(invoice.lines[65]).toMatchObject({ productId: products[7]._id, unitPrice: 17, quantity: 1 })
})

// Every document whose lines stand in this grid (`DocumentForm`).
for (const [name, path, over] of [
  ['a credit note', 'invoices', { type: 'credit_note' }],
  ['a debit note', 'invoices', { type: 'debit_note' }],
  ['a proforma', 'proforma', { type: 'proforma' }],
  ['an offer', 'offer', { type: 'offer' }],
  ['a supplier bill', 'bills', { direction: 'incoming' }],
  ['a supplier credit note', 'bills', { direction: 'incoming', type: 'credit_note' }],
  ['a supplier debit note', 'bills', { direction: 'incoming', type: 'debit_note' }],
] as const) {
  test(`${name} of seventy lines opens, takes a figure on its last line and saves`, async ({ page }) => {
    const note = 'type' in over && over.type.endsWith('_note')
    const id = await draft(70, note ? { ...over, relatedInvoiceId: await issued(over) } : over)
    await signInForUx(page)
    await page.goto(`/invoicing/${path}/${id}/edit`)
    await expect(qty(page, 1)).toBeEnabled()
    await expect(rows(page).nth(69).locator('input')).toHaveCount(0)
    await goTo(page, 70)
    await qty(page, 70).fill('9')
    await save(page, id)
    const { invoice } = await api.get(`/invoices/${id}`)
    expect(invoice.lines.map((l: any) => l.quantity)).toEqual(Array.from({ length: 70 }, (_, i) => i === 69 ? 9 : i % 5 + 1))
  })
}

test('a document of sixty lines is drawn whole', async ({ page }) => {
  const id = await draft(59)
  await signInForUx(page)
  await page.goto(`/invoicing/invoices/${id}/edit`)
  await expect(qty(page, 59)).toBeEnabled()
  expect(await rows(page).count()).toBeLessThanOrEqual(60)
  await expect(rows(page).filter({ hasNot: page.locator('input') })).toHaveCount(0)
})
