import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AuditLog, DocFile, Invoice, StockMovement } from 'db/models'
import { analyzeDocFilesBatch, commitDocFile, storedAnalyses } from 'services/biz/files/doc-pipeline.service'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { next, supplier, world, type World } from '../helpers/import-papers'
import { moved, note, stored } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * FR-20.133, #1763: a delivery somebody entered in Movements by hand, and its paper in Files. Whichever comes second is asked
 * about before it is booked, and the question names the other one.
 */
beforeAll(setupTestDB)
afterAll(teardownTestDB)

const number = () => String(3000810000 + Number(next()))
const PAPER = 'ТЕСТ СЕНТЕР ЕООД', DAY = new Date('2026-08-27')
/** A receipt entered by hand, booked, of the day of the paper (`note`). */
const byHand = async (w: World, over: Record<string, unknown>, quantity = 10, unitCost = 2) =>
  String((await moved(w, 'Болт', quantity, { type: 'receipt', fromWarehouseId: undefined, toWarehouseId: w.warehouseId, date: DAY, ...over }, { unitCost, totalCost: quantity * unitCost }) as any).id)
const scan = async (w: World, n: string, quantity = 10, from = PAPER) => {
  const id = await stored(w, [['Болт', quantity, 2]], n)
  await DocFile.updateOne({ _id: id }, { $set: { extractedText: note([['Болт', quantity, 2]], n, from) } })
  await analyzeDocFilesBatch(w.orgId, w.uid, [id])
  return id
}
const question = (r: any) => [r.ok, r.code, warningKey(String(r.error))?.key]
const ASKED = [false, 'import_supplier_unsure', 'handAlike'], ASKED_DIFFERS = [...ASKED.slice(0, 2), 'handUnsure']

describe('a delivery entered by hand, then scanned', () => {
  it('its number in the reference: asked in the review and at the import, naming the movement, and nothing is booked', async () => {
    const w = await world(), a = await supplier(w, PAPER, '555555551'), n = number()
    const hand = await byHand(w, { reference: n, contactId: a }), before = await w.level()
    const id = await scan(w, n), m: any = await StockMovement.findById(hand).lean()
    const [row]: any = await storedAnalyses(w.orgId, { docFileIds: [id] })
    expect([row.recommended, row.warnings.some((x: string) => x.includes(m.movementNumber))]).toEqual([false, true])
    const r: any = await commitDocFile(w.orgId, w.uid, id)
    expect([question(r), r.number, await w.level()]).toEqual([ASKED, m.movementNumber, before])
    expect((await DocFile.findById(id).lean() as any).status).toBe('analyzed')
  })

  it('its number in words in the note, by nobody, and other goods: asked too', async () => {
    const w = await world(), n = number()
    await byHand(w, { notes: `Доставка по фактура № ${n}/27.08.2026 г., получена от Иван` }, 7)
    expect(question(await commitDocFile(w.orgId, w.uid, await scan(w, n)))).toEqual(ASKED_DIFFERS)
  })
})
