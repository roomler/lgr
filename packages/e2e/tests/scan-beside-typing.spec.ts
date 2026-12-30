import { test, expect, type Locator, type Page } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { activeContact, apiGet, apiLogin, apiPost } from './helpers/api'
import { draftBill } from './helpers/bills'
import { FORMS, articles, keys, lines, makeArticles, open, search } from './helpers/scanner'

/**
 * FR-33.21 (#1833), after the review of #1874: what a person types beside a scanner. A price with a sign no figure has was
 * taken for a code and put back; a document saved while a code was looked up went without its article, and a quantity
 * typed meanwhile went to the line above; a scanner that paused inside its code left the first figures as a quantity.
 */

const form = (name: string) => FORMS.find((f) => f.name === name)!
const rows = (page: Page) => page.locator('.line-table tbody tr, tr[data-kind="line"], [data-testid="count-line"], form tbody tr:has([data-testid="product-field"])')
const quantity = (page: Page, i: number) => rows(page).nth(i).locator('input[type="number"]').first()
const missed = (page: Page) => page.getByTestId('scan-missed')

/** The lookups of scanned codes answer this late. */
const slowLookup = (page: Page, ms: number) => page.route('**/warehouse/product/lookup**', async (route) => {
  await new Promise((r) => setTimeout(r, ms))
  await route.continue().catch(() => {})
})

/** The form with the first article on its first line, by a scan, and the cursor in that line's quantity. */
async function scannedOnce(page: Page, name: string) {
  const { names, barcodes } = await articles()
  await open(page, form(name))
  await keys(page, barcodes[0])
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × ${form(name).quantity}`])
  await expect(quantity(page, 0)).toBeFocused()
}

test('a price with a sign that is no figure is the person\'s, at 60 ms a key and all at once', async ({ page }) => {
  await scannedOnce(page, 'bill')
  const price = rows(page).first().getByTestId('price-plain').locator('input')
  for (const pace of [60, 0]) {
    for (const [typed, value] of [['1 234,50', '1234.5000'], ['3,,50', '3,,50'], ['12.50лв', '12.5000'], ['1234567лв', '1234567.0000']] as const) {
      await price.click()
      await price.press('Control+a')
      await keys(page, typed, pace, false)
      await page.waitForTimeout(400)
      await price.press('Tab')
      expect.soft(await price.inputValue(), `„${typed}" at ${pace} ms a key`).toBe(value)
      await expect.soft(missed(page)).toHaveCount(0)
    }
  }
})

/**
 * #1882: a code read while a text a number field cannot hold („1 234,5") still stands in the field. The code's keys were
 * taken back and the field, a number field again by then, was handed that text: it read it as empty, and 0 was stored.
 */
const PRICE = '[data-testid="price-plain"] input, [data-testid="price-combobox"] input, [data-testid="order-line-price"] input, td[data-col="unitCost"] input, td[data-col="price"] input'
/** The figure the cell shows, in a field or as the list's text. */
const shows = (cell: Locator) => cell.evaluate((td) => Number(td.querySelector('[data-testid="price-value"]')?.textContent ?? td.querySelector('input')!.value))
for (const { name } of FORMS) {
  test(`${name}: a figure with its thousands apart stays when the next article is scanned over it`, async ({ page }) => {
    const { barcodes } = await articles()
    await scannedOnce(page, name)
    const line = rows(page).first()
    const fields = [line.locator('.decimal-field input, input[type="number"]').first(), line.locator(PRICE).first()]
    let scanned = 1
    for (const [i, field] of fields.entries()) {
      if (i && name === 'stock count') continue
      for (const text of ['1 234,5', '1.234,5']) {
        await field.focus()
        await page.keyboard.press('ControlOrMeta+a')
        await page.keyboard.type(text, { delay: 60 })
        await page.waitForTimeout(300)
        await keys(page, barcodes[scanned % 4])
        // The count puts an article it has already on that article's line.
        if (name === 'stock count') await page.waitForTimeout(900)
        else await expect.poll(async () => (await lines(page)).length, { timeout: 10000 }).toBe(scanned + 1)
        scanned++
        await page.waitForTimeout(400)
        const cell = field.locator('xpath=ancestor::td[1]')
        expect.soft(await shows(cell), `${i ? 'price' : 'quantity'} „${text}"`).toBe(1234.5)
      }
    }
    await expect(missed(page)).toHaveCount(0)
  })
}

test('what stood in a bill\'s fields when a code was read is what is stored, and the article\'s new buying price', async ({ page }) => {
  const { barcodes } = await articles()
  const bill = await draftBill()
  await loginForApp(page)
  await page.goto(`/invoicing/bills/${bill.id}/edit`)
  const field = rows(page).first().getByTestId('price-plain').locator('input')
  await expect(field).toHaveValue('2.7500', { timeout: 15000 })
  await expect(page.locator('.line-table thead th').filter({ hasText: /^Buying Price$/ })).toHaveCount(1)
  const over = async (text: string[], barcode: string) => {
    await field.focus()
    await page.keyboard.press('ControlOrMeta+a')
    for (const key of text) await page.keyboard.press(key, { delay: 40 })
    await page.waitForTimeout(300)
    const at = await rows(page).count()
    await keys(page, barcode)
    await expect.poll(() => rows(page).count(), { timeout: 10000 }).toBeGreaterThan(at)
    await page.waitForTimeout(400)
  }
  // A text that is no figure is there again, marked: the price is not 0, and nothing is saved over it.
  for (const [i, text] of ['-', '3,,5'].entries()) {
    await over([...text], barcodes[i + 1])
    expect.soft(await field.evaluate((el: HTMLInputElement) => { if (el.type === 'number') el.select(); return el.type === 'number' ? document.getSelection()!.toString() : el.value }), `„${text}"`).toBe(text)
    await page.keyboard.press('Tab')
    await expect.soft(rows(page).first().getByTestId('price-plain')).toHaveClass(/v-input--error/)
  }
  await over(['3', ',', '5', ',', 'Backspace'], barcodes[3])
  await expect(field).toHaveValue(/^3\.50*$/)
  const saved = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes(bill.id))
  await page.keyboard.press('ControlOrMeta+s')
  const body = (await saved).postDataJSON()
  expect(body.lines[0]).toMatchObject({ unitPrice: 3.5 })
  expect(body.productUpdates).toContainEqual(expect.objectContaining({ productId: bill.refs.product._id, purchasePrice: 3.5 }))
})

test('a word typed fast into a quantity adds no article', async ({ page }) => {
  const { skus } = await articles()
  for (const name of ['bill', 'stock movement']) {
    await scannedOnce(page, name)
    await keys(page, skus[2], 60, false)
    await page.waitForTimeout(1500)
    expect.soft((await lines(page)).length, name).toBe(1)
    await expect.soft(missed(page)).toHaveCount(0)
  }
})

test('a key held down in a quantity is the person\'s', async ({ page }) => {
  await scannedOnce(page, 'bill')
  const cdp = await page.context().newCDPSession(page)
  for (let i = 0; i < 9; i++) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '1', code: 'Digit1', windowsVirtualKeyCode: 49, text: '1', unmodifiedText: '1', autoRepeat: i > 0 })
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '1', code: 'Digit1', windowsVirtualKeyCode: 49 })
  await page.waitForTimeout(500)
  await expect(quantity(page, 0)).toHaveValue('111111111')
  await expect(missed(page)).toHaveCount(0)
})

test('keys typed by hand and heard all at once, after the page was busy, are the person\'s', async ({ page }) => {
  const { barcodes } = await articles()
  await open(page, form('bill'))
  await page.evaluate(() => { setTimeout(() => { const from = performance.now(); while (performance.now() - from < 1500); }, 0) })
  await keys(page, barcodes[0].slice(0, -1), 110, false, { queued: true })
  await page.waitForTimeout(2500)
  expect(await lines(page)).toEqual([])
  await expect(search(page)).toHaveValue(barcodes[0].slice(0, -1))
  await expect(missed(page)).toHaveCount(0)
})

test('a code the server does not answer for is said', async ({ page }) => {
  const { names, barcodes } = await articles()
  await scannedOnce(page, 'bill')
  await page.route('**/warehouse/product/lookup**', (route) => route.fulfill({ status: 500, body: '{}' }))
  await keys(page, barcodes[1])
  await expect(missed(page)).toContainText(barcodes[1])
  await expect(missed(page)).toContainText(/did not answer/i)
  expect(await lines(page)).toEqual([`${names[0]} × 1`])
})

test('a code that waits for its answer is seen, and a quantity typed meanwhile is on no other line', async ({ page }) => {
  const { names, barcodes } = await articles()
  for (const name of ['invoice', 'customer order', 'stock movement']) {
    await page.unroute('**/warehouse/product/lookup**')
    await scannedOnce(page, name)
    const first = form(name).quantity
    await slowLookup(page, 1500)
    await keys(page, barcodes[1])
    await expect(page.getByTestId('scan-waiting')).toContainText(barcodes[1], { timeout: 1000 })
    await keys(page, '57', 60)
    await expect.soft(quantity(page, 0), name).toHaveValue(String(first))
    await expect.soft(missed(page), name).toContainText('57')
    await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × ${first}`, `${names[1]} × ${first}`])
    await expect(page.getByTestId('scan-waiting')).toHaveCount(0)
    // Typed again, now that its line is there: the cursor is in it.
    await expect(quantity(page, 1)).toBeFocused()
    await keys(page, '57', 60, false)
    await expect.poll(() => lines(page)).toEqual([`${names[0]} × ${first}`, `${names[1]} × 57`])
    await expect(missed(page)).toHaveCount(0)
  }
})

const today = () => new Date().toISOString().slice(0, 10)
/** A stored draft with the first article on it: where it is edited, and what it holds now. */
const DRAFTS = {
  'stock movement': async (of: Awaited<ReturnType<typeof articles>>) => {
    const session = await apiLogin()
    const { ids } = of
    const { warehouses } = await apiGet(session, '/warehouse/warehouse?size=5')
    const res = await apiPost(session, '/warehouse/movement', {
      type: 'receipt', date: today(), toWarehouseId: warehouses[0]._id, contactId: (await activeContact(session, 'supplier'))._id,
      lines: [{ productId: ids[0], quantity: 2, unitCost: 1, totalCost: 2 }], totalAmount: 2,
    })
    const { stockMovement } = await res.json()
    return { path: `/inventory/movements/${stockMovement._id}`, stored: async () => (await apiGet(session, `/warehouse/movement/${stockMovement._id}`)).stockMovement }
  },
  invoice: async (of: Awaited<ReturnType<typeof articles>>) => {
    const session = await apiLogin()
    const { ids, names } = of
    const res = await apiPost(session, '/invoices', {
      type: 'invoice', direction: 'outgoing', contactId: (await activeContact(session, 'customer'))._id, issueDate: today(), dueDate: today(), currency: 'EUR',
      lines: [{ productId: ids[0], description: names[0], quantity: 2, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 24 }],
      subtotal: 20, taxTotal: 4, total: 24, status: 'draft',
    })
    const { invoice } = await res.json()
    return { path: `/invoicing/invoices/${invoice._id}/edit`, stored: async () => (await apiGet(session, `/invoices/${invoice._id}`)).invoice }
  },
}
const articlesOf = (doc: any) => doc.lines.filter((l: any) => l.productId).map((l: any) => String(l.productId?._id ?? l.productId))

for (const [name, draft] of Object.entries(DRAFTS)) {
  test(`${name}: Save waits for a scanned code, and does not run when the code gave no line`, async ({ page }) => {
    const of = await articles()
    const { ids, barcodes } = of
    const { path, stored } = await draft(of)
    await loginForApp(page)
    await page.goto(path)
    await quantity(page, 0).click()
    const save = page.getByRole('button', { name: /^save$/i }).first()

    // No answer: nothing is saved, and it is said.
    await page.route('**/warehouse/product/lookup**', async (route) => {
      await new Promise((r) => setTimeout(r, 1200))
      await route.fulfill({ status: 500, body: '{}' }).catch(() => {})
    })
    await keys(page, barcodes[1])
    await page.waitForTimeout(400)
    await save.click()
    await expect(page.getByText(/scanned code gave no line/i)).toBeVisible()
    await expect(missed(page)).toContainText(barcodes[1])
    expect(articlesOf(await stored())).toEqual([ids[0]])

    // A late answer: saved with the article.
    await page.unroute('**/warehouse/product/lookup**')
    await slowLookup(page, 1500)
    const was = page.url()
    await quantity(page, 0).click()
    await keys(page, barcodes[1])
    await page.waitForTimeout(400)
    await save.click()
    await expect.poll(() => page.url(), { timeout: 15000 }).not.toBe(was)
    expect(articlesOf(await stored())).toEqual([ids[0], ids[1]])
  })
}

test('stock movement: Save and confirm waits for a scanned code', async ({ page }) => {
  // Its own articles: they are booked.
  const of = await makeArticles()
  const { ids, barcodes } = of
  const { path, stored } = await DRAFTS['stock movement'](of)
  await loginForApp(page)
  await page.goto(path)
  await quantity(page, 0).click()
  await slowLookup(page, 1500)
  await keys(page, barcodes[1])
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: /confirm/i }).first().click()
  await expect.poll(async () => (await stored()).status, { timeout: 15000 }).not.toBe('draft')
  expect(articlesOf(await stored())).toEqual([ids[0], ids[1]])
})

test('a scanner that pauses inside a code: the whole code is taken, and its first figures are no quantity', async ({ page }) => {
  test.setTimeout(120000)
  const { names, barcodes } = await articles()
  const pause = (before: number, ms: number) => barcodes[1].split('').map((_, i) => (i === before ? ms : 8))
  for (const enter of [true, false]) {
    for (const before of [1, 3, 7, 9]) {
      await scannedOnce(page, 'bill')
      const asked: string[] = []
      page.on('request', (r) => { if (r.url().includes('/product/lookup')) asked.push(new URL(r.url()).searchParams.get('code')!) })
      await keys(page, barcodes[1], pause(before, 100), enter)
      const where = `a pause before key ${before + 1}, ${enter ? 'Enter' : 'no Enter'}`
      await expect.poll(() => lines(page), { timeout: 5000, message: where }).toEqual([`${names[0]} × 1`, `${names[1]} × 1`])
      await page.waitForTimeout(400)
      expect(await lines(page), where).toEqual([`${names[0]} × 1`, `${names[1]} × 1`])
      expect(asked.at(-1), where).toBe(barcodes[1])
      await expect(missed(page), where).toHaveCount(0)
      page.removeAllListeners('request')
    }
  }
})

test('a code cut in two by a pause while the cursor goes to the line before leaves nothing on that line', async ({ page }) => {
  const { names, skus } = await articles()
  await scannedOnce(page, 'stock count')
  await search(page).click()
  // The first letter in the search, the next in the quantity the cursor was just sent to, a pause, and the rest there.
  const first = quantity(page, 0)
  await keys(page, skus[1], [0, 8, 100], true, { between: [1, () => first.evaluate((el: HTMLInputElement) => { el.focus(); el.select() })] })
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual([`${names[0]} × 0`, `${names[1]} × 0`])
})

test('a scanner that pauses inside a code read into the search loses none of the codes behind it', async ({ page }) => {
  const { names, barcodes } = await articles()
  await open(page, form('bill'))
  // Four codes with no pause between them; the second stops for 60 ms after its fifth figure.
  const gaps = Array.from({ length: 4 * 14 }, (_, i) => (i === 14 + 5 ? 60 : 8))
  await keys(page, barcodes.join('\r'), gaps)
  await expect.poll(() => lines(page), { timeout: 10000 }).toEqual(names.map((n) => `${n} × 1`))
  await expect(missed(page)).toHaveCount(0)
})
