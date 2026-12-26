import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import ExcelJS from 'exceljs'
import { loginForApp } from './helpers/login'
import { headerTitles } from './helpers/table'
import { figureValue, profitabilityUrl, runProfitability, seedProfitability } from './helpers/profitability'

/**
 * FR-34 §2 and §8 (#1324): the profitability page against the real handler. The fixture is the spec's own
 * (`helpers/profitability.ts`: two tagged articles and twelve untagged, a tagged customer's invoice, a cash sale with
 * no customer, a supplier's delivery), found by its articles' ids in the page's product filter.
 *
 * Grouped by article tag, then client: the totals row is the run's (the distinct lines', FR-34.5), less than the
 * top level's sum because article B is under two tags; a node opens to its clients; a heading sorts the siblings and
 * the open node stays open (FR-34.12, .14); the search keeps the matches and their ancestors (FR-34.13); Export
 * downloads the tree as xlsx (FR-34.8). Grouped by article: the top level is paged, 10 then 4 (FR-34.11).
 */

const ROW = 'tr[data-testid="profit-row"]'
const TOP = `${ROW}[data-depth="0"]`
const CHILD = `${ROW}[data-depth="1"]`

/** A column of rows as numbers, by the header's title. */
async function figures(page: any, rows: string, title: string): Promise<number[]> {
  const table = page.locator('.v-data-table').first()
  const index = (await headerTitles(table)).indexOf(title)
  expect(index, `a column „${title}"`).toBeGreaterThanOrEqual(0)
  return (await page.locator(`${rows} > td:nth-child(${index + 1})`).allTextContents()).map(figureValue)
}

/** The label of each row, in order. */
async function labels(page: any, rows: string): Promise<string[]> {
  return (await page.locator(`${rows} [data-testid="profit-label"]`).allTextContents()).map((s: string) => s.trim())
}

/** The totals row's figure under `title`. */
async function total(page: any, title: string): Promise<number> {
  const table = page.locator('.v-data-table').first()
  const index = (await headerTitles(table)).indexOf(title)
  return figureValue(await page.getByTestId('profit-totals').locator(`td:nth-child(${index + 1})`).textContent() ?? '')
}

/** A cell as the text it shows: ExcelJS gives rich text and formulas as objects. */
function cellText(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'object') {
    const o = v as { richText?: { text: string }[]; text?: unknown; result?: unknown }
    if (Array.isArray(o.richText)) return o.richText.map((r) => r.text).join('')
    if ('text' in o) return String(o.text)
    if ('result' in o) return String(o.result)
  }
  return String(v)
}

test.describe('Profitability (FR-34)', () => {
  test('grouped by article tag then client: totals, a node opened, sorted, searched, exported', async ({ page }) => {
    test.setTimeout(90000)
    const f = await seedProfitability()
    const groupBy = ['productTag', 'client']
    const api = await runProfitability(f, groupBy)

    // The run counts the fixture's lines once each: 158 of revenue, and its totals are its base rows' sum.
    const sum = (k: string) => api.rows.reduce((s: number, r: any) => s + Number(r[k] || 0), 0)
    expect(api.totals.revenue).toBeCloseTo(158, 2)
    expect(api.totals.revenue).toBeCloseTo(sum('revenue'), 2)
    expect(api.totals.cost).toBeCloseTo(sum('cost'), 2)
    expect(api.totals.quantity).toBeCloseTo(sum('quantity'), 3)

    await loginForApp(page)
    await page.goto(profitabilityUrl(f, groupBy))
    await expect(page.locator(TOP)).toHaveCount(3, { timeout: 20000 })
    // FR-34.10: the heading is the chosen dimensions in order.
    await expect(page.locator('.v-data-table thead th').first()).toContainText('Product tag / Client')
    expect((await labels(page, TOP)).sort()).toEqual([f.tagA, f.tagB, '(no tag)'].sort())

    // FR-34.16: the totals row is the run's, figure for figure.
    for (const [title, key] of [['Quantity', 'quantity'], ['Revenue', 'revenue'], ['Cost', 'cost'], ['Profit', 'profit']]) {
      expect(await total(page, title), title).toBeCloseTo(Number(api.totals[key]), 2)
    }
    // FR-34.5: article B counts under both its tags, so the top level adds up to more than the total.
    const topRevenue = await figures(page, TOP, 'Revenue')
    expect(topRevenue.reduce((s, v) => s + v, 0)).toBeCloseTo(158 + 40, 2)

    // FR-34.12: profit descending by default.
    const profits = await figures(page, TOP, 'Profit')
    expect(profits).toEqual([...profits].sort((x, y) => y - x))

    // Open tag A: its clients, the customer and the cash register, whose figures add up to it.
    const rowA = page.locator(TOP).filter({ hasText: f.tagA })
    await rowA.getByTestId('profit-toggle').click()
    await expect(rowA.getByTestId('profit-toggle')).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator(CHILD)).toHaveCount(2)
    expect((await labels(page, CHILD)).sort()).toEqual([f.customerName, 'No client (cash register)'].sort())
    const childRevenue = await figures(page, CHILD, 'Revenue')
    expect(childRevenue.reduce((s, v) => s + v, 0)).toBeCloseTo(80, 2)

    // FR-34.12, .14: a heading sorts every level; the open node stays open.
    await page.locator('.v-data-table thead th').filter({ hasText: /^Revenue/ }).click()
    await expect(async () => {
      const revenue = await figures(page, TOP, 'Revenue')
      expect(revenue).toEqual([...revenue].sort((x, y) => x - y))
    }).toPass({ timeout: 10000 })
    await expect(page.locator(CHILD)).toHaveCount(2)
    const sortedChildren = await figures(page, CHILD, 'Revenue')
    expect(sortedChildren).toEqual([...sortedChildren].sort((x, y) => x - y))
    await page.locator('.v-data-table thead th').filter({ hasText: /^Revenue/ }).click()
    await expect(async () => {
      const revenue = await figures(page, TOP, 'Revenue')
      expect(revenue).toEqual([...revenue].sort((x, y) => y - x))
    }).toPass({ timeout: 10000 })
    await expect(page).toHaveURL(/groupBy=productTag%2Cclient|groupBy=productTag,client/)

    // FR-34.13: the search keeps the customer under each of its tags, and the way to it; the figures do not change.
    await page.getByTestId('profit-search').locator('input').fill(f.customerName)
    await expect(page.locator(TOP)).toHaveCount(2)
    expect((await labels(page, TOP)).sort()).toEqual([f.tagA, f.tagB].sort())
    await expect(page.locator(CHILD)).toHaveCount(2)
    expect(await labels(page, CHILD)).toEqual([f.customerName, f.customerName])
    expect(await figures(page, `${TOP}:has-text("${f.tagA}")`, 'Revenue')).toEqual([80])
    await page.getByTestId('profit-search').locator('input').fill('')
    await expect(page.locator(TOP)).toHaveCount(3)

    // FR-34.14: expand all opens every parent; collapse all closes them.
    await page.getByTestId('profit-expand-all').click()
    await expect(page.locator(CHILD)).toHaveCount(4)
    await page.getByTestId('profit-collapse-all').click()
    await expect(page.locator(CHILD)).toHaveCount(0)

    // FR-34.8: Export downloads the tree, every node open, the grand total last.
    await page.getByTestId('profit-export').click()
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      page.getByTestId('profit-export-go').click(),
    ])
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/i)
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(readFileSync(await download.path()) as unknown as ArrayBuffer)
    const rows: string[][] = []
    workbook.worksheets[0].eachRow({ includeEmpty: true }, (row) => {
      rows.push(((row.values as unknown[]) ?? []).slice(1).map(cellText))
    })
    const heading = rows.findIndex((r) => r.includes('Level') && r.includes('Revenue'))
    expect(heading, JSON.stringify(rows.slice(0, 12))).toBeGreaterThanOrEqual(0)
    const revenueAt = rows[heading].indexOf('Revenue')
    const body = rows.slice(heading + 1).filter((r) => r.some(Boolean))
    const text = body.map((r) => r.join(' | ')).join('\n')
    for (const word of [f.tagA, f.tagB, '(no tag)', f.customerName, 'No client (cash register)']) expect(text).toContain(word)
    const last = body[body.length - 1]
    expect(last.join(' ')).toMatch(/Total/)
    expect(figureValue(last[revenueAt])).toBeCloseTo(158, 2)

    // #1341: the article tags' dialog: tag A ticked, the run keeps A and B (B is under tag B too).
    await page.getByTestId('profit-filter-product-tags-dialog').click()
    const dialog = page.getByTestId('profit-filter-product-tags-dialog-card')
    await dialog.getByTestId('profit-filter-product-tags-dialog-search').locator('input').fill(f.tagA)
    await expect(dialog.getByTestId('profit-filter-product-tags-dialog-tag')).toHaveCount(1)
    await dialog.getByTestId('profit-filter-product-tags-dialog-tag').click()
    await dialog.getByTestId('profit-filter-product-tags-dialog-apply').click()
    await expect(page).toHaveURL(new RegExp(`productFilter\\.tags=${f.tagA}`))
    await page.getByTestId('profit-run').click()
    await expect(page.locator(TOP)).toHaveCount(2)
    expect((await labels(page, TOP)).sort()).toEqual([f.tagA, f.tagB].sort())
  })

  // #1341: in the pull request smoke (owner, 2026-12-17): a report's page, its run, its grid and its filter by article.
  test('grouped by article: the top level is paged, ten and then four', { tag: '@smoke' }, async ({ page }) => {
    const f = await seedProfitability()
    await loginForApp(page)
    await page.goto(profitabilityUrl(f, ['product']))
    await expect(page.locator(TOP)).toHaveCount(14, { timeout: 20000 })
    await expect(page.locator('.v-data-table thead th').first()).toContainText('Product')

    await page.locator('.v-data-table-footer__items-per-page .v-field').click()
    await page.getByRole('option', { name: '10', exact: true }).click()
    await expect(page.locator(TOP)).toHaveCount(10)
    await expect(page.locator('.v-data-table-footer__info')).toContainText('14')
    await page.locator('.v-data-table-footer .v-btn').filter({ has: page.locator('.mdi-chevron-right') }).click()
    await expect(page.locator(TOP)).toHaveCount(4)
    // The totals row is the whole run's, on every page.
    const table = page.locator('.v-data-table').first()
    const index = (await headerTitles(table)).indexOf('Revenue')
    expect(figureValue(await page.getByTestId('profit-totals').locator(`td:nth-child(${index + 1})`).textContent() ?? '')).toBeCloseTo(158, 2)

    // #1341: the purchase price as the cost. The P articles have none (their lines cost 0), and the page says so; the
    // totals are the run's.
    const bought = await runProfitability(f, ['product'], { costBasis: 'purchase' })
    expect(bought.meta.noPurchasePriceLines).toBeGreaterThanOrEqual(12)
    await page.getByTestId('profit-filters').getByRole('combobox').filter({ hasText: 'Stock cost' }).click()
    await page.getByRole('option', { name: 'Purchase price' }).click()
    await page.getByTestId('profit-run').click()
    await expect(page.getByTestId('profit-no-purchase-price')).toBeVisible()
    const costAt = (await headerTitles(table)).indexOf('Cost')
    expect(figureValue(await page.getByTestId('profit-totals').locator(`td:nth-child(${costAt + 1})`).textContent() ?? '')).toBeCloseTo(Number(bought.totals.cost), 2)
    await expect(page).toHaveURL(/costBasis=purchase/)
  })

  test('an old link\'s ?productId= is applied and the address is rewritten in the new form at once (#1341)', async ({ page }) => {
    const f = await seedProfitability()
    const article = f.productIds[0]
    await loginForApp(page)
    await page.goto(`/reports/profitability?groupBy=product&productId=${article}`)
    await expect(page).toHaveURL(new RegExp(`productFilter\\.ids=${article}`), { timeout: 10000 })
    expect(new URL(page.url()).searchParams.has('productId')).toBe(false)
    await expect(page.locator(TOP)).toHaveCount(1, { timeout: 20000 })
    await expect(page.getByTestId(`multi-product-chip-${article}`)).toContainText(`E2E Profit ${f.prefix}-A`)
  })
})
