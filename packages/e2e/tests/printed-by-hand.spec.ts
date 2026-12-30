import { test, expect } from '@playwright/test'
import { loginForApp } from './helpers/login'
import { closeColumnPicker } from './helpers/table'

/**
 * #1583: on a till sale's page, a person says that its receipt was printed on the device by hand. The sale is answered here
 * (a printer has to fail to make one); what the server does with it is `integration/printed-by-hand.flow.test.ts`.
 */
const SALE = { id: '6b2b524f49636b64939887ab', at: '2026-12-23T08:05:00.000Z' }
const DEVICE = { deviceNumber: 'ED123456', deviceName: 'Eltrade A3 каса 1' }
const wide = async (page: any) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true)
const shot = async (page: any, name: string) => {
  if (!process.env.E2E_SHOTS) return
  await page.waitForTimeout(350)
  await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` })
}

/** The sale's page and list as the server answers them; `answer` is what the settle door says to each press. */
async function salePage(page: any, first: Record<string, unknown>, answer: (body: any) => { status?: number; json: any; fiscal?: Record<string, unknown> }, kind = 'sale', extra: Record<string, unknown> = {}, session?: Record<string, unknown>) {
  const state = { fiscal: { isFiscal: true, unp: 'ED123456-0001-0000001', ...DEVICE, ...first } as Record<string, unknown>, sent: [] as any[] }
  const row = () => ({
    id: SALE.id, store: 'invoice', number: 'CS-2026-00017', kind, origin: 'pos', status: 'completed', date: SALE.at, hasTime: true, currency: 'EUR',
    subtotal: 31, discountTotal: 0, taxTotal: 6.2, total: 37.2, payments: [{ method: 'cash', amount: 37.2 }], paymentLabel: 'cash', cashierId: 'x', cashierName: 'Мария',
    fiscal: state.fiscal, stock: 'moved', invoices: [], invoicingState: 'none', ...extra,
  })
  await page.route(/\/cash-register\/documents(\?.*)?$/, (route: any) => route.fulfill({ json: { rows: [row()], total: 1, page: 0, size: 25, totalPages: 1 } }))
  await page.route(`**/cash-register/documents/${SALE.id}`, (route: any) => route.fulfill({ json: { row: row(), lines: [], related: [], movements: [], ...(session ? { session } : {}) } }))
  await page.route(`**/cash-register/documents/${SALE.id}/settle`, (route: any) => {
    const body = route.request().postDataJSON()
    state.sent.push(body)
    const a = answer(body)
    if (a.fiscal) state.fiscal = { isFiscal: true, unp: 'ED123456-0001-0000001', ...DEVICE, ...a.fiscal }
    return route.fulfill({ status: a.status ?? 200, json: a.json })
  })
  return state
}
const input = (page: any, id: string) => page.getByTestId(id).locator('input').first()

for (const [size, viewport] of [['desktop', { width: 1366, height: 850 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`beside "print it": without a number, asked once more, then never offered again (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'failed', notSent: true, failedReceipt: true, printableBy: 'somebody-else' },
      () => ({ json: { document: {} }, fiscal: { state: 'printed', byHand: true, numberMissing: true } }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('receipt-print-later')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('receipt-by-hand')).toHaveText('Отпечатан е ръчно на устройството')
    // The whole sentence is inside the button, on a phone too.
    const inside = await page.getByTestId('receipt-by-hand').evaluate((b: HTMLElement) => {
      const [box, text] = [b.getBoundingClientRect(), b.querySelector('.v-btn__content')!.getBoundingClientRect()]
      return text.left >= box.left && text.right <= box.right && text.top >= box.top && text.bottom <= box.bottom && b.scrollWidth <= b.clientWidth + 1
    })
    expect(inside).toBe(true)
    await wide(page)
    await shot(page, `by-hand-1-page-${size}`)

    await page.getByTestId('receipt-by-hand').click()
    await expect(page.getByTestId('by-hand-no-number')).toContainText('не може да се сторнира')
    await expect(page.getByTestId('by-hand-device')).toHaveText('Трябва да е бон от това устройство: Eltrade A3 каса 1 (ED123456).')
    await shot(page, `by-hand-2-no-number-${size}`)
    await page.getByTestId('by-hand-next').click()
    // One press more, and none was sent for the first.
    await expect(page.getByTestId('by-hand-sure')).toContainText('CS-2026-00017')
    await expect(page.getByTestId('by-hand-sure')).toContainText('Това не може да се отмени')
    await expect(page.getByTestId('by-hand-device')).toContainText('ED123456')
    expect(s.sent).toEqual([])
    await shot(page, `by-hand-3-sure-${size}`)
    await page.getByTestId('by-hand-back').click()
    await page.getByTestId('by-hand-next').click()
    await page.getByTestId('by-hand-confirm').click()

    await expect(page.getByTestId('journal-document-fiscal-state')).toHaveText('Отпечатан ръчно на устройството, не от LGR')
    expect(s.sent).toEqual([{ printed: true, byHand: true }])
    await expect(page.getByTestId('receipt-by-hand')).toHaveCount(0)
    await expect(page.getByTestId('receipt-print-later')).toHaveCount(0)
    await shot(page, `by-hand-4-marked-${size}`)
  })

  test(`of a sale made while the printer was away, with two devices it can be of: the person says which (${size}, in Bulgarian, #1742)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const slipDevices = [{ number: 'ED123456', name: 'Eltrade A3 каса 1' }, { number: 'ED777777', name: 'Нов' }]
    const away = { state: 'failed', notSent: true, printerAway: true, failedReceipt: true, slipDevices, unp: undefined }
    let presses = 0
    const s = await salePage(page, away, () => (++presses === 1
      ? { status: 422, json: { code: 'by_hand_which_device', deviceNumbers: ['ED123456', 'ED777777'], message: 'x' } }
      : { json: { document: {} }, fiscal: { state: 'printed', byHand: true, byHandBack: true, numberMissing: true, deviceNumber: 'ED777777', deviceName: 'Нов' } }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const choose = async () => {
      await page.getByTestId('receipt-by-hand').click({ timeout: 15000 })
      // None is chosen for them, and none is named as if it were.
      await expect(page.getByTestId('by-hand-next')).toBeDisabled()
      await expect(page.getByTestId('by-hand-device')).toHaveCount(0)
      await page.getByTestId('by-hand-which-device').click()
      await page.locator('.v-overlay .v-list-item').filter({ hasText: 'ED777777' }).click()
      await shot(page, `by-hand-which-${size}`)
      await page.getByTestId('by-hand-next').click()
      await expect(page.getByTestId('by-hand-device')).toHaveText('Трябва да е бон от това устройство: Нов (ED777777).')
      await shot(page, `by-hand-which-sure-${size}`)
      await page.getByTestId('by-hand-confirm').click()
    }
    await choose()
    await expect(page.getByTestId('by-hand-refusal')).toContainText('Посочете кое фискално устройство')
    await page.getByTestId('by-hand-back').click()
    await page.getByTestId('by-hand-dialog').getByRole('button', { name: 'Отказ' }).click()
    await expect(page.getByTestId('by-hand-dialog')).toHaveCount(0)
    await choose()
    await expect(page.getByTestId('journal-document-fiscal-state')).toHaveText('Отпечатан ръчно на устройството, не от LGR')
    expect(s.sent).toEqual([1, 2].map(() => ({ printed: true, byHand: true, deviceNumber: 'ED777777' })))
    await wide(page)
  })

  // #1751: the words in both languages the shops read. `since` is 14:05 in the shop.
  const LEFT = {
    bg: { inactive: 'Това устройство не е активно в LGR от', moved: 'Това устройство вече е зададено към склад Централен.', chosen: 'Продължете само ако на бона е отпечатан номер ED123456.', hint: 'не избирайте нищо', its: 'Тази продажба вече има УНП от устройство Eltrade A3 каса 1 (ED123456)', still: 'администратор го връща тук', gone: 'сторнирайте тази продажба: нищо не се печата' },
    en: { inactive: 'This device has not been active in LGR since', moved: 'This device is set to warehouse Централен now.', chosen: 'Continue only if the slip shows the number ED123456.', hint: 'choose none', its: 'This sale already has its УНП from device Eltrade A3 каса 1 (ED123456)', still: 'an administrator puts it back in use here', gone: 'storno this sale: nothing prints' },
  }
  for (const lang of ['bg', 'en'] as const) {
    const words = LEFT[lang]
    test(`the device that printed it is out of use or moved: it is offered, and where it is now is said (${size}, ${lang}, #1751)`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript((l: string) => localStorage.setItem('lgr_locale', l), lang)
      const slipDevices = [
        { number: 'ED777777', name: 'Eltrade A3 каса 2' }, { number: 'ED123456', name: 'Eltrade A3 каса 1', inactive: true, since: '2026-12-23T12:05:00.000Z' },
        { number: 'ED888888', name: 'Eltrade A3 каса 3', nowIn: 'Централен' },
      ]
      const s = await salePage(page, { state: 'failed', notSent: true, printerAway: true, failedReceipt: true, slipDevices, unp: undefined, deviceNumber: undefined, deviceName: undefined },
        () => ({ json: { document: {} }, fiscal: { state: 'printed', byHand: true, numberMissing: true } }))
      await loginForApp(page)
      await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
      await page.getByTestId('receipt-by-hand').click({ timeout: 15000 })
      await expect(page.getByTestId('by-hand-which-hint')).toContainText(words.hint)
      await expect(page.getByTestId('by-hand-device-left')).toHaveCount(0)
      await page.getByTestId('by-hand-which-device').click()
      const items = page.locator('.v-overlay .v-list-item')
      await expect(items).toHaveCount(3)
      await expect(items.nth(0)).not.toContainText('LGR')
      await expect(items.nth(1)).toContainText(words.inactive)
      await expect(items.nth(1)).toContainText('14:05')
      await expect(items.nth(2)).toContainText(words.moved)
      // Each sentence is read whole, on a phone too.
      expect(await items.nth(1).locator('.v-list-item-subtitle').evaluate((e: HTMLElement) => e.scrollWidth <= e.clientWidth + 1 && getComputedStyle(e).whiteSpace === 'normal')).toBe(true)
      await shot(page, `by-hand-left-1-list-${size}-${lang}`)
      await items.nth(1).click()
      await expect(page.getByTestId('by-hand-device-left')).toContainText(words.inactive)
      await expect(page.getByTestId('by-hand-device-left')).toContainText(words.chosen)
      await shot(page, `by-hand-left-2-chosen-${size}-${lang}`)
      await page.getByTestId('by-hand-next').click()
      await expect(page.getByTestId('by-hand-device')).toContainText('Eltrade A3 каса 1 (ED123456)')
      await expect(page.getByTestId('by-hand-device')).toContainText(words.inactive)
      await wide(page)
      await shot(page, `by-hand-left-3-sure-${size}-${lang}`)
      await page.getByTestId('by-hand-confirm').click()
      await expect(page.getByTestId('by-hand-dialog')).toHaveCount(0)
      expect(s.sent).toEqual([{ printed: true, byHand: true, deviceNumber: 'ED123456' }])
    })

    test(`the sale's УНП is of a device that is out of use: its page says so, and what to do (${size}, ${lang}, #1751)`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript((l: string) => localStorage.setItem('lgr_locale', l), lang)
      const numberOf = { number: 'ED123456', name: 'Eltrade A3 каса 1', inactive: true, since: '2026-12-23T12:05:00.000Z' }
      const s = await salePage(page, { state: 'failed', notSent: true, printerAway: true, failedReceipt: true, numberOf, printableBy: 'somebody-else' }, () => ({ json: {} }))
      await loginForApp(page)
      await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
      const says = page.getByTestId('sale-number-device')
      await expect(says).toContainText(words.its, { timeout: 15000 })
      for (const text of [words.inactive, words.still, words.gone]) await expect(says).toContainText(text)
      await wide(page)
      await shot(page, `by-hand-left-4-page-${size}-${lang}`)
      await page.getByTestId('receipt-by-hand').click()
      await expect(page.getByTestId('by-hand-device')).toContainText(words.inactive)
      await page.keyboard.press('Escape')
      // Its session closed: nothing prints it later, so that is not said.
      s.fiscal = { ...s.fiscal, printableBy: undefined }
      await page.reload()
      await expect(says).toContainText(words.gone, { timeout: 15000 })
      await expect(says).not.toContainText(words.still)
    })
  }

  test(`one device alone, for a sale that names none: it is not chosen for the person (${size}, in Bulgarian, #1751)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'failed', notSent: true, printerAway: true, failedReceipt: true, slipDevices: [{ number: 'ED777777', name: 'Нов' }], unp: undefined, deviceNumber: undefined, deviceName: undefined }, () => ({ json: {} }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('receipt-by-hand').click({ timeout: 15000 })
    await expect(page.getByTestId('by-hand-which-device')).toBeVisible()
    await expect(page.getByTestId('by-hand-device')).toHaveCount(0)
    await expect(page.getByTestId('by-hand-next')).toBeDisabled()
  })

  test(`"printed by hand" said of the wrong sale is taken back, and the sale stands without a receipt again (${size}, in Bulgarian, #1742)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const marked = { state: 'printed', byHand: true, byHandBack: true, numberMissing: true }
    let presses = 0
    const s = await salePage(page, marked, () => (++presses === 1
      ? { status: 409, json: { code: 'by_hand_stands', message: 'x' } }
      : { json: { document: {} }, fiscal: { state: 'failed', notSent: true, printerAway: true, failedReceipt: true, printableBy: 'somebody-else' } }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const open = page.getByTestId('by-hand-back-open')
    const dialog = page.getByTestId('by-hand-back-dialog')
    await expect(open).toHaveText('Не е отпечатан ръчно', { timeout: 15000 })
    await expect(page.getByTestId('receipt-by-hand')).toHaveCount(0)
    // Asked first, and a "no" sends nothing.
    await open.click()
    await expect(dialog).toContainText('Само ако')
    await shot(page, `by-hand-back-${size}`)
    await dialog.getByRole('button', { name: 'Отказ' }).click()
    await expect(dialog).toHaveCount(0)
    expect(s.sent).toEqual([])
    // Refused: the server's words in the page's language, and the mark stays.
    await open.click()
    await page.getByTestId('by-hand-back-confirm').click()
    await expect(page.locator('.v-snackbar').filter({ hasText: 'Отбелязаното остава' })).toBeVisible()
    await expect(dialog).toHaveCount(0)
    await open.click()
    await page.getByTestId('by-hand-back-confirm').click()
    await expect(page.getByTestId('receipt-by-hand')).toBeVisible()
    await expect(page.getByTestId('receipt-print-later')).toBeVisible()
    await expect(open).toHaveCount(0)
    expect(s.sent).toEqual([1, 2].map(() => ({ printed: false, byHandBack: true })))
    await wide(page)
  })

  test(`with the slip: its number, date and time, and what the server refuses is read in the dialog (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'failed', failedReceipt: true }, body => (body.confirmNumber
      ? { json: { document: {} }, fiscal: { state: 'printed', byHand: true, receiptNumber: '1234', printedAt: '2026-12-23T09:40:00.000Z' } }
      : { status: 422, json: { code: 'receipt_number_taken', document: 'CS-2026-00011', message: 'x' } }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    // Sent, and it did not print: nothing to print later, and still a person may have.
    await expect(page.getByTestId('receipt-failed')).toContainText('LGR не отпечата бона', { timeout: 15000 })
    await expect(page.getByTestId('receipt-print-later')).toHaveCount(0)
    await page.getByTestId('receipt-by-hand').click()
    await input(page, 'by-hand-number').fill('1234')
    await expect(page.getByTestId('by-hand-next')).toBeDisabled()
    await input(page, 'by-hand-time').fill('11:40')
    await shot(page, `by-hand-5-number-${size}`)
    await page.getByTestId('by-hand-next').click()
    await expect(page.getByTestId('by-hand-sure')).toContainText('Бон 1234')
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('by-hand-refusal')).toContainText('CS-2026-00011')
    await shot(page, `by-hand-6-taken-${size}`)
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('by-hand-dialog')).toHaveCount(0)
    const body = { printed: true, byHand: true, receiptNumber: '1234', printedAt: '2026-12-23T11:40' }
    expect(s.sent).toEqual([body, { ...body, confirmNumber: true }])
  })

  test(`"Yes" takes nothing for half a second after it appears, nor after it comes to say something else (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'failed', failedReceipt: true }, body => (body.confirmNumber
      ? { json: { document: {} }, fiscal: { state: 'printed', byHand: true, receiptNumber: '1234' } }
      : { status: 422, json: { code: 'receipt_number_taken', document: 'CS-2026-00011', message: 'x' } }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('receipt-by-hand').click({ timeout: 15000 })
    await input(page, 'by-hand-number').fill('1234')
    await input(page, 'by-hand-time').fill('11:40')
    // Presses "Continue", then the last button at every frame: until it takes one, and on for 200 ms after it says something else.
    const took = await page.evaluate(async () => {
      const at = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      const frame = () => new Promise(r => requestAnimationFrame(r))
      at('by-hand-next')!.click()
      let [yesSeen, otherSeen, took] = [0, 0, 0]
      for (;;) {
        await frame()
        const button = at('by-hand-confirm')
        if (!button) continue
        const now = performance.now()
        if (button.textContent!.includes('На бона пише този номер')) {
          otherSeen ||= now
          if (now - otherSeen > 200) return took
        } else {
          yesSeen ||= now
          if (!took && !button.disabled) took = now - yesSeen
        }
        button.click()
      }
    })
    expect(took).toBeGreaterThan(400)
    await expect(page.getByTestId('by-hand-refusal')).toContainText('CS-2026-00011')
    const body = { printed: true, byHand: true, receiptNumber: '1234', printedAt: '2026-12-23T11:40' }
    expect(s.sent).toEqual([body])
    // And then it takes one.
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('by-hand-dialog')).toHaveCount(0)
    expect(s.sent).toEqual([body, { ...body, confirmNumber: true }])
  })

  test(`marked by another person meanwhile: said, and the page is read again as the dialog closes (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'failed', failedReceipt: true }, () => ({
      status: 409, json: { code: 'receipt_not_by_hand', why: 'already', message: 'x' }, fiscal: { state: 'printed', byHand: true, numberMissing: true },
    }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('receipt-by-hand').click({ timeout: 15000 })
    await page.getByTestId('by-hand-next').click()
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('by-hand-refusal')).toContainText('Вече е отбелязано')
    await page.getByTestId('by-hand-back').click()
    await page.getByRole('button', { name: 'Отказ' }).click()
    await expect(page.getByTestId('journal-document-fiscal-state')).toHaveText('Отпечатан ръчно на устройството, не от LGR')
    await expect(page.getByTestId('receipt-by-hand')).toHaveCount(0)
  })

  test(`its number brought later, with the slip's date and time (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'printed', byHand: true, numberMissing: true },
      () => ({ json: { document: {} }, fiscal: { state: 'printed', byHand: true, receiptNumber: '1234' } }))
    await loginForApp(page)
    await page.goto('/invoicing/cash-sales')
    await expect(page.getByTestId('journal-by-hand').first()).toContainText('Отпечатан ръчно', { timeout: 15000 })
    await wide(page)
    await shot(page, `by-hand-7-list-${size}`)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByRole('button', { name: 'Въведи номера от бона' }).click({ timeout: 15000 })
    await input(page, 'by-hand-number').fill('1234')
    await input(page, 'by-hand-time').fill('11:40')
    await shot(page, `by-hand-8-later-${size}`)
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('by-hand-dialog')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: true, receiptNumber: '1234', printedAt: '2026-12-23T11:40' }])
  })

  test(`LGR's own receipt came out after all: both numbers, and that one is to be reversed by hand (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'printed', byHand: true, numberTyped: true, receiptNumber: '1234', alsoPrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, () => ({ json: {} }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const twice = page.getByTestId('receipt-twice')
    await expect(twice).toContainText('Отпечатан ръчно: 1234. Отпечатан все пак и от LGR: 1233.', { timeout: 15000 })
    await expect(twice).toContainText('трябва да се сторнира ръчно на фискалното устройство')
    // It asks what became of LGR's own, and says what to do where the other one was reversed. The device gave the number: nobody corrects it.
    await expect(twice).toContainText('Ако сторнираният е бонът, отпечатан ръчно, първо поправете номера му по-долу на номера на бона на LGR (1233)')
    await expect(page.getByTestId('receipt-correct-number')).toBeVisible()
    await expect(twice.getByRole('button')).toHaveText(['Няма бон на LGR', 'Бонът на LGR е сторниран на устройството'])
    expect(s.sent).toEqual([])
    await wide(page)
    await shot(page, `by-hand-9-twice-${size}`)
  })

  for (const [name, pressed, lgr, confirms, says] of [
    ['none', 'none', '1233', 'бонът на LGR за тази продажба (номерът му: 1233) не е там', 'няма такъв бон'],
    ['reversed', 'reversed', '1233', 'Бонът на LGR за тази продажба (номерът му: 1233) е сторниран ръчно', 'Отговорено е, че той е сторниран ръчно на фискалното устройство'],
    ['unknown', 'reversed', undefined, 'Бонът на LGR за тази продажба (LGR не знае номера му) е сторниран ръчно', 'излезе (LGR не знае номера му). Отговорено е, че той е сторниран'],
  ] as const) test(`and whoever looked says what became of LGR's own: said in the past, and nothing is asked (${name}, ${size}, in Bulgarian, #1617)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const byHand = { state: 'printed', byHand: true, numberTyped: true, receiptNumber: '1234' }
    const alsoPrinted = { ...(lgr ? { receiptNumber: lgr } : {}), at: '2026-12-23T08:06:00.000Z', correctable: true }
    let presses = 0
    const s = await salePage(page, { ...byHand, alsoPrinted }, body => ++presses === 1
      ? { status: 409, json: { code: 'receipt_open_on_device', message: 'open' } } : { json: { document: {} }, fiscal: { ...byHand, alsoPrinted: { ...alsoPrinted, correctable: undefined, said: body.cameOut } } })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('receipt-twice')).toBeVisible({ timeout: 15000 })
    await wide(page)
    await shot(page, `became-${name}-1-asks-${size}`)
    await page.getByTestId(`own-became-${pressed}`).click()
    await expect(page.getByText(confirms)).toContainText('Това не може да се отмени.')
    await expect(page.getByTestId('receipt-settle-number')).toHaveCount(0)
    await shot(page, `became-${name}-2-sure-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    // Refused: the question stands.
    await expect(page.getByTestId('receipt-twice')).toBeVisible()
    await page.getByTestId(`own-became-${pressed}`).click()
    await page.getByTestId('receipt-settle-confirm').click()
    const past = page.getByTestId('receipt-twice-said')
    await expect(past).toContainText(says)
    await expect(past.getByRole('button')).toHaveCount(0)
    await expect(page.getByTestId('receipt-twice')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: true, ownReceipt: true, cameOut: pressed }, { printed: true, ownReceipt: true, cameOut: pressed }])
    await wide(page)
    await shot(page, `became-${name}-3-said-${size}`)
  })

  test(`a number typed wrong for LGR's own, said to be reversed: taken back, and the page asks again (${size}, in Bulgarian, #1632)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const byHand = { state: 'printed', byHand: true, numberMissing: true }
    const at = '2026-12-23T08:06:00.000Z'
    const s = await salePage(page, { ...byHand, alsoPrinted: { receiptNumber: '1234', at, said: 'reversed' }, takeBack: ['1234'] },
      () => ({ json: { document: {} }, fiscal: { ...byHand, alsoPrinted: { at, correctable: true } } }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const wrong = page.getByTestId('own-typed-wrong')
    await expect(wrong).toContainText('За бона на тази продажба още няма записан номер. Номер 1234 не се приема за него', { timeout: 15000 })
    await expect(wrong).toContainText('премахнете го')
    // One way to do it, not two.
    await expect(page.getByTestId('receipt-twice-said').getByRole('button')).toHaveCount(0)
    await wide(page)
    await shot(page, `back-1-said-${size}`)
    await page.getByTestId('own-take-back').click()
    await expect(page.getByText('Номер 1234 е въведен по погрешка: той не е на бона на LGR за тази продажба')).toBeVisible()
    await expect(page.getByTestId('receipt-settle-number')).toHaveCount(0)
    await shot(page, `back-2-sure-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByText('Номерът е премахнат.')).toBeVisible()
    await expect(wrong).toHaveCount(0)
    await expect(page.getByTestId('receipt-twice').getByRole('button')).toHaveText(['Няма бон на LGR', 'Бонът на LGR е сторниран на устройството', 'Въведи номера от бона'])
    expect(s.sent).toEqual([{ printed: true, ownReceipt: true, takeBack: '1234' }])
    await wide(page)
    await shot(page, `back-3-asks-${size}`)
  })

  test(`"reversed" of a number a person typed: it can be undone, and the page says so first; where the sale has its own number, by a quiet button and no box (${size}, in Bulgarian, #1632)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const byHand = { state: 'printed', byHand: true, numberTyped: true, receiptNumber: '1234' }
    const at = '2026-12-23T08:06:00.000Z'
    // One before it was said to be reversed too: 1230.
    const s = await salePage(page, { ...byHand, alsoPrinted: { receiptNumber: '1233', at, correctable: true, mayTakeBack: true }, takeBack: ['1230'] }, body => ({
      json: { document: {} }, fiscal: body.takeBack ? { ...byHand, alsoPrinted: { receiptNumber: '1233', at, said: 'reversed' }, takeBack: ['1233'] } : { ...byHand, alsoPrinted: { receiptNumber: '1233', at, said: body.cameOut }, takeBack: ['1233', '1230'] },
    }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('own-became-reversed').click({ timeout: 15000 })
    const sure = page.getByText('Бонът на LGR за тази продажба (номерът му: 1233) е сторниран ръчно')
    await expect(sure).toContainText('ако се окаже въведен по погрешка, можете да го премахнете от тази страница')
    await expect(sure).not.toContainText('не може да се отмени')
    await shot(page, `quiet-1-sure-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    const past = page.getByTestId('receipt-twice-said')
    await expect(past.getByRole('button')).toHaveText(['Премахни номер 1233, ако е грешен'])
    const earlier = page.getByTestId('own-reversed-earlier')
    await expect(earlier).toContainText('И за бона на LGR с номер 1230 е отговорено, че е сторниран.')
    await expect(earlier.getByRole('button')).toHaveText(['Премахни номер 1230, ако е грешен'])
    await expect(page.getByTestId('own-typed-wrong')).toHaveCount(0)
    await wide(page)
    await shot(page, `quiet-2-said-${size}`)
    await earlier.getByRole('button').click()
    await expect(page.getByText('Номер 1230 е въведен по погрешка')).toBeVisible()
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(earlier).toHaveCount(0)
    await past.getByRole('button').click()
    await expect(page.getByText('Номер 1233 е въведен по погрешка')).toBeVisible()
    await shot(page, `quiet-3-remove-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    await expect.poll(() => s.sent).toEqual([
      { printed: true, ownReceipt: true, cameOut: 'reversed' }, { printed: true, ownReceipt: true, takeBack: '1230' }, { printed: true, ownReceipt: true, takeBack: '1233' },
    ])
  })

  test(`the number of the one by hand typed as the first answer: one slip, and the page says what it was taken for (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const byHand = { state: 'printed', byHand: true, numberTyped: true, receiptNumber: '1234' }
    const s = await salePage(page, { ...byHand, mayHavePrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, () => ({ json: { document: { row: { fiscal: byHand } } }, fiscal: byHand }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('own-receipt-printed').click({ timeout: 15000 })
    await expect(page.getByText('въведете неговия номер (1234): тогава втори бон няма')).toBeVisible()
    await expect(page.getByTestId('receipt-settle-device')).toHaveText('Трябва да е бон от това устройство: Eltrade A3 каса 1 (ED123456).')
    await input(page, 'receipt-settle-number').fill('1234')
    await wide(page)
    await shot(page, `slip-1-typed-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByText('значи бонът е един. Записано е, че няма бон на LGR.')).toBeVisible()
    await expect(page.getByTestId('receipt-maybe-twice')).toHaveCount(0)
    await expect(page.getByTestId('receipt-twice')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: true, ownReceipt: true, receiptNumber: '1234' }])
    await shot(page, `slip-2-taken-${size}`)
  })

  for (const cited of [false, true]) test(`an invoice that ${cited ? 'carries' : 'was made before'} the sale's number: a correction is ${cited ? 'not ' : ''}offered (#1617, ${size})`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await salePage(page, { state: 'printed', numberTyped: true, receiptNumber: '1234', ...(cited ? { numberCited: true } : {}) }, () => ({ json: {} }), 'sale', { invoices: [{ id: 'x', number: '1000000017', status: 'paid' }], invoicingState: 'full' })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('journal-document-receipt-number')).toContainText('1234', { timeout: 15000 })
    await expect(page.getByTestId('receipt-correct-number')).toHaveCount(cited ? 0 : 1)
  })

  test(`a receipt came out under another number than the one on record: both are said, and a person answers (${size}, in Bulgarian, #1617)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'printed', receiptNumber: '1234', cameOut: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, () => ({ json: {} }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const came = page.getByTestId('receipt-came-out')
    await expect(came).toContainText('излязъл бон с номер 1233, а записаният номер е 1234', { timeout: 15000 })
    await expect(came.getByRole('button')).toHaveText(['Бонът е само един: 1234', 'Другият е сторниран на устройството'])
    // LGR printed the one on record itself, and the server takes no other number for it: the page does not ask for one.
    await expect(came).not.toContainText('поправете номера')
    await expect(page.getByTestId('receipt-correct-number')).toHaveCount(0)
    expect(s.sent).toEqual([])
    await wide(page)
    await shot(page, `by-hand-11-came-out-${size}`)
  })

  test(`and where a person typed the one on record, it can be corrected, and the page says so (${size}, in Bulgarian, #1617)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'printed', numberTyped: true, receiptNumber: '1234', cameOut: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, () => ({ json: {} }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('receipt-came-out')).toContainText('Ако бонът е един, но записаният номер е грешен, поправете номера по-долу.', { timeout: 15000 })
    await expect(page.getByTestId('receipt-correct-number')).toBeVisible()
    await wide(page)
  })

  for (const [name, voided, pressed, said, confirms] of [
    ['one', false, 'none', 'бонът е само един: записаният (1234)', 'само един бон: записаният (1234)'],
    ['reversed', false, 'reversed', 'той е сторниран ръчно на фискалното устройство. Записаният (1234) остава', 'Другият бон (номерът му: 1233) е сторниран'],
    ['voided', true, 'none', 'няма такъв бон', 'документът остава анулиран'],
    ['voided-reversed', true, 'reversed', 'той е сторниран ръчно на фискалното устройство', 'Бонът за този документ (номерът му: 1233) е сторниран'],
  ] as const) test(`and whoever looked answers: said in the past, and nothing is asked (${name}, ${size}, in Bulgarian, #1617)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const cameOut = { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' }
    const fiscal = voided ? { state: 'failed' } : { state: 'printed', numberTyped: true, receiptNumber: '1234' }
    let presses = 0
    const s = await salePage(page, { ...fiscal, cameOut }, body => ++presses === 1
      ? { status: 409, json: { code: 'receipt_open_on_device', message: 'open' } } : { json: { document: {} }, fiscal: { ...fiscal, cameOut: { ...cameOut, said: body.cameOut } } }, voided ? 'payment' : 'sale', voided ? { status: 'voided' } : {})
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('came-out-none')).toHaveText(voided ? 'Няма такъв бон' : 'Бонът е само един: 1234', { timeout: 15000 })
    await wide(page)
    await shot(page, `came-${name}-1-asks-${size}`)
    await page.getByTestId(`came-out-${pressed}`).click()
    await expect(page.getByText(confirms)).toBeVisible()
    await expect(page.getByTestId('receipt-settle-number')).toHaveCount(0)
    await shot(page, `came-${name}-2-sure-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    // Refused: the question stands.
    await expect(page.getByTestId('receipt-came-out')).toBeVisible()
    await page.getByTestId(`came-out-${pressed}`).click()
    await page.getByTestId('receipt-settle-confirm').click()
    const past = page.getByTestId('receipt-came-out-said')
    await expect(past).toContainText(said)
    await expect(past.getByRole('button')).toHaveCount(0)
    await expect(page.getByTestId('receipt-came-out')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: true, cameOut: pressed }, { printed: true, cameOut: pressed }])
    await wide(page)
    await shot(page, `came-${name}-3-said-${size}`)
  })

  for (const kind of ['sale', 'storno']) test(`a ${kind} that printed and whose number LGR could not read: said, and asked for only where it can be given (${size}, in Bulgarian, #1617)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'printed', numberUnread: true, ...(kind === 'sale' ? { numberMissing: true } : {}) }, () => ({ json: {} }), kind)
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const unread = page.getByTestId('receipt-number-unread')
    await expect(unread).toContainText('LGR не можа да прочете номера му', { timeout: 15000 })
    await expect(unread.getByText('Добавете номера тук.')).toHaveCount(kind === 'sale' ? 1 : 0)
    await expect(page.getByTestId('receipt-correct-number')).toHaveCount(kind === 'sale' ? 1 : 0)
    await wide(page)
    await shot(page, `by-hand-12-unread-${kind}-${size}`)
  })

  for (const [case_, voided, has, lgr, says] of [
    ['the document has none', false, undefined, '1233', 'излязъл бон с номер 1233, а за самия документ няма записан номер'],
    ['nobody knows its own', false, '1234', undefined, 'чийто номер LGR не знае. Записаният номер е 1234.'],
    ['there is none at all', false, undefined, undefined, 'LGR не знае номера на нито един от двата'],
    ['given up, and nobody knows its own', true, undefined, undefined, 'но бонът му все пак е излязъл. LGR не знае номера му.'],
  ] as const) test(`and a number that is missing is said by a sentence of its own: ${case_} (${size}, in Bulgarian, #1617)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: voided ? 'failed' : 'printed', ...(has ? { receiptNumber: has } : {}), cameOut: { ...(lgr ? { receiptNumber: lgr } : {}), at: '2026-12-23T08:06:00.000Z' } }, () => ({ json: {} }))
    if (voided) {
      await page.route(`**/cash-register/documents/${SALE.id}`, async (route: any) => {
        const res = { id: SALE.id, store: 'invoice', number: 'CS-2026-00017', kind: 'payment', origin: 'pos', status: 'voided', date: SALE.at, hasTime: true, currency: 'EUR', subtotal: 31, discountTotal: 0, taxTotal: 6.2, total: 37.2, payments: [], paymentLabel: 'cash', cashierId: 'x', cashierName: 'Мария', fiscal: { isFiscal: true, state: 'failed', cameOut: { at: '2026-12-23T08:06:00.000Z' } }, stock: 'none', invoices: [], invoicingState: 'none' }
        await route.fulfill({ json: { row: res, lines: [], related: [], movements: [] } })
      })
    }
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const came = page.getByTestId('receipt-came-out')
    await expect(came).toContainText(says, { timeout: 15000 })
    await expect(came).not.toContainText('без записан номер')
    // And so are its answers.
    await expect(page.getByTestId('came-out-none')).toHaveText(voided ? 'Няма такъв бон' : has ? 'Бонът е само един: 1234' : 'Бонът е само един')
    await page.getByTestId('came-out-reversed').click()
    await expect(page.getByText(`${voided ? 'Бонът за този документ' : 'Другият бон'} ${lgr ? '(номерът му: 1233)' : '(LGR не знае номера му)'} е сторниран ръчно`)).toBeVisible()
    await page.getByRole('button', { name: 'Отказ' }).click()
    await wide(page)
  })

  test(`LGR's own receipt may have come out: a person is asked to look, and nothing is claimed (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'printed', byHand: true, receiptNumber: '1234', mayHavePrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, () => ({ json: {} }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    const maybe = page.getByTestId('receipt-maybe-twice')
    await expect(maybe).toContainText('може все пак да е излязъл (номерът му: 1233)', { timeout: 15000 })
    await expect(maybe).toContainText('Проверете устройството')
    await expect(page.getByTestId('receipt-twice')).toHaveCount(0)
    await wide(page)
    await shot(page, `by-hand-10-maybe-twice-${size}`)
  })

  test(`and the person who looked types its number: asked once more, then said beside the one by hand (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'printed', byHand: true, receiptNumber: '1234', mayHavePrinted: { at: '2026-12-23T08:06:00.000Z' } }, body => body.confirmNumber
      ? { json: { document: {} }, fiscal: { state: 'printed', byHand: true, receiptNumber: '1234', alsoPrinted: { receiptNumber: body.receiptNumber, at: '2026-12-23T08:06:00.000Z', correctable: true } } }
      : { status: 422, json: { code: 'receipt_number_taken', document: 'CS-2026-00009', message: 'taken' } })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('own-receipt-printed')).toHaveText('Излязъл е', { timeout: 15000 })
    await expect(page.getByTestId('own-receipt-none')).toHaveText('Няма такъв бон')
    await wide(page)
    await shot(page, `own-1-asks-${size}`)
    await page.getByTestId('own-receipt-printed').click()
    await expect(page.getByTestId('receipt-settle-confirm')).toBeDisabled()
    await input(page, 'receipt-settle-number').fill('1233')
    await shot(page, `own-2-number-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-number-question')).toContainText('CS-2026-00009')
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-twice')).toContainText('Отпечатан ръчно: 1234. Отпечатан все пак и от LGR: 1233.')
    await expect(page.getByTestId('receipt-maybe-twice')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: true, ownReceipt: true, receiptNumber: '1233' }, { printed: true, ownReceipt: true, receiptNumber: '1233', confirmNumber: true }])
    await shot(page, `own-3-said-${size}`)
    // Typed wrong: corrected by the number it replaces.
    await page.getByTestId('own-receipt-correct').click()
    await expect(input(page, 'receipt-settle-number')).toHaveValue('1233')
    await input(page, 'receipt-settle-number').fill('1232')
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-number-question')).toBeVisible()
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-twice')).toContainText('и от LGR: 1232.')
    expect(s.sent.slice(2)).toEqual([{ printed: true, ownReceipt: true, corrects: '1233', receiptNumber: '1232' }, { printed: true, ownReceipt: true, corrects: '1233', receiptNumber: '1232', confirmNumber: true }])
  })

  test(`its number corrected to the one printed by hand: there is one slip, and no second is shown (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const byHand = { state: 'printed', byHand: true, receiptNumber: '1234' }
    const s = await salePage(page, { ...byHand, alsoPrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z', correctable: true } }, () => ({ json: { document: {} }, fiscal: byHand }))
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('own-receipt-correct').click({ timeout: 15000 })
    await expect(page.getByText('въведете неговия номер (1234): тогава втори бон няма')).toBeVisible()
    await input(page, 'receipt-settle-number').fill('1234')
    await shot(page, `own-8-is-by-hand-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-twice')).toHaveCount(0)
    await expect(page.getByTestId('journal-document-receipt-number')).toContainText('1234')
    expect(s.sent).toEqual([{ printed: true, ownReceipt: true, corrects: '1233', receiptNumber: '1234' }])
    await wide(page)
    await shot(page, `own-9-one-slip-${size}`)
  })

  test(`and says that there is none, of a sale settled as not printed: the page asks no more (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    let pressed = 0
    const s = await salePage(page, { state: 'failed', failedReceipt: true, mayHavePrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, () => ++pressed === 1
      ? { status: 409, json: { code: 'receipt_open_on_device', message: 'open' } } : { json: { document: {} }, fiscal: { state: 'failed', failedReceipt: true } })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('own-receipt-none').click({ timeout: 15000 })
    await expect(page.getByTestId('receipt-settle-number')).toHaveCount(0)
    await shot(page, `own-4-none-${size}`)
    await page.getByTestId('receipt-settle-confirm').click()
    // Refused: the question stands.
    await expect(page.getByTestId('receipt-maybe-twice')).toBeVisible()
    await page.getByTestId('own-receipt-none').click()
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-maybe-twice')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: false, ownReceipt: true }, { printed: false, ownReceipt: true }])
  })

  test(`it did come out, of a sale settled as not printed: it is the sale's receipt, with its date and time (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    let pressed = 0
    const s = await salePage(page, { state: 'failed', failedReceipt: true, mayHavePrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z' } }, body => ++pressed === 1
      ? { status: 422, json: { code: 'receipt_number_taken', document: 'CS-2026-00009', message: 'taken' } }
      : { json: { document: {} }, fiscal: { state: 'printed', receiptNumber: body.receiptNumber, numberTyped: true, momentTyped: true, printedAt: '2026-12-23T08:05:00.000Z', failedReceipt: undefined, mayHavePrinted: undefined } }, 'sale', {}, { id: 's1', number: 'POS-2026-00004', status: 'closed' })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await page.getByTestId('own-receipt-printed').click({ timeout: 15000 })
    const dialog = page.getByTestId('by-hand-dialog')
    await expect(dialog).toContainText('Бонът на LGR е излязъл')
    await expect(page.getByTestId('own-receipt-closed')).toContainText('остава отчетена като неотпечатана')
    await expect(page.getByTestId('by-hand-confirm')).toBeDisabled()
    await input(page, 'by-hand-number').fill('1233')
    await input(page, 'by-hand-time').fill('10:05')
    await wide(page)
    await shot(page, `own-6-its-own-${size}`)
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('by-hand-refusal')).toContainText('CS-2026-00009')
    await expect(page.getByTestId('by-hand-confirm')).toBeEnabled()
    await page.getByTestId('by-hand-confirm').click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByTestId('receipt-maybe-twice')).toHaveCount(0)
    await expect(page.getByTestId('journal-document-fiscal-state')).toHaveText('Отпечатан')
    const said = { printed: true, ownReceipt: true, receiptNumber: '1233', printedAt: '2026-12-23T10:05' }
    expect(s.sent).toEqual([said, { ...said, confirmNumber: true }])
    await wide(page)
    await shot(page, `own-7-printed-${size}`)
    // Typed wrong: its number, date and time, at the door every typed number has.
    await page.getByTestId('receipt-correct-number').click()
    await expect(input(page, 'by-hand-number')).toHaveValue('1233')
    await expect(input(page, 'by-hand-time')).toHaveValue('10:05')
    await expect(page.getByTestId('own-receipt-closed')).toHaveCount(0)
    await input(page, 'by-hand-number').fill('1234')
    await page.getByTestId('by-hand-confirm').click()
    await expect(page.getByTestId('journal-document-receipt-number')).toContainText('1234')
    expect(s.sent.at(-1)).toEqual({ printed: true, receiptNumber: '1234', printedAt: '2026-12-23T10:05' })
  })

  test(`it did come out, of a sale reversed since with nothing printed: a person reverses it (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'failed', alsoPrinted: { receiptNumber: '1233', at: '2026-12-23T08:06:00.000Z', correctable: true } }, () => ({ json: {} }), 'sale', { status: 'stornoed', stornoedBy: ['x'] })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('receipt-twice')).toContainText('все пак е излязъл (номерът му: 1233)', { timeout: 15000 })
    await expect(page.getByTestId('receipt-by-hand')).toHaveCount(0)
    await expect(page.getByTestId('own-receipt-correct')).toHaveText('Поправи номера на бона на LGR')
    await wide(page)
    await shot(page, `own-5-after-all-${size}`)
  })

  test(`a voided storno whose goods were taken back says so, on its page and in the list (#1617, ${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    await salePage(page, { state: 'failed' }, () => ({ json: {} }), 'storno', { status: 'voided', stock: 'takenBack' })
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByText('Връщането е отменено')).toBeVisible({ timeout: 15000 })
    await wide(page)
    await shot(page, `stock-1-page-${size}`)
    if (size === 'phone') return // The list's columns are cards there.
    await page.goto('/invoicing/cash-sales')
    await page.getByRole('button', { name: 'Колони', exact: true }).first().click()
    const picker = page.getByRole('dialog').filter({ has: page.getByTestId('column-picker-close') })
    await picker.locator('.v-list-item').filter({ hasText: /^Наличност$/ }).getByRole('checkbox').check()
    await closeColumnPicker(picker)
    await expect(page.getByRole('cell', { name: 'Връщането е отменено' })).toBeVisible()
    await wide(page)
    await shot(page, `stock-2-list-${size}`)
  })

  test(`a storno only the device's counter called printed: a person looks, and says either (${size}, in Bulgarian)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
    const s = await salePage(page, { state: 'printed', inDoubt: true }, () => ({ json: { document: {} }, fiscal: { state: 'failed' } }), 'storno')
    await loginForApp(page)
    await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
    await expect(page.getByTestId('receipt-in-doubt')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('receipt-unbooked')).toHaveCount(0)
    await page.getByTestId('receipt-settle-not-printed').click()
    await page.getByTestId('receipt-settle-confirm').click()
    await expect(page.getByTestId('receipt-in-doubt')).toHaveCount(0)
    expect(s.sent).toEqual([{ printed: false }])
  })

  for (const [kind, says] of [['storno', 'върнатата сума липсва в сесията'], ['payment', 'плащането липсва по фактурата и в сесията']] as const) {
    test(`a ${kind} that stands printed and in doubt: one press books it, and nobody is asked whether it printed (${size}, in Bulgarian)`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.addInitScript(() => localStorage.setItem('lgr_locale', 'bg'))
      const s = await salePage(page, { state: 'printed', inDoubt: true, moneyMissing: true, receiptNumber: '0000777' }, () => ({ json: { document: {} }, fiscal: { state: 'printed', receiptNumber: '0000777' } }), kind)
      await loginForApp(page)
      await page.goto(`/invoicing/cash-sales/${SALE.id}/view`)
      await expect(page.getByTestId('receipt-unbooked')).toContainText(says, { timeout: 15000 })
      await expect(page.getByTestId('receipt-in-doubt')).toHaveCount(0)
      await expect(page.getByTestId('receipt-settle-not-printed')).toHaveCount(0)
      await wide(page)
      await shot(page, `unbooked-${kind}-${size}`)
      await page.getByTestId('receipt-book-printed').click()
      await expect(page.getByTestId('receipt-unbooked')).toHaveCount(0)
      expect(s.sent).toEqual([{ printed: true }])
    })
  }
}
