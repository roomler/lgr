import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { forgetRole } from 'services/biz/access/live'
import { revertMovement } from 'services/biz/movement-revert.service'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { AuditLog, InventoryCount, Org, Role, StockLevel, StockMovement } from 'db/models'

/**
 * Owner, 2026-12-08: a booked movement no document holds (a transfer, a correction) is edited in place and booked
 * again under its own number (`movement-edit.service`). The old lines go back at the costs they moved at, as a revert
 * takes them; the new ones are booked as a confirm books them. `movements.edit-booked` is ticked per role.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

let app: Elysia

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(movementController)
}, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))

async function world() {
  const org = await createTestOrg()
  const orgId = String(org._id)
  const admin = await createTestUser(org._id, { role: 'admin' } as any)
  const main = await createTestWarehouse(org._id, { isDefault: true } as any)
  const second = await createTestWarehouse(org._id, { name: 'Втори склад', code: `W2-${Date.now() % 100000}` } as any)
  const third = await createTestWarehouse(org._id, { name: 'Трети склад', code: `W3-${Date.now() % 100000}` } as any)
  const elsewhere = await createTestWarehouse(org._id, { name: 'Друга фирма', code: `EX-${Date.now() % 100000}`, isExternal: true } as any)
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)
  const nut = await createTestProduct(org._id, { sku: 'PRD-0002', name: 'Гайка М8', purchasePrice: 2, sellingPrice: 4, taxRate: 20 } as any)

  const tokenOf = (user: any, role: string) => (signer as any).decorator.jwt.sign({
    id: String(user._id), orgId, role, email: `${role}@test.com`, username: role,
    firstName: 'Мария', lastName: 'Иванова', permissions: DEFAULT_ROLE_PERMISSIONS[role as 'admin'] ?? [], ownRecordsModules: [],
  })
  const adminToken = await tokenOf(admin, 'admin')

  async function call(method: string, path: string, body?: any, token = adminToken) {
    const res = await app.handle(new Request(`http://localhost/org/${orgId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }

  const idOf = (res: any) => String(res.json.stockMovement._id || res.json.stockMovement.id)
  const line = (product: any, quantity: number, unitCost = 5) => ({ productId: String(product._id), quantity, unitCost, totalCost: quantity * unitCost })
  /** A movement made and booked through the API, as the form makes it. */
  async function booked(type: string, sides: Record<string, unknown>, lines: any[], extra: Record<string, unknown> = {}) {
    const made = await call('POST', '/warehouse/movement', { type, date: '2026-12-08', ...sides, lines, totalAmount: 0 })
    expect(made.status).toBe(200)
    const id = idOf(made)
    const confirmed = await call('POST', `/warehouse/movement/${id}/confirm`, extra)
    expect(confirmed.status).toBe(200)
    return id
  }
  const level = async (warehouse: any = main, product: any = bolt) =>
    (await StockLevel.findOne({ orgId, productId: product._id, warehouseId: warehouse._id }).lean().exec()) as any
  const qty = async (warehouse: any = main, product: any = bolt) => Number((await level(warehouse, product))?.quantity ?? 0)
  const movement = async (id: string) => (await StockMovement.findById(id).lean().exec()) as any
  /** What the page sends: every field the form shows, and the revision it loaded. */
  const edit = (id: string, body: Record<string, unknown>, token?: string) => call('PUT', `/warehouse/movement/${id}`, body, token)
  const into = { toWarehouseId: String(main._id) }
  /** 10 on the shelf at 5 each. */
  const stocked = () => booked('receipt', into, [line(bolt, 10, 5)])

  return { org, orgId, admin, main, second, third, elsewhere, bolt, nut, tokenOf, call, line, booked, level, qty, movement, edit, into, stocked }
}

async function auditRow(filter: Record<string, unknown>): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const row = await AuditLog.findOne(filter).lean().exec()
    if (row) return row
    await Bun.sleep(20)
  }
  return null
}

describe('editing a booked movement (owner, 2026-12-08)', () => {
  it('the case that asked for it: a transfer out to an external warehouse corrected, under its own number', async () => {
    const w = await world()
    await w.stocked()
    const sent = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.elsewhere._id) }, [w.line(w.bolt, 4)])
    expect(await w.qty()).toBe(6)
    const before = await w.movement(sent)

    const res = await w.edit(sent, {
      fromWarehouseId: String(w.main._id), toWarehouseId: String(w.elsewhere._id), lines: [w.line(w.bolt, 3)], revision: 0,
    })
    expect(res.status).toBe(200)
    // One went back: the external warehouse holds nothing of ours either way.
    expect(await w.level()).toMatchObject({ quantity: 7, avgCost: 5 })
    expect(await w.level(w.elsewhere)).toBeNull()

    const after = await w.movement(sent)
    expect(after).toMatchObject({ status: 'completed', movementNumber: before.movementNumber, revision: 1 })
    expect(String(after.externalToWarehouseId)).toBe(String(w.elsewhere._id))
    expect(after.toWarehouseId ?? null).toBeNull()
    expect(after.lines).toHaveLength(1)
    expect(after.lines[0]).toMatchObject({ quantity: 3, resolvedUnitCost: 5 })
    expect(String(after.editedBy)).toBe(String(w.admin._id))
    // No mirror document: the movement says what moved.
    expect(await StockMovement.countDocuments({ orgId: w.orgId })).toBe(2)

    const audit = await auditRow({ orgId: w.org._id, entityId: new mongoose.Types.ObjectId(sent), action: 'update' })
    expect(audit).toMatchObject({ module: 'warehouse', entityType: 'stock_movement', entityName: before.movementNumber })
    expect(audit.changes.map(({ field, oldValue, newValue }: any) => ({ field, oldValue, newValue })))
      .toEqual([{ field: 'lines', oldValue: 'PRD-0001 4 @ 5', newValue: 'PRD-0001 3 @ 5' }])
  })

  it('a transfer between our warehouses: the goods go back where they were and move where it now says', async () => {
    const w = await world()
    await w.stocked()
    const moved = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, [w.line(w.bolt, 4)])

    const res = await w.edit(moved, { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.third._id), lines: [w.line(w.bolt, 2)], revision: 0 })
    expect(res.status).toBe(200)
    expect([await w.qty(), await w.qty(w.second), await w.qty(w.third)]).toEqual([8, 0, 2])
    expect(await w.level(w.third)).toMatchObject({ avgCost: 5 })
    expect(String((await w.movement(moved)).toWarehouseId)).toBe(String(w.third._id))
  })

  it('a correction booked at the wrong cost, corrected: the average goes where it would have been', async () => {
    const w = await world()
    await w.stocked()
    const wrong = await w.booked('adjustment', w.into, [w.line(w.bolt, 10, 0)])
    expect(await w.level()).toMatchObject({ quantity: 20, avgCost: 2.5 })

    expect((await w.edit(wrong, { lines: [w.line(w.bolt, 10, 5)], revision: 0 })).status).toBe(200)
    expect(await w.level()).toMatchObject({ quantity: 20, avgCost: 5 })
  })

  // #1254: a quantity keeps eight decimals, so a change in the eighth is an edit, booked as one. Compared at four, as
  // until then, it was no change: the movement would have said one figure and the shelf held another.
  it('a quantity edited in its eighth decimal is booked again: the level moves by it, to the eighth place', async () => {
    const w = await world()
    const fix = await w.booked('adjustment', w.into, [w.line(w.bolt, 2.12345678, 5)])
    expect(await w.qty()).toBe(2.12345678)

    expect((await w.edit(fix, { lines: [w.line(w.bolt, 2.12345679, 5)], revision: 0 })).status).toBe(200)
    expect(await w.qty()).toBe(2.12345679)
    expect(await w.movement(fix)).toMatchObject({ revision: 1, lines: [expect.objectContaining({ quantity: 2.12345679 })] })
    const audit = await auditRow({ orgId: w.org._id, entityId: new mongoose.Types.ObjectId(fix), action: 'update' })
    expect(audit.changes.map(({ field, oldValue, newValue }: any) => ({ field, oldValue, newValue })))
      .toEqual([{ field: 'lines', oldValue: 'PRD-0001 2.12345678 @ 5', newValue: 'PRD-0001 2.12345679 @ 5' }])
  })

  it('a correction\'s inventory count says what the correction now says', async () => {
    const w = await world()
    await w.stocked()
    const fix = await w.booked('adjustment', w.into, [w.line(w.bolt, 3, 5)], { createCount: true })
    const countOf = async () => (await InventoryCount.findOne({ adjustmentMovementId: fix }).lean().exec()) as any
    expect((await countOf()).lines).toMatchObject([{ systemQuantity: 10, countedQuantity: 13, variance: 3 }])

    expect((await w.edit(fix, { lines: [w.line(w.bolt, 1, 5), w.line(w.nut, 2, 2)], revision: 0 })).status).toBe(200)
    expect([await w.qty(), await w.qty(w.main, w.nut)]).toEqual([11, 2])
    const count = await countOf()
    expect(count.status).toBe('completed')
    expect(count.lines).toHaveLength(2)
    expect(count.lines[0]).toMatchObject({ systemQuantity: 10, countedQuantity: 11, variance: 1, varianceCost: 5 })
    expect(String(count.lines[1].productId)).toBe(String(w.nut._id))
    expect(count.lines[1]).toMatchObject({ systemQuantity: 0, countedQuantity: 2, variance: 2, varianceCost: 4 })

    // Its warehouse stays: the count says that warehouse was counted.
    const moved = await w.edit(fix, { toWarehouseId: String(w.second._id), lines: [w.line(w.bolt, 1, 5)], revision: 1 })
    expect([moved.status, moved.json?.code]).toEqual([422, 'edit_count_warehouse'])
  })

  it('a count the correction was made from keeps every article it counted', async () => {
    const w = await world()
    await w.stocked()
    await w.booked('receipt', w.into, [w.line(w.nut, 5, 2)])
    // Counted first (bolts 12, nuts 5: no difference), completed into a correction of the difference.
    const count = await InventoryCount.create({
      orgId: w.org._id, countNumber: 'IC-2026-00001', warehouseId: w.main._id, date: new Date('2026-12-08'), status: 'completed', type: 'full',
      createdBy: w.admin._id, completedAt: new Date(),
      lines: [
        { productId: w.bolt._id, systemQuantity: 10, countedQuantity: 12, variance: 2, varianceCost: 10 },
        { productId: w.nut._id, systemQuantity: 5, countedQuantity: 5, variance: 0, varianceCost: 0 },
      ],
    } as any)
    const fix = await w.booked('adjustment', w.into, [w.line(w.bolt, 2, 5)])
    await StockMovement.updateOne({ _id: fix }, { $set: { inventoryCountId: count._id } }).exec()
    await InventoryCount.updateOne({ _id: count._id }, { $set: { adjustmentMovementId: fix } }).exec()

    // The bolts were right after all; one nut was missing.
    expect((await w.edit(fix, { lines: [w.line(w.nut, -1, 2)], revision: 0 })).status).toBe(200)
    expect([await w.qty(), await w.qty(w.main, w.nut)]).toEqual([10, 4])
    const lines = ((await InventoryCount.findById(count._id).lean().exec()) as any).lines
    expect(lines.map((l: any) => [String(l.productId), l.systemQuantity, l.countedQuantity, l.variance, l.varianceCost])).toEqual([
      [String(w.bolt._id), 10, 10, 0, 0],
      [String(w.nut._id), 5, 4, -1, -2],
    ])
  })

  it('a change of date or notes books nothing again', async () => {
    const w = await world()
    await w.stocked()
    const moved = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, [w.line(w.bolt, 4)])
    const levelsBefore = await StockLevel.find({ orgId: w.orgId }).sort({ _id: 1 }).lean().exec()
    const linesBefore = (await w.movement(moved)).lines

    const res = await w.edit(moved, {
      date: '2026-12-01', notes: 'сверено', fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id), lines: [w.line(w.bolt, 4)], revision: 0,
    })
    expect(res.status).toBe(200)
    const after = await w.movement(moved)
    expect(after).toMatchObject({ notes: 'сверено', revision: 1 })
    expect(new Date(after.date).toISOString().slice(0, 10)).toBe('2026-12-01')
    expect(after.lines).toEqual(linesBefore)
    const levelsAfter = await StockLevel.find({ orgId: w.orgId }).sort({ _id: 1 }).lean().exec()
    expect(levelsAfter.map((l: any) => [l.quantity, l.avgCost])).toEqual(levelsBefore.map((l: any) => [l.quantity, l.avgCost]))
  })

  it('a save from the page changes nothing it did not change: batches stay, costs rounded on screen are no change', async () => {
    const w = await world()
    await w.stocked()
    // A cost finer than the field's eight decimals (an import's), which the form shows rounded.
    const moved = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, [w.line(w.bolt, 4, 5.1234567891)])
    await StockMovement.updateOne({ _id: moved }, { $set: { 'lines.0.batchNumber': 'B-7' } }).exec()
    const linesBefore = (await w.movement(moved)).lines
    const levelsBefore = await StockLevel.find({ orgId: w.orgId }).sort({ _id: 1 }).lean().exec()

    // What the form sends: every line, no batch, the cost as it shows it.
    const res = await w.edit(moved, {
      notes: 'проверено', fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id), lines: [w.line(w.bolt, 4, 5.12345679)], revision: 0,
    })
    expect(res.status).toBe(200)
    expect((await w.movement(moved)).lines).toEqual(linesBefore)
    const levelsAfter = await StockLevel.find({ orgId: w.orgId }).sort({ _id: 1 }).lean().exec()
    expect(levelsAfter.map((l: any) => [l.quantity, l.avgCost])).toEqual(levelsBefore.map((l: any) => [l.quantity, l.avgCost]))

    // A real change books again, and the batch goes with the line.
    expect((await w.edit(moved, { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id), lines: [w.line(w.bolt, 3, 5)], revision: 1 })).status).toBe(200)
    expect((await w.movement(moved)).lines[0]).toMatchObject({ quantity: 3, batchNumber: 'B-7' })
    expect([await w.qty(), await w.qty(w.second)]).toEqual([7, 3])
  })

  it('never takes a level below zero: nothing changes, unless the organization allows negative stock', async () => {
    const w = await world()
    await w.stocked()
    const moved = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, [w.line(w.bolt, 4)])
    await w.booked('dispatch', { fromWarehouseId: String(w.second._id) }, [w.line(w.bolt, 3, 10)]) // 1 left there

    const body = { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id), lines: [w.line(w.bolt, 1)], revision: 0 }
    const res = await w.edit(moved, body)
    expect(res.status).toBe(422)
    expect(res.json).toMatchObject({ code: 'edit_short_stock', sku: 'PRD-0001', available: '1', needed: '3' })
    expect([await w.qty(), await w.qty(w.second)]).toEqual([6, 1])
    expect((await w.movement(moved)).revision).toBeUndefined()

    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.allowNegativeStock': true } }).exec()
    expect((await w.edit(moved, body)).status).toBe(200)
    expect([await w.qty(), await w.qty(w.second)]).toEqual([9, -2])
  })

  it('refuses what is not to be edited here, saying why', async () => {
    const w = await world()
    await w.stocked()
    const one = () => w.booked('adjustment', w.into, [w.line(w.bolt, 1, 5)])
    const lines = [w.line(w.bolt, 2, 5)]

    const reverted = await one()
    const reversal = await revertMovement(w.orgId, reverted, String(w.admin._id))
    expect((await w.edit(reverted, { lines })).json?.code).toBe('edit_reverted')
    expect((await w.edit(String(reversal!.reversal.id), { lines })).json?.code).toBe('edit_is_reversal')

    const held = await one()
    await StockMovement.updateOne({ _id: held }, { $set: { invoiceId: new mongoose.Types.ObjectId() } }).exec()
    expect((await w.edit(held, { lines })).json?.code).toBe('edit_referenced')

    const imported = await one()
    await StockMovement.updateOne({ _id: imported }, { $set: { notes: 'stokrazp:0000012345' } }).exec()
    const ofImport = await w.edit(imported, { lines })
    expect([ofImport.status, ofImport.json?.code, ofImport.json?.document]).toEqual([409, 'edit_imported', 'stokrazp:0000012345'])

    const posted = await one()
    await StockMovement.updateOne({ _id: posted }, { $set: { journalEntryId: new mongoose.Types.ObjectId() } }).exec()
    expect((await w.edit(posted, { lines })).json?.code).toBe('edit_posted')

    const stale = await one()
    expect((await w.edit(stale, { lines, revision: 0 })).status).toBe(200)
    const again = await w.edit(stale, { lines: [w.line(w.bolt, 3, 5)], revision: 0 })
    expect([again.status, again.json?.code]).toEqual([409, 'movement_changed'])
    expect((await w.edit(stale, { lines: [], revision: 1 })).json?.code).toBe('edit_no_lines')

    // A draft is edited as a draft: the revision is never written onto it.
    const draft = await w.call('POST', '/warehouse/movement', { type: 'adjustment', date: '2026-12-08', ...w.into, lines, totalAmount: 10 })
    const draftId = String(draft.json.stockMovement._id || draft.json.stockMovement.id)
    expect((await w.edit(draftId, { notes: 'чернова', revision: 7 })).status).toBe(200)
    expect(await w.movement(draftId)).toMatchObject({ status: 'draft', notes: 'чернова' })
    expect((await w.movement(draftId)).revision).toBeUndefined()
  })

  it('belongs to the Administrator, and to a role only when somebody ticks it there; a role that sees no costs keeps them', async () => {
    const w = await world()
    await w.stocked()
    const fix = await w.booked('adjustment', w.into, [w.line(w.bolt, 3, 5)])

    const manager = await createTestUser(w.org._id, { role: 'manager' } as any)
    const asManager = await w.edit(fix, { lines: [w.line(w.bolt, 2, 5)] }, await w.tokenOf(manager, 'manager'))
    expect([asManager.status, asManager.json?.code]).toEqual([403, 'edit_booked_forbidden'])

    const role = await Role.create({ orgId: w.org._id, name: 'Склад', caps: ['movements.view', 'movements.lookup', 'movements.create', 'movements.edit'] })
    const clerk = await createTestUser(w.org._id, { role: 'member', roleId: role._id } as any)
    const clerkToken = await w.tokenOf(clerk, 'member')
    // What the page sends for a role that sees no costs: none.
    const blind = { lines: [{ productId: String(w.bolt._id), quantity: 2, unitCost: 0, totalCost: 0 }], totalAmount: 0, revision: 0 }
    expect((await w.edit(fix, blind, clerkToken)).status).toBe(403)
    await Role.updateOne({ _id: role._id }, { $addToSet: { caps: 'movements.edit-booked' }, $inc: { version: 1 } }).exec()
    forgetRole(role._id)

    const res = await w.edit(fix, blind, clerkToken)
    expect(res.status).toBe(200)
    // The answer carries no cost for it, and the line kept the one it had.
    expect(res.json.stockMovement.lines[0].unitCost).toBeUndefined()
    expect((await w.movement(fix)).lines[0]).toMatchObject({ quantity: 2, unitCost: 5 })
    expect((await w.movement(fix)).totalAmount).toBe(10)
    expect(await w.level()).toMatchObject({ quantity: 12, avgCost: 5 })

    // The tick may be a role's only movement work. Without `movements.create` a role works on transfers only
    // (FR-26.7): it edits a booked transfer, never a booked correction, and never a draft.
    const fixer = await Role.create({ orgId: w.org._id, name: 'Корекции', caps: ['movements.view', 'movements.edit-booked'] })
    const fixerToken = await w.tokenOf(await createTestUser(w.org._id, { role: 'member', roleId: fixer._id } as any), 'member')
    const sides = { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }
    const moved = await w.booked('transfer', sides, [w.line(w.bolt, 2)])
    expect((await w.edit(moved, { ...sides, lines: [w.line(w.bolt, 1)], revision: 0 }, fixerToken)).status).toBe(200)
    expect([await w.qty(), await w.qty(w.second)]).toEqual([11, 1])
    const ofFix = await w.edit(fix, { lines: [w.line(w.bolt, 1, 5)], revision: 1 }, fixerToken)
    expect([ofFix.status, ofFix.json?.code]).toEqual([403, 'transfer_only'])
    const draft = await w.call('POST', '/warehouse/movement', { type: 'adjustment', date: '2026-12-08', ...w.into, lines: [w.line(w.bolt, 1, 5)], totalAmount: 5 })
    const ofDraft = await w.edit(String(draft.json.stockMovement._id || draft.json.stockMovement.id), { notes: 'x' }, fixerToken)
    expect([ofDraft.status, ofDraft.json?.code]).toEqual([403, 'permission_required'])
  })

  it('a revert after an edit takes back what the movement says now', async () => {
    const w = await world()
    await w.stocked()
    const moved = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, [w.line(w.bolt, 4)])
    expect((await w.edit(moved, { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id), lines: [w.line(w.bolt, 2)], revision: 0 })).status).toBe(200)

    expect((await w.call('POST', `/warehouse/movement/${moved}/revert`)).status).toBe(200)
    expect([await w.qty(), await w.qty(w.second)]).toEqual([10, 0])
  })

  it('a revert that read the movement before an edit landed is refused, never booked on the old lines', async () => {
    const w = await world()
    await w.stocked()
    const moved = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, [w.line(w.bolt, 4)])
    // Between the revert's read and its claim, an edit lands (it raises the revision).
    const real = StockMovement.findOneAndUpdate.bind(StockMovement)
    let fired = false
    const spy = spyOn(StockMovement, 'findOneAndUpdate').mockImplementation(((filter: any, ...rest: any[]) => {
      if (!fired && filter && 'reversedBy' in filter && 'revision' in filter) {
        fired = true
        return {
          lean: () => ({
            exec: async () => {
              await mongoose.connection.db!.collection('stockmovements').updateOne({ _id: new mongoose.Types.ObjectId(moved) }, { $set: { revision: 1 } })
              return (real as any)(filter, ...rest).lean().exec()
            },
          }),
        }
      }
      return (real as any)(filter, ...rest)
    }) as any)
    let refused: any
    try {
      await revertMovement(w.orgId, moved, String(w.admin._id))
    } catch (e) {
      refused = e
    } finally {
      spy.mockRestore()
    }
    expect(fired).toBe(true)
    expect(refused?.code).toBe('movement_changed')
    expect([await w.qty(), await w.qty(w.second)]).toEqual([6, 4])
    expect(await StockMovement.countDocuments({ orgId: w.orgId })).toBe(2)
  })
})
