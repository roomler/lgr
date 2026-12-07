import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestAccount, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'
import { movementController } from 'api/src/warehouse/controllers/movement.controller'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { ensureFiscalPeriod } from 'services/biz/accounting.service'
import { forgetRole } from 'services/biz/access/live'
import { reversalShape } from 'services/biz/movement-revert.service'
import { postMovementValuation } from 'services/biz/postings/post-entries'
import { accessRuleFor } from 'config/access'
import { config } from 'config'
import { DEFAULT_ROLE_PERMISSIONS } from 'config/constants'
import { mongoose } from 'db/connection'
import { InventoryCount, Journal, JournalEntry, Org, Role, StockLevel, StockMovement } from 'db/models'

/**
 * Owner, 2026-12-07: a booked movement is reverted by its mirror image, booked at its own costs, so the stock and its
 * average cost go back to what they would be without it (`movement-revert.service`). The case that asked for it: an
 * adjustment meant to reduce the stock was typed as positive quantities into its To warehouse (negatives were refused
 * then), and doubled the stock instead, at a cost of 0 that pulled the average down.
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
  const bolt = await createTestProduct(org._id, { sku: 'PRD-0001', name: 'Болт М8', purchasePrice: 5, sellingPrice: 10, taxRate: 20 } as any)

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
  /** A movement made and booked through the API, as the form makes it. */
  async function booked(type: string, sides: Record<string, unknown>, quantity: number, unitCost = 5, extra: Record<string, unknown> = {}) {
    const made = await call('POST', '/warehouse/movement', {
      type, date: '2026-12-07', ...sides,
      lines: [{ productId: String(bolt._id), quantity, unitCost, totalCost: quantity * unitCost }],
      totalAmount: quantity * unitCost,
    })
    expect(made.status).toBe(200)
    const id = idOf(made)
    const confirmed = await call('POST', `/warehouse/movement/${id}/confirm`, extra)
    expect(confirmed.status).toBe(200)
    return id
  }
  const level = async (warehouse: any = main) =>
    (await StockLevel.findOne({ orgId, productId: bolt._id, warehouseId: warehouse._id }).lean().exec()) as any
  const revert = (id: string, token?: string) => call('POST', `/warehouse/movement/${id}/revert`, undefined, token)
  const into = { toWarehouseId: String(main._id) }
  /** 10 on the shelf at 5 each. */
  const stocked = () => booked('receipt', into, 10, 5)

  return { org, orgId, admin, main, second, bolt, tokenOf, call, booked, level, revert, into, stocked }
}

describe('reverting a booked movement (owner, 2026-12-07)', () => {
  it('the case that asked for it: an adjustment that doubled the stock at cost 0 is taken back, average and all', async () => {
    const w = await world()
    await w.stocked()
    // Meant as "there are 10", booked as 10 more at a cost of 0: 20 on the shelf, the average halved.
    const wrong = await w.booked('adjustment', w.into, 10, 0, { createCount: true })
    expect(await w.level()).toMatchObject({ quantity: 20, avgCost: 2.5 })
    const count: any = await InventoryCount.findOne({ adjustmentMovementId: wrong }).lean().exec()
    expect(count.status).toBe('completed')

    const res = await w.revert(wrong)
    expect(res.status).toBe(200)
    expect(res.json.reverted.id).toBe(wrong)
    expect(res.json.cancelledCountId).toBe(String(count._id))
    expect(await w.level()).toMatchObject({ quantity: 10, avgCost: 5 })

    // The reversal: the same adjustment into the same warehouse, negated, at the cost it moved at.
    const reversal: any = await StockMovement.findById(res.json.stockMovement.id ?? res.json.stockMovement._id).lean().exec()
    expect(reversal).toMatchObject({ type: 'adjustment', status: 'completed', reference: (await StockMovement.findById(wrong).lean().exec() as any).movementNumber })
    expect(String(reversal.toWarehouseId)).toBe(String(w.main._id))
    expect(reversal.fromWarehouseId).toBeUndefined()
    expect(reversal.lines.map((l: any) => [l.quantity, l.unitCost])).toEqual([[-10, 0]])
    expect(String(reversal.reversalOf)).toBe(wrong)
    expect(reversal.contactId).toBeUndefined()

    // The original stays booked, marked; its count is cancelled with it.
    const original: any = await StockMovement.findById(wrong).lean().exec()
    expect(original.status).toBe('completed')
    expect(String(original.reversedBy)).toBe(String(reversal._id))
    expect((await InventoryCount.findById(count._id).lean().exec() as any).status).toBe('cancelled')

    // Each page names the other end, by number.
    const page = await w.call('GET', `/warehouse/movement/${wrong}`)
    expect(page.json.stockMovement.reversedByNumber).toBe(reversal.movementNumber)
    const back = await w.call('GET', `/warehouse/movement/${String(reversal._id)}`)
    expect(back.json.stockMovement.reversalOfNumber).toBe(original.movementNumber)
  })

  it('a goods receipt goes back out at its own cost, and the average it moved goes back', async () => {
    const w = await world()
    await w.stocked()
    const receipt = await w.booked('receipt', w.into, 10, 7)
    expect(await w.level()).toMatchObject({ quantity: 20, avgCost: 6 })

    const res = await w.revert(receipt)
    expect(res.status).toBe(200)
    expect(res.json.stockMovement.type).toBe('return')
    expect(await w.level()).toMatchObject({ quantity: 10, avgCost: 5 })
  })

  it('a transfer goes back the way it came', async () => {
    const w = await world()
    await w.stocked()
    const transfer = await w.booked('transfer', { fromWarehouseId: String(w.main._id), toWarehouseId: String(w.second._id) }, 4, 5)
    expect((await w.level(w.second)).quantity).toBe(4)

    const res = await w.revert(transfer)
    expect(res.status).toBe(200)
    expect((await w.level(w.second)).quantity).toBe(0)
    expect(await w.level()).toMatchObject({ quantity: 10, avgCost: 5 })
  })

  it('goods sold since keep what they were sold at: the value of the shelf is what it would have been', async () => {
    const w = await world()
    await w.stocked() // 10 × 5 = 50
    const wrong = await w.booked('adjustment', w.into, 10, 0) // 20 at 2.5: still 50
    await w.booked('dispatch', { fromWarehouseId: String(w.main._id) }, 5, 10) // 5 left at 2.5 = 12.5: 37.5 remain

    expect((await w.revert(wrong)).status).toBe(200)
    // The 10 at 0 leave and take no value with them: the 5 still there hold the 37.5.
    expect(await w.level()).toMatchObject({ quantity: 5, avgCost: 7.5 })
  })

  it('refuses what is not to be reverted, saying why', async () => {
    const w = await world()
    await w.stocked()
    const wrong = await w.booked('adjustment', w.into, 3, 5)
    const first = await w.revert(wrong)
    expect(first.status).toBe(200)
    const reversalNumber = first.json.stockMovement.movementNumber

    const again = await w.revert(wrong)
    expect([again.status, again.json.code, again.json.reversalNumber]).toEqual([409, 'revert_already_reverted', reversalNumber])
    const ofReversal = await w.revert(String(first.json.stockMovement.id ?? first.json.stockMovement._id))
    expect([ofReversal.status, ofReversal.json.code]).toEqual([409, 'revert_is_reversal'])

    const draft = await w.call('POST', '/warehouse/movement', {
      type: 'receipt', date: '2026-12-07', ...w.into, lines: [{ productId: String(w.bolt._id), quantity: 1, unitCost: 5, totalCost: 5 }], totalAmount: 5,
    })
    const ofDraft = await w.revert(String(draft.json.stockMovement._id || draft.json.stockMovement.id))
    expect([ofDraft.status, ofDraft.json.code]).toEqual([409, 'revert_not_completed'])

    // Another document holds it: undone there, with its document.
    const held = await w.booked('receipt', w.into, 2, 5)
    await StockMovement.updateOne({ _id: held }, { $set: { invoiceId: new mongoose.Types.ObjectId() } }).exec()
    const ofHeld = await w.revert(held)
    expect([ofHeld.status, ofHeld.json.code]).toEqual([409, 'revert_referenced'])

    expect((await w.revert(String(new mongoose.Types.ObjectId()))).status).toBe(404)
  })

  it('never takes away more than a warehouse holds: nothing is booked, and the original is untouched', async () => {
    const w = await world()
    await w.stocked()
    const receipt = await w.booked('receipt', w.into, 5, 5) // 15
    await w.booked('dispatch', { fromWarehouseId: String(w.main._id) }, 12, 10) // 3 left
    const before = await StockMovement.countDocuments({ orgId: w.orgId })

    const res = await w.revert(receipt)
    expect(res.status).toBe(422)
    expect(res.json).toMatchObject({ code: 'revert_short_stock', sku: 'PRD-0001', available: '3', needed: '5' })
    expect((await w.level()).quantity).toBe(3)
    expect(await StockMovement.countDocuments({ orgId: w.orgId })).toBe(before)
    expect((await StockMovement.findById(receipt).lean().exec() as any).reversedBy).toBeUndefined()

    // An organization that allows negative stock takes it below zero.
    await Org.updateOne({ _id: w.org._id }, { $set: { 'settings.inventory.allowNegativeStock': true } }).exec()
    expect((await w.revert(receipt)).status).toBe(200)
    expect((await w.level()).quantity).toBe(-2)
  })

  it('belongs to the Administrator, and to a role only when somebody ticks it there', async () => {
    const w = await world()
    await w.stocked()
    const wrong = await w.booked('adjustment', w.into, 3, 5)
    expect(accessRuleFor('POST', 'warehouse/movement/:id/revert')).toEqual({ anyOf: ['movements.revert'] })

    // A manager has every movement right but this one.
    const manager = await createTestUser(w.org._id, { role: 'manager' } as any)
    const asManager = await w.revert(wrong, await w.tokenOf(manager, 'manager'))
    expect([asManager.status, asManager.json?.code]).toEqual([403, 'permission_required'])

    // A role of the organization's own, then the same role with the tick.
    const role = await Role.create({ orgId: w.org._id, name: 'Склад', caps: ['movements.view', 'movements.lookup', 'movements.create', 'movements.edit'] })
    const clerk = await createTestUser(w.org._id, { role: 'member', roleId: role._id } as any)
    const clerkToken = await w.tokenOf(clerk, 'member')
    expect((await w.revert(wrong, clerkToken)).status).toBe(403)
    await Role.updateOne({ _id: role._id }, { $addToSet: { caps: 'movements.revert' }, $inc: { version: 1 } }).exec()
    forgetRole(role._id)
    expect((await w.revert(wrong, clerkToken)).status).toBe(200)
  })

  it('the books: the reversal posts the original entry swapped, and a movement reverted before its entry gets none', async () => {
    const w = await world()
    const inventory = await createTestAccount(w.org._id, { code: '304', name: 'Стоки', type: 'asset' } as any)
    const cogs = await createTestAccount(w.org._id, { code: '702', name: 'Себестойност', type: 'expense' } as any)
    const journal = await Journal.create({ orgId: w.org._id, name: 'Sales', code: 'S1', type: 'sale' })
    await Org.updateOne({ _id: w.org._id }, {
      $set: {
        'settings.accounting.defaultSaleJournalId': journal._id,
        'settings.inventory.defaultInventoryAccountId': inventory._id,
        'settings.inventory.defaultCOGSAccountId': cogs._id,
      },
    }).exec()
    await ensureFiscalPeriod(w.orgId, new Date())
    await w.stocked()

    const receipt = await w.booked('receipt', w.into, 4, 7)
    const madeId = await postMovementValuation({ orgId: w.orgId, movementId: receipt })
    expect(madeId).toBeTruthy()
    const made: any = await JournalEntry.findById(madeId).lean().exec()
    const sideOf = (je: any) => je.lines.map((l: any) => [String(l.accountId), l.debit, l.credit]).sort()

    const res = await w.revert(receipt)
    expect(res.status).toBe(200)
    const reversalId = String(res.json.stockMovement.id ?? res.json.stockMovement._id)
    const undoneId = await postMovementValuation({ orgId: w.orgId, movementId: reversalId })
    const undone: any = await JournalEntry.findById(undoneId).lean().exec()
    expect(sideOf(undone)).toEqual(made.lines.map((l: any) => [String(l.accountId), l.credit, l.debit]).sort())
    expect(undone.totalDebit).toBe(made.totalDebit)
    expect(String((await StockMovement.findById(reversalId).lean().exec() as any).journalEntryId)).toBe(String(undone._id))

    // Reverted before its entry was made: neither gets one.
    const early = await w.booked('receipt', w.into, 2, 7)
    const quick = await w.revert(early)
    expect(quick.status).toBe(200)
    expect(await postMovementValuation({ orgId: w.orgId, movementId: early })).toBeNull()
    expect(await postMovementValuation({ orgId: w.orgId, movementId: String(quick.json.stockMovement.id ?? quick.json.stockMovement._id) })).toBeNull()
    expect(await JournalEntry.countDocuments({ orgId: w.orgId })).toBe(2)
  })
})

describe('the mirror of each type', () => {
  const W = 'w1'
  const X = 'w2'
  it('takes each movement back the way it came', () => {
    expect(reversalShape({ type: 'receipt', toWarehouseId: W })).toEqual({ type: 'return', fromWarehouseId: W, negate: false })
    expect(reversalShape({ type: 'dispatch', fromWarehouseId: W })).toEqual({ type: 'return', toWarehouseId: W, negate: false })
    expect(reversalShape({ type: 'return', fromWarehouseId: W })).toEqual({ type: 'receipt', toWarehouseId: W, negate: false })
    expect(reversalShape({ type: 'return', toWarehouseId: W })).toEqual({ type: 'dispatch', fromWarehouseId: W, negate: false })
    expect(reversalShape({ type: 'transfer', fromWarehouseId: W, toWarehouseId: X })).toEqual({ type: 'transfer', fromWarehouseId: X, toWarehouseId: W, negate: false })
    // An external side is kept apart on a booked movement: it is still the side the goods go back to.
    expect(reversalShape({ type: 'transfer', fromWarehouseId: W, externalToWarehouseId: X })).toEqual({ type: 'transfer', fromWarehouseId: X, toWarehouseId: W, negate: false })
    expect(reversalShape({ type: 'adjustment', toWarehouseId: W })).toEqual({ type: 'adjustment', toWarehouseId: W, negate: true })
    expect(reversalShape({ type: 'adjustment', fromWarehouseId: W })).toEqual({ type: 'adjustment', toWarehouseId: W, negate: false })
    expect(reversalShape({ type: 'adjustment' })).toBeNull()
  })
})
