import { afterAll, beforeAll, expect, it } from 'bun:test'
import { analyzeDocFilesBatch, commitDocFile } from 'services/biz/files/doc-pipeline.service'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { next, supplier, world, type World } from '../helpers/import-papers'
import { bookedFromPaper } from 'services/biz/doc-import/hand-delivery'
import { moved, note, stored, version } from '../helpers/import-shop'
import { DocFile, StockMovement } from 'db/models'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * #1713, #1714: what the shops do every day with their deliveries in Files is asked nothing that it was not asked before:
 * a question that comes too often is pressed away. Each shape with a supplier on file, with one that is not, and with none
 * read, and what of it a person is asked: by the review, by the import, by the plan of a changed version.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

const WHO = [['on file', 'ТЕСТ СЕНТЕР ЕООД'], ['not on file', 'ТЕСТ НЕПОЗНАТ ООД'], ['not read', '']] as const
const TIMES = 4
const ASKED_ONE_NUMBER = 8
type Asked = { review: number; import: number; plan: number }

/** One paper through Files: read, and booked unless it is here; or its new version, reconciled. */
async function through(w: World, id: string, asked: Asked, changed = false) {
  await analyzeDocFilesBatch(w.orgId, w.uid, [id])
  const row: any = await DocFile.findById(id).lean()
  if (/Unsure|Alike/.test(warningKey(`${row.analysis?.duplicate?.reason} (x)`)?.key ?? '')) asked.review++
  if (changed) {
    const p: any = await reconcileDocFile(w.orgId, w.uid, id)
    asked.plan += (p.others ?? []).length
    const done: any = await reconcileDocFile(w.orgId, w.uid, id, { execute: true })
    expect(done.executed).toBe(true)
    return
  }
  const r: any = await commitDocFile(w.orgId, w.uid, id)
  if (r.code === 'import_supplier_unsure') asked.import++
  return r
}
const paper = async (w: World, n: string, from: string, quantity: number) => {
  const id = await stored(w, [['Болт', quantity, 2]], n)
  await DocFile.updateOne({ _id: id }, { $set: { extractedText: note([['Болт', quantity, 2]], n, from) } })
  return id
}
const again = async (id: string, n: string, from: string, quantity: number, v = 2) => {
  await version(id, v, [['Болт', quantity, 2]], n)
  await DocFile.updateOne({ _id: id }, { $set: { extractedText: note([['Болт', quantity, 2]], n, from) } })
}

const SHAPES: Record<string, (w: World, n: string, from: string, asked: Asked) => Promise<number>> = {
  'a first delivery': async (w, n, from, asked) => { await through(w, await paper(w, n, from, 10), asked); return 10 },
  'the same paper twice': async (w, n, from, asked) => {
    const id = await paper(w, n, from, 10)
    await through(w, id, asked); await again(id, n, from, 10); await through(w, id, asked)
    return 10
  },
  'a corrected scan of an unmoved booking': async (w, n, from, asked) => {
    const id = await paper(w, n, from, 10)
    await through(w, id, asked); await again(id, n, from, 12); await through(w, id, asked, true)
    await again(id, n, from, 15, 3); await through(w, id, asked, true)
    return 15
  },
  'a delivery in two papers': async (w, n, from, asked) => {
    await through(w, await paper(w, n, from, 10), asked); await through(w, await paper(w, String(Number(n) + 5000), from, 6), asked)
    return 16
  },
}

for (const [shape, run] of Object.entries(SHAPES)) {
  it(`${shape}: never asked`, async () => {
    const w = await world(), asked: Asked = { review: 0, import: 0, plan: 0 }
    await supplier(w, WHO[0][1], '555555551')
    let expected = 100
    for (const [, from] of WHO) for (let i = 0; i < TIMES; i++) expected += await run(w, String(3000770000 + Number(next())), from, asked)
    console.log(`asked, ${shape}: ${JSON.stringify(asked)} of ${WHO.length * TIMES}`)
    expect([asked, await w.level()]).toEqual([{ review: 0, import: 0, plan: 0 }, [expected, 2]])
  })
}

it('two papers that print one number: the second is here already, or asked about where no supplier was read, as before', async () => {
  const w = await world(), asked: Asked = { review: 0, import: 0, plan: 0 }
  await supplier(w, WHO[0][1], '555555551')
  for (const [, from] of WHO) for (let i = 0; i < TIMES; i++) {
    const n = String(3000790000 + Number(next())), second = await paper(w, `${Number(n) + 5000}`, from, 6)
    await DocFile.updateOne({ _id: second }, { $set: { extractedText: note([['Болт', 6, 2]], n, from) } })
    await through(w, await paper(w, n, from, 10), asked)
    expect((await through(w, second, asked)).ok).toBe(false)
  }
  console.log(`asked, two papers that print one number: ${JSON.stringify(asked)} of ${WHO.length * TIMES}`)
  expect([asked, await w.level()]).toEqual([{ review: ASKED_ONE_NUMBER, import: ASKED_ONE_NUMBER, plan: 0 }, [100 + WHO.length * TIMES * 10, 2]])
})

it('a number two suppliers share: never asked where both are on file, and where one is not, as before', async () => {
  const w = await world()
  await supplier(w, WHO[0][1], '555555551')
  await supplier(w, 'ТЕСТ ДРУГ ЕАД', '444444447')
  let asked: Asked = { review: 0, import: 0, plan: 0 }
  for (let i = 0; i < TIMES; i++) {
    // The second one's file has the same name: it is a new version in the first one's row.
    const n = String(3000780000 + Number(next())), id = await paper(w, n, WHO[0][1], 10)
    await through(w, id, asked)
    await again(id, n, 'ТЕСТ ДРУГ ЕАД', 6)
    expect((await through(w, id, asked)).ok).toBe(true)
    // And the second one corrected: the first one's goods stay out of it.
    await again(id, n, 'ТЕСТ ДРУГ ЕАД', 8, 3)
    await through(w, id, asked, true)
  }
  console.log(`asked, a number two suppliers share: ${JSON.stringify(asked)} of ${TIMES}`)
  expect([asked, await w.level()]).toEqual([{ review: 0, import: 0, plan: 0 }, [100 + TIMES * 18, 2]])
  asked = { review: 0, import: 0, plan: 0 }
  for (let i = 0; i < TIMES; i++) {
    const n = String(3000780000 + Number(next())), id = await paper(w, n, WHO[0][1], 10)
    await through(w, id, asked)
    await again(id, n, WHO[1][1], 6)
    await through(w, id, asked)
  }
  console.log(`asked, a number two suppliers share, one not on file: ${JSON.stringify(asked)} of ${TIMES}`)
  expect(asked).toEqual({ review: TIMES, import: TIMES, plan: 0 })
})

/**
 * #1763: about one receipt in six is entered by hand in the live shops, and none of them was a paper of Files. Each here is of
 * the paper's day, goods and quantity, so that the number alone decides: what a person writes beside a number, or instead of one.
 */
const NEXT = (n: string, by: number) => String(Number(n) + by)
const WRITTEN: Array<[string, (n: string) => Record<string, unknown>]> = [
  ['nothing', () => ({})],
  ['the paper before it', n => ({ reference: NEXT(n, 400) })],
  ['the paper after it, in the note', n => ({ notes: `фактура № ${NEXT(n, 401)}/27.08.2026 г.` })],
  ['a longer number', n => ({ reference: `${n}1`, notes: `разписка 1${n}` })],
  ['its order', n => ({ notes: `по поръчка № ${n}` })],
  ['the day', () => ({ reference: '27.08.2026', notes: 'доставка от 27.08.2026, 10 бр' })],
  ['a phone and a sum', () => ({ notes: 'Иван 0888 123 456, платено 1 240,50 лв' })],
  ['two other papers', n => ({ notes: `ф-ри ${NEXT(n, 402)}, ${NEXT(n, 403)}` })],
]
const OWN: Array<[string, (n: string) => Record<string, unknown>]> = [
  ['the reference', n => ({ reference: n })], ['zeros before it', n => ({ reference: `000${n}` })], ['the note', n => ({ notes: `ф-ра ${n} от Иван` })], ['one of a list', n => ({ notes: `ф-ри ${NEXT(n, 402)}, ${n}` })],
]
const receiptOf = (w: World, over: Record<string, unknown>) => ({ type: 'receipt', fromWarehouseId: undefined, toWarehouseId: w.warehouseId, date: new Date('2026-08-27'), ...over })

for (const [what, texts, each] of [['of its own', WRITTEN, 0], ['with the paper’s number', OWN, 1]] as const) {
  it(`a delivery entered by hand ${what}: ${each ? 'asked once, by whichever comes second' : 'never asked, whichever comes second'}`, async () => {
    const w = await world(), asked: Asked = { review: 0, import: 0, plan: 0 }
    await supplier(w, WHO[0][1], '555555551')
    let confirmed = 0, of = 0
    for (const [, from] of WHO) for (const [, text] of texts) {
      of++
      const n = String(3000910000 + 1000 * of)
      await moved(w, 'Болт', 10, receiptOf(w, text(n)), { unitCost: 2, totalCost: 20 })
      await through(w, await paper(w, n, from, 10), asked)
      // And the other way round: the paper is booked, then the receipt is entered.
      const second = String(Number(n) + 500)
      await through(w, await paper(w, second, from, 10), asked)
      const draft: any = await StockMovement.create({ orgId: w.orgId, movementNumber: `SM-E${next()}`, status: 'draft', lines: [{ productId: w.ids['Болт'], quantity: 10, unitCost: 2, totalCost: 20 }], totalAmount: 20, createdBy: w.uid, ...receiptOf(w, text(second)) })
      confirmed += (await bookedFromPaper(w.orgId, draft)).length ? 1 : 0
    }
    console.log(`asked, a delivery entered by hand ${what}: ${JSON.stringify({ ...asked, confirmed })} of ${of} each way`)
    expect([asked, confirmed]).toEqual([{ review: of * each, import: of * each, plan: 0 }, of * each])
  })
}
