import { describe, it, expect, afterAll } from 'bun:test'
import { Vue, settle, memoryStorage } from '../helpers/vue-harness'

// The API modules read the org from the app store, which reads the browser's storage as it loads.
const storage = memoryStorage()
afterAll(() => storage.restore())
const { useLineStock } = await import('../../../web/src/modules/inventory/composables/useLineStock')

/**
 * #1833: the movement form's „Наличност" asks for the stock of all its lines in one request, where each line sent one.
 * What a line shows, and what a pick fills in, is what its own request gave it; and an answer overtaken by a newer
 * question (another warehouse, another article) writes nothing.
 */

type Level = { productId: string; quantity: number; availableQuantity?: number; avgCost?: number }
interface Ask { ids: string[]; warehouseId: string; answer: (levels: Level[]) => Promise<void>; fail: () => Promise<void> }

const line = (productId = '', more: Record<string, unknown> = {}) => ({ productId, quantity: 0, unitCost: 1, stockQty: null as number | null, ...more })

function setup(start: ReturnType<typeof line>[], more: { warehouse?: string | null; arriving?: boolean; adjustsInto?: boolean } = {}) {
  const lines = Vue.reactive(start) as ReturnType<typeof line>[]
  const world = { warehouse: more.warehouse === undefined ? 'w1' : more.warehouse, arriving: !!more.arriving, adjustsInto: !!more.adjustsInto }
  const asks: Ask[] = []
  const stock = useLineStock({
    warehouseId: () => world.warehouse,
    arriving: () => world.arriving,
    adjustsInto: () => world.adjustsInto,
    read: (ids: string[], warehouseId: string) => new Promise<Level[]>((resolve, reject) => {
      asks.push({
        ids, warehouseId,
        answer: async (levels) => { resolve(levels); await settle() },
        fail: async () => { reject(new Error('down')); await settle() },
      })
    }),
  })
  return { lines, world, asks, readStock: stock.readStock, costGiven: stock.costGiven }
}
const shown = (lines: { stockQty: number | null }[]) => lines.map(l => l.stockQty)

describe('the stock of a form\'s lines (#1833)', () => {
  it('a hundred lines are one request, each article once', async () => {
    const { lines, asks, readStock } = setup([...Array.from({ length: 100 }, (_, i) => line(`p${i % 60}`)), line()])
    const done = readStock(lines)
    expect(asks.map(a => [a.ids.length, a.warehouseId])).toEqual([[60, 'w1']])
    await asks[0].answer(Array.from({ length: 60 }, (_, i) => ({ productId: `p${i}`, quantity: i + 5, availableQuantity: i })))
    await done
    // The same article on two lines shows the same figure; the blank line shows none.
    expect(shown(lines)).toEqual([...Array.from({ length: 100 }, (_, i) => i % 60), null])
  })

  it('past two hundred articles the request goes in pieces, and the lines are filled together', async () => {
    const { lines, asks, readStock } = setup(Array.from({ length: 450 }, (_, i) => line(`p${i}`)))
    void readStock(lines)
    expect(asks.map(a => a.ids.length)).toEqual([200, 200, 50])
    const of = (a: Ask) => a.ids.map(id => ({ productId: id, quantity: 7, availableQuantity: 7 }))
    await asks[1].answer(of(asks[1]))
    await asks[0].answer(of(asks[0]))
    expect(shown(lines).every(q => q === null)).toBe(true)
    await asks[2].answer(of(asks[2]))
    expect(shown(lines).every(q => q === 7)).toBe(true)
  })

  it('shows what is available, else what is there, rounded as every screen rounds a level; 0 with no level', async () => {
    const { lines, asks, readStock } = setup([line('held'), line('plain'), line('crumb'), line('none'), line('minus')])
    void readStock(lines)
    await asks[0].answer([
      { productId: 'held', quantity: 10, availableQuantity: 4 }, { productId: 'plain', quantity: 6 },
      { productId: 'crumb', quantity: 1, availableQuantity: 40.74000000000001 }, { productId: 'minus', quantity: -3, availableQuantity: -3 },
    ])
    expect(shown(lines)).toEqual([4, 6, 40.74, 0, -3])
  })

  it('a piece that fails leaves its own lines without a figure, and the others with theirs', async () => {
    const { lines, asks, readStock } = setup(Array.from({ length: 201 }, (_, i) => line(`p${i}`, { stockQty: 99 })))
    void readStock(lines)
    await asks[0].fail()
    await asks[1].answer([{ productId: 'p200', quantity: 3, availableQuantity: 3 }])
    expect(shown(lines)).toEqual([...Array.from({ length: 200 }, () => null), 3])
  })

  it('no warehouse, no request, and no figure', async () => {
    const { lines, asks, readStock } = setup([line('a', { stockQty: 5 })], { warehouse: null })
    await readStock(lines)
    expect([asks.length, lines[0].stockQty]).toEqual([0, null])
  })
})

describe('a late answer never writes over a newer one', () => {
  it('another warehouse meanwhile: the first warehouse\'s answer, arriving last, is dropped', async () => {
    const { lines, world, asks, readStock } = setup([line('a'), line('b')])
    void readStock(lines)
    world.warehouse = 'w2'
    void readStock(lines)
    expect(asks.map(a => a.warehouseId)).toEqual(['w1', 'w2'])
    await asks[1].answer([{ productId: 'a', quantity: 20, availableQuantity: 20 }])
    expect(shown(lines)).toEqual([20, 0])
    await asks[0].answer([{ productId: 'a', quantity: 1, availableQuantity: 1 }, { productId: 'b', quantity: 1, availableQuantity: 1 }])
    expect(shown(lines)).toEqual([20, 0])
  })

  it('the figures of the warehouse left behind go at once, not when the new ones arrive', async () => {
    const { lines, world, asks, readStock } = setup([line('a')])
    void readStock(lines)
    await asks[0].answer([{ productId: 'a', quantity: 1, availableQuantity: 1 }])
    world.warehouse = 'w2'
    void readStock(lines)
    expect(shown(lines)).toEqual([null])
  })

  it('a warehouse chosen and taken back: the first answer is of the right warehouse, and still not the newest', async () => {
    const { lines, world, asks, readStock } = setup([line('a')])
    void readStock(lines)
    world.warehouse = 'w2'
    void readStock(lines)
    world.warehouse = 'w1'
    void readStock(lines)
    await asks[2].answer([{ productId: 'a', quantity: 8, availableQuantity: 8 }])
    await asks[0].answer([{ productId: 'a', quantity: 9, availableQuantity: 9 }])
    await asks[1].fail()
    expect(shown(lines)).toEqual([8])
  })

  it('the warehouse was changed and the new question is not asked yet: the old answer writes nothing', async () => {
    const { lines, world, asks, readStock } = setup([line('a')])
    void readStock(lines)
    world.warehouse = 'w2'
    await asks[0].answer([{ productId: 'a', quantity: 1, availableQuantity: 1 }])
    expect(shown(lines)).toEqual([null])
  })

  it('a line given another article, or none, meanwhile keeps out of the first one\'s answer; the others take theirs', async () => {
    const { lines, asks, readStock } = setup([line('a'), line('b'), line('c')])
    void readStock(lines)
    lines[0].productId = 'z'
    void readStock([lines[0]])
    lines[1].productId = ''
    await asks[1].answer([{ productId: 'z', quantity: 50, availableQuantity: 50 }])
    await asks[0].answer(['a', 'b', 'c'].map(productId => ({ productId, quantity: 2, availableQuantity: 2 })))
    expect(shown(lines)).toEqual([50, null, 2])
  })
})

describe('what a pick fills in from the level', () => {
  const level = [{ productId: 'a', quantity: 12, availableQuantity: 9, avgCost: 3.5 }]

  it('goods that leave: an empty line starts at what is on hand, at its average cost; a typed quantity stays', async () => {
    const { lines, asks, readStock } = setup([line('a'), line('a', { quantity: 2 })])
    void readStock(lines, { prefill: true })
    await asks[0].answer(level)
    expect(lines.map(l => [l.quantity, l.unitCost])).toEqual([[9, 3.5], [2, 1]])
  })

  it('a role that sees no costs gets none: the line keeps its own', async () => {
    const { lines, asks, readStock } = setup([line('a')])
    void readStock(lines, { prefill: true })
    await asks[0].answer([{ productId: 'a', quantity: 12, availableQuantity: 9 }])
    expect([lines[0].quantity, lines[0].unitCost]).toEqual([9, 1])
  })

  it('goods that arrive: neither quantity nor cost; an adjustment: the cost alone', async () => {
    const arriving = setup([line('a')], { arriving: true })
    void arriving.readStock(arriving.lines, { prefill: true })
    await arriving.asks[0].answer(level)
    expect([arriving.lines[0].quantity, arriving.lines[0].unitCost, arriving.lines[0].stockQty]).toEqual([0, 1, 9])
    const adjusts = setup([line('a')], { adjustsInto: true })
    void adjusts.readStock(adjusts.lines, { prefill: true })
    await adjusts.asks[0].answer(level)
    expect([adjusts.lines[0].quantity, adjusts.lines[0].unitCost]).toEqual([0, 3.5])
  })

  it('no level: 0 on hand and nothing filled in', async () => {
    const { lines, asks, readStock } = setup([line('a')])
    void readStock(lines, { prefill: true })
    await asks[0].answer([])
    expect([lines[0].quantity, lines[0].unitCost, lines[0].stockQty]).toEqual([0, 1, 0])
  })

  it('a refresh fills in nothing', async () => {
    const { lines, asks, readStock } = setup([line('a')])
    void readStock(lines)
    await asks[0].answer(level)
    expect([lines[0].quantity, lines[0].unitCost, lines[0].stockQty]).toEqual([0, 1, 9])
  })

  it('a pick overtaken by another warehouse is filled from that one, and once', async () => {
    const { lines, world, asks, readStock } = setup([line('a')])
    void readStock(lines, { prefill: true })
    world.warehouse = 'w2'
    void readStock(lines)
    await asks[0].answer(level)
    expect(lines[0].quantity).toBe(0)
    await asks[1].answer([{ productId: 'a', quantity: 70, availableQuantity: 70, avgCost: 8 }])
    expect([lines[0].quantity, lines[0].unitCost]).toEqual([70, 8])
    // Emptied by the person, then the warehouse changed again: a refresh, which fills in nothing.
    lines[0].quantity = 0
    world.warehouse = 'w1'
    void readStock(lines)
    await asks[2].answer(level)
    expect([lines[0].quantity, lines[0].stockQty]).toEqual([0, 9])
  })
})

describe('a cost typed while the level is read (#1892)', () => {
  for (const adjustsInto of [true, false]) {
    it(`stays, ${adjustsInto ? 'on an adjustment' : 'and the quantity on hand is still filled in'}`, async () => {
      const { lines, asks, readStock, costGiven } = setup([line('p1')], { adjustsInto })
      const done = readStock(lines, { prefill: true })
      lines[0].unitCost = 7
      costGiven(lines[0])
      await asks[0].answer([{ productId: 'p1', quantity: 5, avgCost: 3 }])
      await done
      expect(lines[0]).toMatchObject({ unitCost: 7, quantity: adjustsInto ? 0 : 5, stockQty: 5 })
      // Another article on the line: its level's cost again.
      const again = readStock(lines, { prefill: true })
      lines[0].quantity = 0
      await asks[1].answer([{ productId: 'p1', quantity: 5, avgCost: 3 }])
      await again
      expect(lines[0].unitCost).toBe(3)
    })
  }
})
