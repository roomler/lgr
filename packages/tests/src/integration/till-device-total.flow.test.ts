import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import type { Elysia } from 'elysia'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { tillApp, tillWorld, forgetDevices, type TillWorld } from '../helpers/till-world'
import { sessionOf } from '../helpers/receipt-world'
import { createTestProduct, createTestStockLevel } from '../helpers/factories'
import { Invoice } from 'db/models'
import { computePosTotals, roundCents } from 'config/pos-totals'

/**
 * The prod sweep's D2 (#461): a till sale's total on the device differed from its document, with no error. A device
 * adds up a VAT-inclusive price rounded to the cent, times the quantity, and fasteners are priced below that:
 *
 *   1000 × 0.0533 net at 20 %: LGR 63.96, the device 0.06 × 1000 = 60.00, cash 63.96, showing 3.96 change
 *   100 × 3.33 net at 20 %, by card: LGR 399.60, the device 400.00, L 399.60 + P 0.40 of cash nobody took
 *
 * and a storno of the first printed 60.00. The document read `printed`. So a line the device would add up to another
 * amount is given to it as that amount (`linesOnDevice`). Until 2026-12 that was one line per VAT rate named after
 * the sale, „Продажба № …", which is what a fastener shop's receipts then said instead of what was sold. Now every
 * line is its article's: the amount under the article's name, and how it sold, „1000 x 0.06396", as text under it.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia
beforeAll(async () => { await setupTestDB(); app = tillApp() as any }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { forgetDevices(); await clearCollections() }, 30_000)

const MODE: Record<string, string> = { cash: 'P', card: 'L' }
const onDevice = (w: TillWorld, kind: 'fiscal' | 'storno') => w.sim!.receipts.filter(r => r.kind === kind && !r.voided)
const docOf = (id: string) => Invoice.findById(id).lean().exec() as Promise<any>

function saleOf(w: TillWorld, lines: { productId?: string; name?: string; quantity: number; unitPrice: number; taxRate?: number; discount?: number }[], method: string) {
  const t = computePosTotals(lines.map(l => ({ quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate ?? 20, discount: l.discount ?? 0 })))
  const body = {
    type: 'sale',
    lines: lines.map((l) => {
      const net = l.quantity * l.unitPrice * (1 - (l.discount ?? 0) / 100)
      return {
        productId: l.productId ?? String(w.product._id), name: l.name ?? 'Винт DIN 7504', quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount ?? 0,
        taxRate: l.taxRate ?? 20, taxAmount: roundCents((net * (l.taxRate ?? 20)) / 100), lineTotal: roundCents(net),
      }
    }),
    subtotal: t.subtotal, discountTotal: t.discountTotal, taxTotal: t.taxTotal, total: t.total,
    payments: [{ method, amount: t.total }], changeDue: 0,
  }
  return { body, total: t.total }
}

const sell = (w: TillWorld, body: any) => w.call('POST', `/trade/pos/session/${w.sessionId}/transaction`, body)

/** What the sweep's check asks of a receipt: the document's total to the cent, no change shown, no cash top-up. */
function exact(printed: any, total: number, method: string) {
  expect(printed.total).toBe(total)
  expect(printed.paid).toBe(total)
  expect(printed.payments).toEqual([{ mode: MODE[method], amount: total }])
}

const RUNS = [
  { name: '1000 × 0.0533 net at 20 %', quantity: 1000, unitPrice: 0.0533, total: 63.96, wasOnDevice: 60, soldAs: '1000 x 0.06396' },
  { name: '100 × 3.33 net at 20 %', quantity: 100, unitPrice: 3.33, total: 399.6, wasOnDevice: 400, soldAs: '100 x 3.996' },
]

describe('what a till sale prints comes to its document, to the cent (D2)', () => {
  for (const run of RUNS) {
    for (const method of ['cash', 'card']) {
      describe(`${run.name}, by ${method}`, () => {
        const world = async () => {
          const w = await tillWorld(app, { stock: 5000 })
          const { body, total } = saleOf(w, [{ quantity: run.quantity, unitPrice: run.unitPrice }], method)
          expect(total).toBe(run.total)
          const r = await sell(w, body)
          expect(r.status).toBe(200)
          expect(r.json.receiptError).toBeUndefined()
          expect(r.json.transaction.fiscal.state).toBe('printed')
          return { w, id: String(r.json.transaction.id), total }
        }

        it('the sale: its article at the exact gross, how it sold under it, no change, no top-up', async () => {
          const { w, id, total } = await world()
          const [printed] = onDevice(w, 'fiscal')
          exact(printed, total, method)
          expect(printed.sales).toHaveLength(1)
          expect(printed.sales[0]).toMatchObject({ text: 'Винт DIN 7504', quantity: 1, price: total, amount: total })
          expect(printed.texts).toEqual([run.soldAs])
          expect(w.sim!.dayTotal).toBe(total)
          // The document keeps its line as it sold: what moved is what was sold, and only the device is given one amount.
          const doc = await docOf(id)
          expect(doc.lines).toHaveLength(1)
          expect(doc.lines[0]).toMatchObject({ quantity: run.quantity, unitPrice: run.unitPrice })
          expect((await w.stock()).quantity).toBe(5000 - run.quantity)
          expect((await sessionOf(w))[method === 'cash' ? 'totalCash' : 'totalCard']).toBe(total)
        })

        it('its whole storno equals what it reverses', async () => {
          const { w, id, total } = await world()

          const back = await w.storno(id)

          expect(back.status).toBe(200)
          expect(back.json.receiptError).toBeUndefined()
          const [sale] = onDevice(w, 'fiscal')
          const [storno] = onDevice(w, 'storno')
          exact(storno, total, method)
          expect(storno.total).toBe(sale.total)
          expect(storno.sales.map((s: any) => [s.text, s.quantity, s.price])).toEqual(sale.sales.map((s: any) => [s.text, s.quantity, s.price]))
          expect(storno.texts).toEqual(sale.texts)
          expect(await sessionOf(w)).toMatchObject({ totalCash: 0, totalCard: 0 })
        })

        it('in parts: each to its own document, and together what the sale printed', async () => {
          const { w, id, total } = await world()
          const lineId = String((await docOf(id)).lines[0]._id)
          const third = Math.floor(run.quantity / 3)

          const first = await w.storno(id, undefined, { lines: [{ lineId, quantity: third }] })
          const second = await w.storno(id, undefined, { lines: [{ lineId, quantity: run.quantity - third }] })

          expect(first.status).toBe(200)
          expect(second.status).toBe(200)
          const stornos = onDevice(w, 'storno')
          expect(stornos).toHaveLength(2)
          exact(stornos[0], first.json.transaction.total, method)
          exact(stornos[1], second.json.transaction.total, method)
          expect(roundCents(stornos[0].total + stornos[1].total)).toBe(total)
          // Each part under the article it gives back.
          expect(stornos.map(s => s.sales.map((l: any) => l.text))).toEqual([['Винт DIN 7504'], ['Винт DIN 7504']])
          const sale = await docOf(id)
          expect(sale.register.stornoState).toBe('full')
          expect(await sessionOf(w)).toMatchObject({ totalCash: 0, totalCard: 0 })
          expect((await w.stock()).quantity).toBe(5000)
        })
      })
    }
  }

  it('parts of one sale go each by its own money: one that comes out at the device\'s price prints as it is, the rest as one amount, and both under the article', async () => {
    const w = await tillWorld(app, { stock: 500 })
    const { body, total } = saleOf(w, [{ quantity: 3, unitPrice: 3.33 }], 'cash')
    const r = await sell(w, body)
    expect(total).toBe(11.99)
    exact(onDevice(w, 'fiscal')[0], 11.99, 'cash')
    expect(onDevice(w, 'fiscal')[0]).toMatchObject({ sales: [{ text: 'Винт DIN 7504', quantity: 1, price: 11.99 }], texts: ['3 x 3.996'] })
    const lineId = String((await docOf(r.json.transaction.id)).lines[0]._id)

    // One of three is worth 4.00, which is the device's own 4.00 a piece. The other two are 7.99, and it would make them 8.00.
    const one = await w.storno(r.json.transaction.id, undefined, { lines: [{ lineId, quantity: 1 }] })
    const two = await w.storno(r.json.transaction.id, undefined, { lines: [{ lineId, quantity: 2 }] })

    expect([one.status, two.status]).toEqual([200, 200])
    const [first, second] = onDevice(w, 'storno')
    exact(first, 4, 'cash')
    exact(second, 7.99, 'cash')
    expect(first.sales[0]).toMatchObject({ text: 'Винт DIN 7504', price: 4, quantity: 1 })
    expect(first.texts).toEqual([])
    expect(second.sales[0]).toMatchObject({ text: 'Винт DIN 7504', price: 7.99, quantity: 1 })
    expect(second.texts).toEqual(['2 x 3.996'])
  })

  describe('what prints as it always did', () => {
    it('a price that comes out exactly keeps its articles, and a storno of it too', async () => {
      const w = await tillWorld(app)
      const r = await w.sell(2)
      const [printed] = onDevice(w, 'fiscal')
      expect(printed.sales).toEqual([{ text: 'Болт DIN 933 М8Х25', group: 'Б', price: 12, quantity: 2, percent: 0, amount: 24 }])

      await w.storno(r.json.transaction.id)

      expect(onDevice(w, 'storno')[0].sales).toEqual([{ text: 'Болт DIN 933 М8Х25', group: 'Б', price: 12, quantity: 2, percent: 0, amount: 24 }])
    })

    it('what the customer handed over is still the customer\'s change', async () => {
      const w = await tillWorld(app, { stock: 5000 })
      const { body, total } = saleOf(w, [{ quantity: 1000, unitPrice: 0.0533 }], 'cash')
      const r = await sell(w, { ...body, payments: [{ method: 'cash', amount: 70 }] })
      expect(r.status).toBe(200)
      const [printed] = onDevice(w, 'fiscal')
      expect(printed.total).toBe(total)
      expect(printed.payments).toEqual([{ mode: 'P', amount: 70 }])
      expect(r.json.transaction.changeDue).toBe(6.04)
    })

    it('a split tender adds up to the document too', async () => {
      const w = await tillWorld(app, { stock: 500 })
      const { body, total } = saleOf(w, [{ quantity: 100, unitPrice: 3.33 }], 'cash')
      const r = await sell(w, { ...body, payments: [{ method: 'card', amount: 300 }, { method: 'cash', amount: 99.6 }] })
      expect(r.status).toBe(200)
      expect(r.json.receiptError).toBeUndefined()
      const [printed] = onDevice(w, 'fiscal')
      expect(printed.total).toBe(total)
      expect(printed.payments).toEqual([{ mode: 'L', amount: 300 }, { mode: 'P', amount: 99.6 }])
    })
  })

  it('two rates: each article in its rate\'s group, the rates at their exact gross, and the one the device adds up right as it is', async () => {
    const w = await tillWorld(app, { stock: 5000 })
    const other = await createTestProduct(w.oid, { name: 'Книга', sellingPrice: 10, purchasePrice: 3, taxRate: 9, unit: 'бр.' } as any)
    await createTestStockLevel(w.oid, other._id, w.warehouse._id, { quantity: 10, availableQuantity: 10, avgCost: 3 } as any)
    const { body, total } = saleOf(w, [{ quantity: 1000, unitPrice: 0.0533 }, { productId: String(other._id), name: 'Книга', quantity: 1, unitPrice: 10, taxRate: 9 }], 'card')

    const r = await sell(w, body)

    expect(r.status).toBe(200)
    const [printed] = onDevice(w, 'fiscal')
    exact(printed, total, 'card')
    expect(printed.sales.map((s: any) => [s.text, s.group, s.quantity, s.amount])).toEqual([['Винт DIN 7504', 'Б', 1, 63.96], ['Книга', 'Г', 1, 10.9]])
    expect(printed.texts).toEqual(['1000 x 0.06396'])
  })

  it('names the article, never the sale: on the receipt and on its storno', async () => {
    const w = await tillWorld(app, { stock: 5000 })
    const { body } = saleOf(w, [{ quantity: 1000, unitPrice: 0.0533 }], 'cash')
    const r = await sell(w, body)
    const number = r.json.transaction.transactionNumber

    await w.storno(r.json.transaction.id)

    const printed = [onDevice(w, 'fiscal')[0], onDevice(w, 'storno')[0]]
    for (const receipt of printed) {
      expect(receipt.sales.map((s: any) => s.text)).toEqual(['Винт DIN 7504'])
      expect(receipt.texts).toEqual(['1000 x 0.06396'])
      // „Продажба № …" stood where the article belongs until 2026-12.
      expect([...receipt.sales.map((s: any) => s.text), ...receipt.texts].some(t => t.includes(number))).toBe(false)
    }
  })

  describe('several articles below a cent apiece, as a fastener shop sells them', () => {
    const CART = [
      { name: 'Шайба DIN 125 М6', quantity: 5, unitPrice: 0.0072 },
      { name: 'Винт DIN 7504 4.2Х16', quantity: 2, unitPrice: 0.0297 },
      { name: 'Гайка DIN 934 М6', quantity: 5, unitPrice: 0.0072 },
    ]
    const world = async (opts: Parameters<typeof tillWorld>[1] = {}, unit: (sim: NonNullable<TillWorld['sim']>) => void = () => {}) => {
      const w = await tillWorld(app, { stock: 5000, ...opts })
      unit(w.sim!)
      const { body, total } = saleOf(w, CART, 'cash')
      // The lines are worth 0.0432 + 0.07128 + 0.0432 (#1368: at full precision) and the sale, rounded once, 0.16.
      expect(total).toBe(0.16)
      const r = await sell(w, body)
      expect(r.status).toBe(200)
      expect(r.json.receiptError).toBeUndefined()
      expect(r.json.transaction.fiscal.state).toBe('printed')
      return { w, id: String(r.json.transaction.id), total }
    }

    it('each prints under its own name at an amount of its own, and they come to the sale', async () => {
      const { w, id, total } = await world()
      const [printed] = onDevice(w, 'fiscal')
      exact(printed, total, 'cash')
      // To the cent the lines say 0.04 + 0.07 + 0.04: the cent they fall short by goes onto the washers, the first of the
      // lines furthest below what their terms come to, which the device then makes 5 × 0.01 of by itself.
      expect(printed.sales.map((s: any) => [s.text, s.quantity, s.amount])).toEqual([['Шайба DIN 125 М6', 5, 0.05], ['Винт DIN 7504 4.2Х16', 1, 0.07], ['Гайка DIN 934 М6', 1, 0.04]])
      expect(printed.texts).toEqual(['2 x 0.03564', '5 x 0.00864'])
      // In the order they print: each text right under the line it explains.
      expect(w.sim!.executed.filter(e => e.cmd === 0x31 || e.cmd === 0x36).map(e => e.cmd)).toEqual([0x31, 0x31, 0x36, 0x31, 0x36])
      expect((await docOf(id)).register.printsArticles).toBe(true)
    })

    it('an article goes back at the amount its line printed, and the rest at theirs', async () => {
      const { w, id, total } = await world()
      const lines = (await docOf(id)).lines.map((l: any) => String(l._id))

      const first = await w.storno(id, undefined, { lines: [{ lineId: lines[0], quantity: 5 }] })
      const rest = await w.storno(id)

      expect([first.status, rest.status]).toEqual([200, 200])
      const [one, others] = onDevice(w, 'storno')
      exact(one, 0.05, 'cash')
      expect(one.sales.map((s: any) => [s.text, s.amount])).toEqual([['Шайба DIN 125 М6', 0.05]])
      exact(others, 0.11, 'cash')
      expect(others.sales.map((s: any) => [s.text, s.amount])).toEqual([['Винт DIN 7504 4.2Х16', 0.07], ['Гайка DIN 934 М6', 0.04]])
      expect(roundCents(one.total + others.total)).toBe(total)
      expect((await docOf(id)).register.stornoState).toBe('full')
      expect(await sessionOf(w)).toMatchObject({ totalCash: 0 })
    })

    it('a unit that takes no text inside a fiscal receipt still prints the sale: the articles and the money, without the texts', async () => {
      const { w, total } = await world({}, (sim) => { sim.refuseFiscalText = true })
      const [printed] = onDevice(w, 'fiscal')
      exact(printed, total, 'cash')
      expect(printed.sales.map((s: any) => s.text)).toEqual(['Шайба DIN 125 М6', 'Винт DIN 7504 4.2Х16', 'Гайка DIN 934 М6'])
      expect(printed.texts).toEqual([])
    })

    it('a driver that prints no text there carries the quantity in front of the name', async () => {
      const { w, total } = await world({ manufacturer: 'datecs' })
      const [printed] = onDevice(w, 'fiscal')
      exact(printed, total, 'cash')
      expect(printed.sales.map((s: any) => [s.text, s.quantity, s.amount])).toEqual([['Шайба DIN 125 М6', 5, 0.05], ['2x Винт DIN 7504 4.2Х16', 1, 0.07], ['5x Гайка DIN 934 М6', 1, 0.04]])
      expect(printed.texts).toEqual([])
    })
  })

  it('an article name longer than a line goes over two, and a unit that refuses the second still prints the sale under the first', async () => {
    const NAME = 'БОЛТ DIN 933 М8Х25 8.8 ПОЦИНКОВАН С ШАЙБА И ГАЙКА'
    for (const refuses of [false, true]) {
      const w = await tillWorld(app, { stock: 5000 })
      w.sim!.refuseSecondNameLine = refuses
      const { body, total } = saleOf(w, [{ name: NAME, quantity: 1000, unitPrice: 0.0533 }], 'cash')
      const r = await sell(w, body)
      expect(r.status).toBe(200)
      expect(r.json.receiptError).toBeUndefined()
      const [printed] = onDevice(w, 'fiscal')
      exact(printed, total, 'cash')
      expect(printed.sales).toHaveLength(1)
      expect(printed.sales[0].text.split('\n')).toEqual(refuses ? ['БОЛТ DIN 933 М8Х25 8.8'] : ['БОЛТ DIN 933 М8Х25 8.8', 'ПОЦИНКОВАН С ШАЙБА И ГАЙКА'])
      expect(printed.texts).toEqual(['1000 x 0.06396'])
      forgetDevices()
      await clearCollections()
    }
  })

  it('a back-office sale joined to the session goes the same way', async () => {
    const w = await tillWorld(app, { stock: 5000 })
    const r = await w.call('POST', '/invoices', {
      type: 'cash_sale', direction: 'outgoing', issueDate: '2026-11-02', currency: 'EUR',
      lines: [{ productId: String(w.product._id), warehouseId: String(w.warehouse._id), description: 'Винт', quantity: 1000, unit: 'бр.', unitPrice: 0.0533, taxRate: 20 }],
      subtotal: 53.3, taxTotal: 10.66, total: 63.96, paymentMethod: 'card', receipt: 'fiscal',
    })

    expect(r.status).toBe(200)
    const [printed] = onDevice(w, 'fiscal')
    exact(printed, 63.96, 'card')
    expect(printed.sales.map((s: any) => [s.text, s.quantity, s.amount])).toEqual([['Винт', 1, 63.96]])
    expect(printed.texts).toEqual(['1000 x 0.06396'])
    expect((await docOf(String(r.json.invoice?.id ?? r.json.invoice?._id))).register.printsArticles).toBe(true)
  })

  it('a line a device would refuse, a discount of all of it, does not stop the rest: what was paid for prints, and the gift is left off', async () => {
    const w = await tillWorld(app, { stock: 500 })
    const other = await createTestProduct(w.oid, { name: 'Подарък', sellingPrice: 5, purchasePrice: 3, taxRate: 20, unit: 'бр.' } as any)
    await createTestStockLevel(w.oid, other._id, w.warehouse._id, { quantity: 10, availableQuantity: 10, avgCost: 3 } as any)
    const { body, total } = saleOf(w, [{ quantity: 1, unitPrice: 10 }, { productId: String(other._id), name: 'Подарък', quantity: 1, unitPrice: 5, discount: 100 }], 'cash')

    const r = await sell(w, body)

    expect(r.status).toBe(200)
    expect(r.json.transaction.fiscal.state).toBe('printed')
    const [printed] = onDevice(w, 'fiscal')
    exact(printed, total, 'cash')
    expect(printed.sales.map((s: any) => [s.text, s.quantity, s.amount])).toEqual([['Винт DIN 7504', 1, 12]])
    expect(printed.texts).toEqual([])
  })

  it('the text slip is the document\'s own figures, as it always was: no device adds anything up', async () => {
    const w = await tillWorld(app, { stock: 5000 })
    w.sim!.unfiscalizedUnit = true
    const { body } = saleOf(w, [{ quantity: 1000, unitPrice: 0.0533 }], 'cash')

    const r = await sell(w, body)

    expect(r.json.transaction.fiscal).toMatchObject({ state: 'printed', mode: 'text' })
    const slip = w.sim!.nonFiscalLines
    expect(slip.some(l => l.includes('Винт DIN 7504'))).toBe(true)
    expect(slip.some(l => /1000x0\.0533/.test(l) && /53\.30 EUR/.test(l))).toBe(true)
    expect(slip.some(l => /^TOTAL:\s+63\.96 EUR$/.test(l))).toBe(true)
    expect(slip.some(l => /^CASH:\s+63\.96 EUR$/.test(l))).toBe(true)
    expect(slip.some(l => /CHANGE/.test(l))).toBe(false)
  })
})
