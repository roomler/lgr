import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'

/**
 * Where the fields of one table row are underlined.
 *
 * A row of line items is a line of controls, and the owner reads their underlines as ONE line
 * (2026-11-15). That is a fact about rendered boxes, so it is read from them: a class name says
 * what a cell is meant to do, not where its field ended up.
 *
 * Positions are measured from the top of the row's TABLE, not of the row and not of the page: a
 * row that grows or re-centres its cells moves its fields against the table, and a page that
 * scrolls a focused field into view moves nothing against it.
 */
export interface RowLines {
  /** The row's own height. */
  height: number
  fields: { name: string; underline: number; focused: boolean }[]
}

export async function rowLines(row: Locator): Promise<RowLines> {
  await expect(row).toBeVisible()
  return row.evaluate((tr) => {
    const origin = tr.closest('table')!.getBoundingClientRect().top
    const fields: { name: string; underline: number; focused: boolean }[] = []
    for (const field of Array.from(tr.querySelectorAll('.v-field'))) {
      const box = field.getBoundingClientRect()
      if (!box.width || !box.height) continue
      // The underlined variant draws its line along the bottom of the outline box.
      const outline = field.querySelector('.v-field__outline')?.getBoundingClientRect()
      const cell = field.closest('td') as HTMLTableCellElement | null
      const named = field.closest('[data-testid]')
      const name = (named && named !== tr && tr.contains(named) ? named.getAttribute('data-testid') : null)
        || cell?.getAttribute('data-col')
        || `cell ${cell?.cellIndex}`
      fields.push({
        name: name as string,
        underline: Math.round(((outline ? outline.bottom : box.bottom) - origin) * 100) / 100,
        focused: field.classList.contains('v-field--focused'),
      })
    }
    return { height: tr.getBoundingClientRect().height, fields }
  })
}

const say = (lines: RowLines) => lines.fields.map((f) => `${f.name}${f.focused ? '*' : ''}=${f.underline}`).join(' ')

/**
 * Every underline of the row within 1 px of the others.
 *
 * Soft, like every position check here: each state of a row is a look of its own, and a row that is
 * crooked in one of them should go on to say in which of the others it is too.
 */
export function expectOneLine(lines: RowLines, what: string): void {
  expect(lines.fields.length, `${what}: the row has fields to line up`).toBeGreaterThan(1)
  const ys = lines.fields.map((f) => f.underline)
  expect.soft(Math.max(...ys) - Math.min(...ys), `${what}: every underline on one line (${say(lines)})`).toBeLessThanOrEqual(1)
}

/** Nothing moved between two looks at the same row: no underline, and not the row's height. */
export function expectUnmoved(before: RowLines, after: RowLines, what: string): void {
  expect(after.fields.map((f) => f.name), `${what}: the row keeps its fields`).toEqual(before.fields.map((f) => f.name))
  const moved = after.fields
    .map((f, i) => ({ name: f.name, by: Math.round((f.underline - before.fields[i].underline) * 100) / 100 }))
    .filter((m) => Math.abs(m.by) > 1)
  expect.soft(moved, `${what}: no underline moves (${say(before)} → ${say(after)})`).toEqual([])
  expect.soft(Math.abs(after.height - before.height), `${what}: the row keeps its height (${before.height} → ${after.height})`).toBeLessThanOrEqual(1)
}

/**
 * Give `control` the focus the way a person does (`act`: a click, a Tab, a key), then look at the
 * row again: the focused control must be the one meant, every underline still on one line, and
 * none of them moved from where `before` saw it.
 */
export async function expectSteadyUnder(
  row: Locator,
  before: RowLines,
  what: string,
  act: () => Promise<unknown>,
  focusedName?: string,
): Promise<RowLines> {
  await act()
  // The field redraws its line on focus (a 150 ms transition); what is measured is where it settles.
  await row.page().waitForTimeout(300)
  const after = await rowLines(row)
  // A step that left the focus elsewhere would pass by looking at a row nobody touched.
  const focused = after.fields.filter((f) => f.focused).map((f) => f.name)
  expect(focused, `${what}: one field of the row has the focus`).toHaveLength(1)
  if (focusedName) expect(focused, `${what}: the focus is where the step put it`).toEqual([focusedName])
  expectOneLine(after, what)
  expectUnmoved(before, after, what)
  return after
}

/**
 * Where each value of a row is drawn, against the heading of its column (owner, 2026-12-10: a figure is read from
 * the right, under its heading at the end of the column; a text from the left).
 *
 * Read from the rendered boxes, as the underlines are. A select draws its value as an element, whose text is
 * measured. An <input> draws its text inside its content box by its `text-align`, so the text is placed by that and
 * measured in the input's own font: what this checks for an input is that the alignment and the box are right, which
 * is what decides where the browser draws the digits.
 */
export interface ValuePlace {
  heading: string
  /** The heading stands at the end of its column: the column holds a figure. */
  figure: boolean
  value: string
  /** From the start of the room the value is drawn in to its first letter, and from its last letter to the room's end (px). */
  startGap: number
  endGap: number
  /**
   * From the value's last letter to the heading's (px; > 0: the value ends before the heading does). Undefined when
   * something stands at the end of the field, after the value: a suffix (%) or an icon (▾).
   */
  headGap?: number
}

export async function valuePlaces(row: Locator): Promise<ValuePlace[]> {
  await expect(row).toBeVisible()
  return row.evaluate((tr) => {
    const round = (n: number) => Math.round(n * 10) / 10
    const heads = Array.from(tr.closest('table')!.querySelectorAll('thead tr:first-child th'))
    const pen = document.createElement('canvas').getContext('2d')!
    const places: { heading: string; figure: boolean; value: string; startGap: number; endGap: number; headGap?: number }[] = []
    let col = 0
    for (const td of Array.from((tr as HTMLTableRowElement).cells)) {
      const span = td.colSpan || 1
      const th = heads[col]
      col += span
      if (!th || span > 1) continue
      const headText = document.createRange()
      headText.selectNodeContents(th)
      const headRight = headText.getBoundingClientRect().right
      const figure = ['end', 'right'].includes(getComputedStyle(th).textAlign)
      for (const field of Array.from(td.querySelectorAll('.v-field'))) {
        const room = field.querySelector('.v-field__input') as HTMLElement | null
        const input = field.querySelector('input') as HTMLInputElement | null
        if (!room || !input) continue
        const selection = field.querySelector('.v-combobox__selection, .v-select__selection, .v-autocomplete__selection') as HTMLElement | null
        let value = ''
        let left = 0
        let roomLeft = 0
        let roomRight = 0
        let width = 0
        if (selection && selection.textContent!.trim() && getComputedStyle(selection).visibility !== 'hidden') {
          // A select's value: its text as drawn, in the room of the field's input row.
          const text = document.createRange()
          text.selectNodeContents(selection)
          const box = text.getBoundingClientRect()
          const cs = getComputedStyle(room)
          const rb = room.getBoundingClientRect()
          value = selection.textContent!.trim()
          left = box.left
          width = box.width
          roomLeft = rb.left + parseFloat(cs.paddingLeft)
          roomRight = rb.right - parseFloat(cs.paddingRight)
        } else if (input.value) {
          // An input's text (a number field, or what is typed over a select's value).
          const cs = getComputedStyle(input)
          const ib = input.getBoundingClientRect()
          pen.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
          value = input.value
          width = pen.measureText(value).width
          roomLeft = ib.left + parseFloat(cs.paddingLeft)
          roomRight = ib.right - parseFloat(cs.paddingRight)
          left = ['end', 'right'].includes(cs.textAlign) ? roomRight - width : roomLeft
        } else {
          continue
        }
        const right = left + width
        const atItsEnd = field.querySelector('.v-text-field__suffix') || field.querySelector(':scope > .v-field__append-inner > *')
        places.push({
          heading: (th.textContent || '').trim(),
          figure,
          value,
          startGap: round(left - roomLeft),
          endGap: round(roomRight - right),
          headGap: atItsEnd ? undefined : round(headRight - right),
        })
      }
    }
    return places
  })
}

/**
 * A figure stands at the end of its field (and, with nothing after it in the field, under its heading's last letter);
 * a text at its start. `figures` and `texts` name the headings the row must have a value under, so a page that lost a
 * column, or drew no value, fails instead of passing on what is left.
 */
export function expectValuesPlaced(places: ValuePlace[], what: string, figures: string[], texts: string[]): void {
  const say = (p: ValuePlace) => `${what}, "${p.heading}" (${p.value}: start ${p.startGap}, end ${p.endGap}, under the heading ${p.headGap ?? 'n/a'})`
  for (const heading of [...figures, ...texts]) {
    const place = places.find((p) => p.heading === heading)
    expect(place, `${what}: a value under "${heading}" (${places.map((p) => p.heading).join(', ')})`).toBeTruthy()
    expect(place!.figure, `${what}: "${heading}" is headed at the ${figures.includes(heading) ? 'end' : 'start'} of its column`).toBe(figures.includes(heading))
  }
  for (const p of places) {
    if (p.figure) {
      expect.soft(p.endGap, `${say(p)}: a figure ends at the end of its field`).toBeLessThanOrEqual(1)
      expect.soft(p.startGap, `${say(p)}: …with room before it`).toBeGreaterThan(1)
      if (p.headGap !== undefined) expect.soft(Math.abs(p.headGap), `${say(p)}: …under the heading's last letter`).toBeLessThanOrEqual(1.5)
    } else {
      expect.soft(p.startGap, `${say(p)}: a text starts at the start of its field`).toBeLessThanOrEqual(1)
    }
  }
}

/**
 * The weight each heading of a line table is drawn in (owner, 2026-12-10, later: "make the Line Items header more
 * distinguishable, e.g. bold"). Read from the elements that hold the heading's letters, so a heading wrapped in an
 * element of its own weight is read as drawn. A heading with no text (the row menu's) is left out.
 */
export async function headingWeights(table: Locator): Promise<{ heading: string; weight: number }[]> {
  await expect(table).toBeVisible()
  return table.evaluate((t) => {
    const drawn = (th: Element) => {
      const weights: number[] = []
      const walk = (el: Element) => {
        if (Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) {
          weights.push(Number(getComputedStyle(el).fontWeight))
        }
        for (const child of Array.from(el.children)) walk(child)
      }
      walk(th)
      return Math.min(...weights)
    }
    return Array.from(t.querySelectorAll('thead tr:first-child th'))
      .filter((th) => (th.textContent || '').trim())
      .map((th) => ({ heading: (th.textContent || '').trim(), weight: drawn(th) }))
  })
}

/** Take the focus out of the row and close whatever it opened. */
export async function leaveField(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await expect(page.locator('.v-field--focused')).toHaveCount(0)
}

/**
 * Link an article to the row through its search (`ProductLineDescription`): from then on the
 * article's chip hangs under the field, which is the state that used to lift that field off the line.
 */
export async function linkArticle(page: Page, row: Locator, sku: string): Promise<void> {
  await row.getByTestId('product-field').locator('input').first().fill(sku)
  const found = page.locator('.pld-overlay .pld-item').first()
  await expect(found).toBeVisible({ timeout: 10000 })
  await found.scrollIntoViewIfNeeded()
  await found.click({ force: true })
  await expect(row.getByTestId('product-field').locator('.v-chip')).toBeVisible()
  await page.waitForLoadState('networkidle')
  await leaveField(page)
}

const API = process.env.BASE_URL || 'http://localhost:4001'

/**
 * Switch every optional line column on (discount, tax rate, warehouse, total) for the document
 * types named, before the app loads. The preference is per user and org
 * (`ui-shared/composables/useInvoiceLineColumns`): nothing hidden, the catalog's own order.
 * It is written as the old "Columns" dialog saved it (`lgr:invoice-line-cols:…`, `{order, hidden}`):
 * the grid's one column choice starts from that on its first load and keeps it under its own key
 * (`lgr:line-grid-cols:…`), so every spec that calls this also proves that first read in a browser.
 *
 * The tax rate is a line column only when switched on, and it is one of the three controls the
 * owner named. Call it BEFORE the first navigation.
 *
 * `order` is the order a person dragged the columns into in the picker (column keys, the
 * description first); empty leaves the catalog's.
 */
export async function showEveryLineColumn(page: Page, docTypes: string[], order: string[] = []): Promise<void> {
  const res = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgSlug: 'acme-corp', username: 'admin', password: 'test123' }),
  })
  const { user, org } = await res.json()
  await page.addInitScript(({ userId, orgId, types, order }) => {
    for (const type of types) {
      localStorage.setItem(`lgr:invoice-line-cols:${userId}:${orgId}:${type}`, JSON.stringify({ order, hidden: [] }))
    }
  }, { userId: user.id, orgId: org.id || org._id, types: docTypes, order })
}
