import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import type { MongoClient } from 'mongodb'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { orgYearNow, createTestAccount, createTestContact, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { stopInTheHandOf } from '../helpers/stop-mid-import'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, FencedImportItem, Invoice, Journal, JournalEntry, NodeState, OrgHome, POSSession, Sequence, StockLevel, StockMovement } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { digestMismatch, moveCollections, writeMoveBundle } from 'services/biz/move/move-bundle'
import { homeDigests } from 'services/biz/move/home-digest'
import { _keptFile, cloudKeptOf, keptImportTick, keptOf, queueCloudKeptRun, requestCloudKeptImport, requestKeptImport } from 'services/biz/move/kept-import.service'
import { importSale, type Ctx } from 'services/biz/move/fenced-import.service'
import { keptSalesFor } from 'services/biz/move/kept-sales.service'
import { getNextInvoiceNumber } from 'services/biz/invoice-numbering.service'
import { captureTick, forgetLink, stopCapture } from 'services/biz/replication/engine'
import { BSON, buildPage, rejournal } from 'services/biz/replication/pages'
import { applyPage, type ApplyResult } from 'services/biz/replication/apply'
import { serverStatusController } from '../../../api/src/controllers/server-status.controller'

/**
 * What a re-seed kept, brought into the books on the server (FR-20.71, FR-20.51; plan step P3-7g):
 * the issued sales only the kept copy holds, with what they name, kept as they were and booked here;
 * the rest listed for a person. The kept copy is the real one (`writeMoveBundle` of the org as this
 * server held it), and the org is then replaced by "the copy", as a re-seed leaves it.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-keptimporttest000'
const saved = { role: config.node.role, id: (config.node as any).id, upload: config.upload.dir }
let root = ''
let n = 0

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = NODE
  root = mkdtempSync(join(tmpdir(), 'lgr-ki-'))
  ;(config.upload as any).dir = root
  n++
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  ;(config.upload as any).dir = saved.upload
  forgetAllHomes()
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

const db = () => mongoose.connection.db as any
const oid = () => new mongoose.Types.ObjectId()
const year = orgYearNow()
const line = (productId: unknown, warehouseId: unknown, quantity: number, unitPrice = 10) => ({
  _id: oid(), productId, warehouseId, description: 'goods', quantity, unit: 'pcs', unitPrice, discount: 0, taxRate: 20,
  taxAmount: +(quantity * unitPrice * 0.2).toFixed(2), lineTotal: +(quantity * unitPrice * 1.2).toFixed(2),
})

/**
 * An org on this server after a re-seed: lgrai.app's copy here, and what this server held before it,
 * kept. `more` adds documents only this server held.
 */
async function world(phase = 'active', more?: (r: any) => { invoices?: any[]; stockmovements?: any[] }) {
  const org = await createTestOrg({ slug: `kept-import-${n}` } as any)
  const orgId = org._id as any
  await OrgHome.collection.insertOne({ orgId, home: NODE, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  const admin = await createTestUser(orgId, { role: 'admin' } as any)
  const customer = await createTestContact(orgId, { companyName: 'Customer in the copy', type: 'customer' } as any)
  const wh = await createTestWarehouse(orgId)
  const bolt = await createTestProduct(orgId, { name: 'Bolt M8', sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(orgId, bolt._id as any, wh._id as any, { quantity: 10 })
  // Accounting, so every booking shows as an entry.
  const receivable = await createTestAccount(orgId, { name: 'Receivable', type: 'asset' } as any)
  const revenue = await createTestAccount(orgId, { name: 'Revenue', type: 'revenue', subType: 'operating_revenue' } as any)
  const sales = await Journal.create({ orgId, name: 'Sales', code: `S${n}${Date.now() % 10000}`, type: 'sale' } as any)
  const cash = await createTestAccount(orgId, { name: 'Bank account', type: 'asset' } as any)
  const bank = await Journal.create({ orgId, name: 'Bank', code: `B${n}${Date.now() % 10000}`, type: 'bank', defaultDebitAccountId: cash._id, defaultCreditAccountId: cash._id } as any)
  await db().collection('orgs').updateOne({ _id: orgId }, { $set: { 'settings.accounting': { defaultReceivableAccountId: receivable._id, defaultRevenueAccountId: revenue._id, defaultSaleJournalId: sales._id, defaultBankJournalId: bank._id, defaultCashJournalId: bank._id } } })
  // INV-41 is in both, and the copy holds it changed. The copy's INV-42 arrives with the re-seed: this
  // server, its database gone back, gave 42 to another sale (below), and one database never holds both.
  const ours42 = oid()
  const shared41 = oid()
  await db().collection('invoices').insertMany([
    { _id: shared41, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00041`, status: 'sent', issueDate: new Date(), contactId: customer._id, currency: 'EUR', total: 12, subtotal: 10, taxTotal: 2, lines: [], payments: [] },
  ])
  await Sequence.collection.insertMany([{ orgId, prefix: 'SALES_DOC', year, lastNumber: 42 }] as any)

  // ── what only this server held, before the re-seed ──
  const ids = { newCustomer: oid(), lonely: oid(), newProduct: oid(), session: oid(), invoice50: oid(), cashSale: oid(), draft: oid(), clash: oid(), missing: oid(), paid52: oid(), saleMovement: oid(), receipt: oid(), draftMovement: oid(), audit: oid(), payment: oid() }
  const at = new Date()
  await db().collection('contacts').insertMany([
    { _id: ids.newCustomer, orgId, companyName: 'Sold to after the disk went back', type: 'customer', isActive: true },
    { _id: ids.lonely, orgId, companyName: 'Named by nothing', type: 'customer', isActive: true },
  ])
  await db().collection('products').insertOne({ _id: ids.newProduct, orgId, name: 'Nut M8', sku: `NUT-${n}`, sellingPrice: 10, taxRate: 20, isActive: true })
  await db().collection('possessions').insertOne({ _id: ids.session, orgId, sessionNumber: 'POS-2026-000009', status: 'closed', warehouseId: wh._id, cashierId: admin._id, openedAt: at, closedAt: at, openingBalance: 0, closingBalance: 36, totalSales: 36, totalCash: 36 })
  await db().collection('invoices').insertMany([
    { _id: ids.invoice50, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00050`, status: 'sent', issueDate: at, createdAt: at, contactId: ids.newCustomer, currency: 'EUR', exchangeRate: 1, subtotal: 20, taxTotal: 4, total: 24, amountPaid: 0, amountDue: 24, lines: [line(bolt._id, wh._id, 2)], payments: [] },
    {
      _id: ids.cashSale, orgId, type: 'cash_sale', direction: 'outgoing', invoiceNumber: `CS-${year}-00010`, status: 'paid', issueDate: at, currency: 'EUR', exchangeRate: 1, subtotal: 30, taxTotal: 6, total: 36, amountPaid: 36, amountDue: 0,
      lines: [line(ids.newProduct, wh._id, 3)], payments: [{ _id: oid(), method: 'cash', amount: 36, date: at }],
      register: { origin: 'pos', sessionId: ids.session, warehouseId: wh._id, unp: 'ED123456-0001-0000007', fiscal: { mode: 'fiscal', state: 'printed' }, movementId: ids.saleMovement, sessionTotalsApplied: true },
      completedAt: at,
    },
    { _id: ids.draft, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `DRF-INV-${year}-00003`, status: 'draft', issueDate: at, contactId: customer._id, currency: 'EUR', total: 0, lines: [], payments: [] },
    { _id: ids.clash, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00042`, status: 'sent', issueDate: at, contactId: customer._id, currency: 'EUR', total: 12, lines: [line(bolt._id, wh._id, 1)], payments: [] },
    { _id: ids.missing, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00051`, status: 'sent', issueDate: at, contactId: customer._id, currency: 'EUR', total: 12, lines: [line(oid(), wh._id, 1)], payments: [] },
    { _id: ids.paid52, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00052`, status: 'paid', issueDate: at, contactId: customer._id, currency: 'EUR', exchangeRate: 1, subtotal: 10, taxTotal: 2, total: 12, amountPaid: 12, amountDue: 0, lines: [line(bolt._id, wh._id, 1)], payments: [{ _id: ids.payment, method: 'bank_transfer', amount: 12, date: at }] },
  ])
  await db().collection('stockmovements').insertMany([
    { _id: ids.saleMovement, orgId, movementNumber: `SM-${year}-00099`, type: 'dispatch', status: 'completed', date: at, invoiceId: ids.cashSale, lines: [] },
    { _id: ids.receipt, orgId, movementNumber: `SM-${year}-00007`, type: 'receipt', status: 'completed', date: at, toWarehouseId: wh._id, lines: [{ productId: bolt._id, quantity: 5, unitCost: 4, totalCost: 20 }] },
    { _id: ids.draftMovement, orgId, movementNumber: `SM-${year}-00008`, type: 'receipt', status: 'draft', date: at, toWarehouseId: wh._id, lines: [{ productId: bolt._id, quantity: 1, unitCost: 4, totalCost: 4 }] },
  ])
  await db().collection('auditlogs').insertOne({ _id: ids.audit, orgId, userId: admin._id, action: 'create', module: 'invoicing', entityType: 'invoice', entityId: ids.invoice50, entityName: `INV-${year}-00050`, timestamp: at })
  const added = more?.({ orgId, wh, bolt, customer, at }) ?? {}
  if (added.invoices?.length) await db().collection('invoices').insertMany(added.invoices)
  if (added.stockmovements?.length) await db().collection('stockmovements').insertMany(added.stockmovements)

  // ── the re-seed: everything kept, then lgrai.app's copy in its place ──
  const moveId = String(oid())
  const file = _keptFile(String(orgId), moveId)
  mkdirSync(dirname(file), { recursive: true })
  const kept = await writeMoveBundle(db(), orgId, file)
  const only: Array<[string, unknown]> = [
    ['contacts', ids.newCustomer], ['contacts', ids.lonely], ['products', ids.newProduct], ['possessions', ids.session],
    ...[ids.invoice50, ids.cashSale, ids.draft, ids.clash, ids.missing, ids.paid52].map(id => ['invoices', id] as [string, unknown]),
    ['stockmovements', ids.saleMovement], ['stockmovements', ids.receipt], ['stockmovements', ids.draftMovement], ['auditlogs', ids.audit],
    ...(added.invoices ?? []).map((d: any) => ['invoices', d._id] as [string, unknown]),
    ...(added.stockmovements ?? []).map((d: any) => ['stockmovements', d._id] as [string, unknown]),
  ]
  for (const [coll, id] of only) await db().collection(coll).deleteOne({ _id: id })
  await db().collection('invoices').insertOne({ _id: ours42, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00042`, status: 'sent', issueDate: new Date(), contactId: customer._id, currency: 'EUR', total: 12, subtotal: 10, taxTotal: 2, lines: [], payments: [] })
  await db().collection('invoices').updateOne({ _id: shared41 }, { $set: { total: 99 } })
  await NodeState.collection.insertOne({ _id: `move:${moveId}`, value: { phase, at, kept: { file: `docs/reseed/${moveId}.ndjson.zst`, documents: kept.documents, onlyThere: only.length, sales: 5, salesNumbers: [`INV-${year}-00050`] } } } as any)
  return { orgId: String(orgId), oid: orgId, admin, customer, wh, bolt, ids, moveId, shared41 }
}

async function runToEnd(moveId: string) {
  for (let i = 0; i < 5; i++) {
    await keptImportTick()
    const st: any = ((await NodeState.findById(`kept-import:${moveId}`).lean()) as any)?.value
    if (st?.state === 'done') return st
  }
  throw new Error('the kept import never finished')
}
const stockOf = async (orgId: unknown, productId: unknown, warehouseId: unknown) => Number(((await StockLevel.findOne({ orgId, productId, warehouseId }).lean()) as any)?.quantity ?? 0)

describe('what a re-seed kept, brought into the books on the server (FR-20.71, P3-7g)', () => {
  it('the issued sales only the kept copy holds come in as they were, booked here, with what they name; the rest is listed', async () => {
    const w = await world()
    await requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })
    const done = await runToEnd(w.moveId)
    const outcome = async (coll: string, id: unknown) => ((await FencedImportItem.findOne({ exportId: new mongoose.Types.ObjectId(w.moveId), coll, docKey: String(id) }).lean()) as any)
    // ── kept as it was, with where it came from ──
    const inv: any = await Invoice.collection.findOne({ _id: w.ids.invoice50 } as any)
    expect(inv).toMatchObject({ invoiceNumber: `INV-${year}-00050`, status: 'sent', total: 24, contactId: w.ids.newCustomer })
    expect(inv.importedFrom).toMatchObject({ kind: 'reseed_kept', nodeId: NODE })
    expect([String(inv.importedFrom.moveId), String(inv.importedFrom.by)]).toEqual([w.moveId, String(w.admin._id)])
    // What it names came with it; what nothing names did not.
    expect(await db().collection('contacts').findOne({ _id: w.ids.newCustomer })).toMatchObject({ companyName: 'Sold to after the disk went back' })
    expect(await db().collection('contacts').findOne({ _id: w.ids.lonely })).toBeNull()
    // ── booked here: stock, its entry, the payment's entry ──
    expect(await StockMovement.findOne({ orgId: w.oid, invoiceId: w.ids.invoice50 }).lean()).toMatchObject({ type: 'dispatch', status: 'completed' })
    expect(await JournalEntry.exists({ _id: inv.journalEntryId })).toBeTruthy()
    const paid: any = await Invoice.collection.findOne({ _id: w.ids.paid52 } as any)
    expect(await JournalEntry.exists({ _id: paid.payments[0].journalEntryId })).toBeTruthy()
    // 10 − 2 (INV-50) − 1 (INV-52) − 1 (the INV-42 issued twice) + 5 (the delivery) = 11; the nut
    // below zero, as the shelf went.
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(11)
    expect(await stockOf(w.oid, w.ids.newProduct, w.wh._id)).toBe(-3)
    // ── a till sale: its stock here, its session journaled at its close ──
    const cs: any = await Invoice.collection.findOne({ _id: w.ids.cashSale } as any)
    expect(String(cs.register.movementId)).not.toBe(String(w.ids.saleMovement))
    expect(await StockMovement.exists({ _id: cs.register.movementId, invoiceId: w.ids.cashSale })).toBeTruthy()
    expect(((await POSSession.findById(w.ids.session).lean()) as any)?.journalEntryId).toBeTruthy()
    // ── a delivery of its own: confirmed here ──
    expect(((await StockMovement.collection.findOne({ _id: w.ids.receipt } as any)) as any)?.status).toBe('completed')
    // ── never overwritten: the copy's INV-41 stays the copy's ──
    expect(((await Invoice.collection.findOne({ _id: w.shared41 } as any)) as any)?.total).toBe(99)
    // ── left for a person, each with why ──
    // AC 51: the kept INV-42 and the copy's are both in the books, the kept one flagged.
    const clash: any = await Invoice.collection.findOne({ _id: w.ids.clash } as any)
    expect([clash?.invoiceNumber, clash?.numberClash?.source]).toEqual([`INV-${year}-00042`, 'reseed_kept'])
    expect(await outcome('invoices', w.ids.clash)).toMatchObject({ outcome: 'imported', reason: 'number_clash', number: `INV-${year}-00042` })
    expect(await outcome('invoices', w.ids.missing)).toMatchObject({ outcome: 'skipped', reason: 'missing_reference', detail: expect.stringMatching(/, which this server does not hold$/) })
    expect(await outcome('invoices', w.ids.draft)).toMatchObject({ outcome: 'skipped', reason: 'kept_draft', number: `DRF-INV-${year}-00003` })
    expect(await outcome('stockmovements', w.ids.draftMovement)).toMatchObject({ outcome: 'skipped', reason: 'kept_draft' })
    expect(await Invoice.exists({ _id: w.ids.draft })).toBeNull()
    expect(await StockMovement.exists({ _id: w.ids.draftMovement })).toBeNull()
    expect(done.keptOnly).toMatchObject({ contacts: 1, auditlogs: 1 })
    expect(await AuditLog.exists({ _id: w.ids.audit })).toBeNull()
    // ── numbering goes on above what came in ──
    const seq = async (prefix: string, y = year) => Number(((await Sequence.findOne({ orgId: w.oid, prefix, year: y }).lean()) as any)?.lastNumber ?? 0)
    expect(await seq('SALES_DOC')).toBe(52)
    expect(await seq('UNP-ED123456', 0)).toBe(7)
    expect(done.counts).toMatchObject({ 'imported:number_clash': 1, 'skipped:missing_reference': 1, 'skipped:kept_draft': 2 })
    expect(done.counts.imported).toBe(7)
    // ── the page's account of it ──
    const [run] = await keptOf(w.orgId)
    expect(run).toMatchObject({ moveId: w.moveId, done: true, import: { state: 'done' } })
    expect(run.left.map((l: any) => l.reason).sort()).toEqual(['kept_draft', 'kept_draft', 'missing_reference', 'number_clash'])
    expect(run.import.tally).toMatchObject({ person: run.left.length, notBooked: 0 })
    expect(await AuditLog.exists({ orgId: w.oid, entityType: 'org_move', action: 'import', entityId: new mongoose.Types.ObjectId(w.moveId) })).toBeTruthy()
  }, 120_000)

  it('a receipt its bill lists comes in with its goods, also when the bill is a draft left for a person (#168)', async () => {
    const claimed = oid()
    const claimedByDraft = oid()
    const billId = oid()
    const draftBill = oid()
    const ownReceipt = oid()
    const ownBill = oid()
    const w = await world('active', ({ orgId, wh, bolt, customer, at }) => {
      const bill = (id: unknown, number: string, status: string, rest: any) => ({
        _id: id, orgId, type: 'invoice', direction: 'incoming', invoiceNumber: number, status, issueDate: at, contactId: customer._id, currency: 'EUR', exchangeRate: 1,
        subtotal: 10, taxTotal: 2, total: 12, amountPaid: 0, amountDue: 12, payments: [], lines: [line(bolt._id, wh._id, 7)], ...rest,
      })
      const link = (id: unknown) => ({ stockSource: { marker: `movement:${id}`, docNumber: 'SM', movementIds: [id], detectedBy: 'manual', linkedAt: at } })
      const delivery = (id: unknown, number: string, quantity: number, invoiceId: unknown) => ({
        _id: id, orgId, movementNumber: number, type: 'receipt', status: 'completed', date: at, toWarehouseId: wh._id, contactId: customer._id, invoiceId,
        lines: [{ productId: bolt._id, quantity, unitCost: 1, totalCost: quantity }],
      })
      return {
        invoices: [
          bill(billId, `BILL-${year}-00061`, 'received', link(claimed)),
          bill(draftBill, `DRF-BILL-${year}-00062`, 'draft', link(claimedByDraft)),
          bill(ownBill, `BILL-${year}-00063`, 'received', { lines: [line(bolt._id, wh._id, 20)] }),
        ],
        stockmovements: [
          delivery(claimed, `SM-${year}-00061`, 7, billId),
          delivery(claimedByDraft, `SM-${year}-00062`, 30, draftBill),
          delivery(ownReceipt, `SM-${year}-00063`, 20, ownBill),
        ],
      }
    })
    await requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })
    await runToEnd(w.moveId)

    // 11 as in the test above, + 7 and 30 (the two listed) + 20 (the bill's own, booked by its import).
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(68)
    const kept: any = await StockMovement.collection.findOne({ _id: claimed } as any)
    expect(kept.status).toBe('completed')
    expect(String(kept.invoiceId)).toBe(String(billId))
    const byDraft: any = await StockMovement.collection.findOne({ _id: claimedByDraft } as any)
    expect(byDraft.status).toBe('completed')
    expect(await Invoice.exists({ _id: draftBill })).toBeNull()
    expect(await StockMovement.exists({ _id: ownReceipt })).toBeNull()
  }, 120_000)

  it('⚠ a sale its till sent again after the re-seed is that sale: named, not booked twice, and the import goes on (FR-20.135)', async () => {
    const [same, other] = ['a'.repeat(32), 'b'.repeat(32)]
    const [sentAgain, clash, only] = [oid(), oid(), oid()]
    let ref: any
    const sale = (r: any, _id: any, num: string, clientKey?: string, requestHash = 'h') => ({
      _id, orgId: r.orgId, type: 'cash_sale', direction: 'outgoing', invoiceNumber: `CS-${year}-${num}`, status: 'paid', issueDate: r.at, currency: 'EUR', exchangeRate: 1, subtotal: 10, taxTotal: 2, total: 12,
      ...(clientKey ? { clientKey, requestHash } : {}), lines: [line(r.bolt._id, r.wh._id, 1)], payments: [{ _id: oid(), method: 'cash', amount: 12, date: r.at }],
      register: { origin: 'pos', warehouseId: r.wh._id, fiscal: { mode: 'fiscal', state: 'printed' } }, completedAt: r.at,
    })
    const w = await world('active', (r) => { ref = r; return { invoices: [sale(r, sentAgain, '00011', same), sale(r, clash, '00012', other), sale(r, only, '00013')] } })
    await db().collection('invoices').insertMany([sale(ref, oid(), '00021', same), sale(ref, oid(), '00022', other, 'another')])
    await requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })
    await keptImportTick()
    const [row] = await keptOf(w.orgId)
    expect(row.import.state).toBe('done')
    const left = (id: any) => row.left.find((l: any) => l.docKey === String(id))
    expect([left(sentAgain)?.reason, left(sentAgain)?.detail]).toEqual(['sent_again', expect.stringContaining(`CS-${year}-00021`)])
    expect([left(clash)?.reason, left(clash)?.detail]).toEqual(['unique_conflict', expect.stringContaining(`CS-${year}-00022`)])
    expect((await db().collection('invoices').find({ _id: { $in: [sentAgain, clash, only] } }).toArray()).map((d: any) => String(d._id))).toEqual([String(only)])
  }, 60_000)

  it('repeats nothing when a crash cuts it short, and is asked for once', async () => {
    const w = await world()
    await requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })
    await runToEnd(w.moveId)
    const entries = await JournalEntry.countDocuments({ orgId: w.oid })
    const movements = await StockMovement.countDocuments({ orgId: w.oid })
    const bolt = await stockOf(w.oid, w.bolt._id, w.wh._id)
    // A process died after booking INV-50 and before writing its row: the next run takes it as its own.
    await FencedImportItem.deleteOne({ exportId: new mongoose.Types.ObjectId(w.moveId), coll: 'invoices', docKey: String(w.ids.invoice50) })
    await NodeState.updateOne({ _id: `kept-import:${w.moveId}` }, { $set: { 'value.state': 'running', 'value.leaseUntil': null } })
    await runToEnd(w.moveId)
    expect(await FencedImportItem.findOne({ exportId: new mongoose.Types.ObjectId(w.moveId), coll: 'invoices', docKey: String(w.ids.invoice50) }).lean()).toMatchObject({ outcome: 'imported' })
    expect([await JournalEntry.countDocuments({ orgId: w.oid }), await StockMovement.countDocuments({ orgId: w.oid }), await stockOf(w.oid, w.bolt._id, w.wh._id)]).toEqual([entries, movements, bolt])
    expect((await captureRejection(requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })))?.code).toBe('already_imported')
  }, 120_000)

  it('B: a crash right after a kept sale went in leaves its series above its number once the run finishes', async () => {
    const w = await world()
    await requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })
    // The process dies right after INV-52, the highest number kept, was written: with its stock and its entries, or not at all.
    const restore = cutAfterInsert(w.ids.paid52)
    try {
      expect(await keptImportTick()).toBe(0)
    } finally {
      restore()
    }
    await runToEnd(w.moveId)
    expect(await FencedImportItem.findOne({ exportId: new mongoose.Types.ObjectId(w.moveId), coll: 'invoices', docKey: String(w.ids.paid52) }).lean()).toMatchObject({ outcome: 'imported' })
    expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.paid52 })).toBe(1)
    // Its import's entry in the trail, written by the pass that finished it; and one for every other sale, as uncut.
    const entries = await importEntries(w.oid, w.moveId)
    expect(entries[String(w.ids.paid52)]).toBe(1)
    expect(Object.values(entries)).toEqual(Object.values(entries).map(() => 1))
    expect(Number(((await Sequence.findOne({ orgId: w.oid, prefix: 'SALES_DOC', year }).lean()) as any)?.lastNumber)).toBeGreaterThanOrEqual(52)
    const next = await getNextInvoiceNumber(w.orgId, 'outgoing', 'invoice')
    expect(Number(next.split('-').pop())).toBeGreaterThan(52)
  }, 120_000)

  it('a server that stops finishes the kept sale in hand, begins no other, and its next process brings the rest in once (#1756)', async () => {
    const w = await world()
    await requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })
    const rows = async () => (await FencedImportItem.find({ exportId: new mongoose.Types.ObjectId(w.moveId), coll: 'invoices' }, { docKey: 1 }).lean()).map(r => String(r.docKey))
    const state = async () => ((await NodeState.findById(`kept-import:${w.moveId}`).lean()) as any).value
    const stop = stopInTheHandOf(w.ids.invoice50, async () => ({ rows: await rows(), booked: await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.invoice50 }), lease: (await state()).leaseUntil }))
    try {
      const run = keptImportTick()
      const atExit = await stop.ended
      expect(atExit).toEqual({ rows: [String(w.ids.invoice50)], booked: 1, lease: null })
      expect(await run).toBe(0)
      expect(await rows()).toEqual(atExit.rows)
      const st = await state()
      expect([st.state, st.error, st.leaseUntil]).toEqual(['running', undefined, null])
    } finally {
      stop.forget()
    }
    await runToEnd(w.moveId)
    for (const id of [w.ids.invoice50, w.ids.cashSale, w.ids.paid52]) expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: id })).toBe(1)
  }, 120_000)

  it('only for a re-seed that finished, of a kept copy of this org on this server', async () => {
    const w = await world('unfrozen')
    expect((await captureRejection(requestKeptImport(w.orgId, w.moveId, { id: String(w.admin._id) })))?.code).toBe('not_reseeded')
    expect((await captureRejection(requestKeptImport(w.orgId, String(oid()), { id: String(w.admin._id) })))?.code).toBe('not_found')
    const other = await createTestOrg({ slug: `kept-other-${n}` } as any)
    expect((await captureRejection(requestKeptImport(String(other._id), w.moveId, { id: String(w.admin._id) })))?.code).toBe('not_found')
    expect(await keptImportTick()).toBe(0)
    // The page lists it, with nothing to bring in.
    expect((await keptOf(w.orgId))[0]).toMatchObject({ moveId: w.moveId, done: false, import: null })
  }, 120_000)

  it('the routes: the org\'s admins on its server; a member 403; lgrai.app 404', async () => {
    const w = await world()
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
    const app = new Elysia().use(serverStatusController)
    const member = await createTestUser(w.oid, { email: 'member@kept.test', role: 'member' } as any)
    const token = async (u: any, role: string) => (signer as any).decorator.jwt.sign({ id: String(u._id), orgId: w.orgId, role, email: `${role}@kept.test`, username: role, permissions: [] })
    const call = async (method: string, path: string, t: string) => {
      const res = await app.handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${t}` } }))
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const admin = await token(w.admin, 'admin')
    const listed = await call('GET', `/org/${w.orgId}/server/kept`, admin)
    expect([listed.status, listed.json.kept[0]?.moveId, listed.json.kept[0]?.kept?.onlyThere]).toEqual([200, w.moveId, 14])
    expect((await call('POST', `/org/${w.orgId}/server/kept/${w.moveId}/import`, await token(member, 'member'))).status).toBe(403)
    const asked = await call('POST', `/org/${w.orgId}/server/kept/${w.moveId}/import`, admin)
    expect([asked.status, asked.json.import.state]).toEqual([200, 'requested'])
    expect((await call('POST', `/org/${w.orgId}/server/kept/${w.moveId}/import`, admin)).json.code).toBe('already_imported')
    ;(config.node as any).role = 'global'
    await OrgHome.deleteMany({}).exec()
    forgetAllHomes()
    expect((await call('GET', `/org/${w.orgId}/server/kept`, admin)).status).toBe(404)
  }, 120_000)
})

// ── B41: the second source, the sales lgrai.app's copy kept ─────────────────────────────────────

const { Double, Decimal128 } = mongoose.mongo as any
/** lgrai.app's copy, in a database of its own beside this server's: the route's own handler reads it. */
const cloudDb = () => (mongoose.connection.getClient() as any).db(`lgr-kept-cloud-${process.pid}`)
/** A document as its bytes, every value with its BSON type: what "left as it is" is measured by. */
const bytesOf = async (coll: string, id: unknown) => BSON.EJSON.stringify(await db().collection(coll).findOne({ _id: id }, { promoteValues: false }), { relaxed: false })
/** The same, as lgrai.app's copy holds it. */
const cloudBytesOf = async (coll: string, id: unknown) => BSON.EJSON.stringify(await cloudDb().collection(coll).findOne({ _id: id }, { promoteValues: false }), { relaxed: false })

/**
 * An org that lives on this server at Full, and lgrai.app's copy of it after a reconcile kept the sales this
 * server lost when its database went back: INV-50, to a customer and of an article that only the copy holds
 * now; INV-51, of an article nobody holds; INV-52, paid. The copy also holds INV-49, which this server holds
 * as a draft, and this server's customer under another name. Without `leftovers`, the copy holds everything this
 * server holds, byte for byte, and beside it only what a reconcile keeps: INV-50 with its customer and article, and
 * INV-52.
 */
async function cloudWorld(leftovers = true) {
  const org = await createTestOrg({ slug: `cloud-kept-${n}` } as any)
  const orgId = org._id as any
  await OrgHome.collection.insertOne({ orgId, home: NODE, epoch: 1, state: 'active', since: new Date() } as any)
  forgetAllHomes()
  const admin = await createTestUser(orgId, { role: 'admin' } as any)
  const customer = await createTestContact(orgId, { companyName: 'Customer on this server', type: 'customer' } as any)
  const wh = await createTestWarehouse(orgId)
  const bolt = await createTestProduct(orgId, { name: 'Bolt M8', sellingPrice: 10, taxRate: 20 } as any)
  await createTestStockLevel(orgId, bolt._id as any, wh._id as any, { quantity: 10 })
  const receivable = await createTestAccount(orgId, { name: 'Receivable', type: 'asset' } as any)
  const revenue = await createTestAccount(orgId, { name: 'Revenue', type: 'revenue', subType: 'operating_revenue' } as any)
  const sales = await Journal.create({ orgId, name: 'Sales', code: `S${n}${Date.now() % 10000}`, type: 'sale' } as any)
  const cash = await createTestAccount(orgId, { name: 'Bank account', type: 'asset' } as any)
  const bank = await Journal.create({ orgId, name: 'Bank', code: `B${n}${Date.now() % 10000}`, type: 'bank', defaultDebitAccountId: cash._id, defaultCreditAccountId: cash._id } as any)
  await db().collection('orgs').updateOne({ _id: orgId }, { $set: { 'settings.accounting': { defaultReceivableAccountId: receivable._id, defaultRevenueAccountId: revenue._id, defaultSaleJournalId: sales._id, defaultBankJournalId: bank._id, defaultCashJournalId: bank._id } } })
  await Sequence.collection.insertMany([{ orgId, prefix: 'SALES_DOC', year, lastNumber: 41 }] as any)

  const ids = { inv41: oid(), inv49: oid(), inv50: oid(), inv51: oid(), inv52: oid(), newCustomer: oid(), nut: oid(), nuts: oid(), ghost: oid(), payment: oid() }
  const at = new Date()
  const sale = (id: unknown, number: string, rest: any = {}) => ({
    _id: id, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: number, status: 'sent', issueDate: at, createdAt: at, contactId: customer._id, currency: 'EUR', exchangeRate: 1,
    subtotal: 10, taxTotal: 2, total: 12, amountPaid: 0, amountDue: 12, lines: [line(bolt._id, wh._id, 1)], payments: [], ...rest,
  })
  // This server: INV-41, and INV-49, still a draft here.
  await db().collection('invoices').insertMany([sale(ids.inv41, `INV-${year}-00041`), ...(leftovers ? [sale(ids.inv49, `DRF-INV-${year}-00003`, { status: 'draft' })] : [])])
  const copy = cloudDb()
  const world = { orgId: String(orgId), oid: orgId, admin, customer, wh, bolt, ids }
  // What only the copy kept: a customer and an article of after the disk went back, and their sales.
  const kept = {
    customer: { _id: ids.newCustomer, orgId, companyName: 'Sold to after the disk went back', type: 'customer', isActive: true },
    category: { _id: ids.nuts, orgId, name: 'Nuts', isActive: true },
    article: { _id: ids.nut, orgId, name: 'Nut M8', sku: `NUT-${n}`, categoryId: ids.nuts, sellingPrice: 10, taxRate: 20, isActive: true },
    // Its values typed as the copy holds them: Doubles, a Decimal128, a Date.
    inv50: sale(ids.inv50, `INV-${year}-00050`, {
      contactId: ids.newCustomer, subtotal: new Double(50.5), taxTotal: new Double(10.1), total: new Double(60.6), amountDue: new Double(60.6),
      lines: [line(bolt._id, wh._id, 2), line(ids.nut, wh._id, 3)], keptTypes: { amount: Decimal128.fromString('60.60'), at },
    }),
    inv52: sale(ids.inv52, `INV-${year}-00052`, { status: 'paid', amountPaid: 12, amountDue: 0, payments: [{ _id: ids.payment, method: 'bank_transfer', amount: 12, date: at }] }),
  }
  if (!leftovers) {
    // lgrai.app's copy: every document this server holds of the org, with its BSON types, and what only the copy kept.
    for (const e of moveCollections()) {
      const held = await db().collection(e.collection).find(e.orgPath === '_id' ? { _id: orgId } : { orgId }, { promoteValues: false }).toArray()
      if (held.length) await copy.collection(e.collection).insertMany(held)
    }
    await copy.collection('contacts').insertOne(kept.customer)
    await copy.collection('productcategories').insertOne(kept.category)
    await copy.collection('products').insertOne(kept.article)
    await copy.collection('invoices').insertMany([kept.inv50, kept.inv52])
    return world
  }
  // lgrai.app's copy: what this server holds, its customer under another name there; and what only the copy kept.
  const here = (coll: string, id: unknown) => db().collection(coll).findOne({ _id: id })
  await copy.collection('contacts').insertMany([{ ...(await here('contacts', customer._id)), companyName: 'Customer as the copy names it' }, kept.customer])
  await copy.collection('warehouses').insertOne(await here('warehouses', wh._id))
  await copy.collection('productcategories').insertOne(kept.category)
  await copy.collection('products').insertMany([await here('products', bolt._id), kept.article])
  await copy.collection('invoices').insertMany([
    sale(ids.inv41, `INV-${year}-00041`, { total: 99 }),
    sale(ids.inv49, `INV-${year}-00049`),
    kept.inv50,
    sale(ids.inv51, `INV-${year}-00051`, { lines: [line(ids.ghost, wh._id, 1)] }),
    kept.inv52,
  ])
  return world
}

/**
 * lgrai.app as this server reaches it: the route's own handler over the copy, its answer as the route sends
 * it. `perPage` cuts each answer to that many sales, as a larger copy's would be cut: the rest comes after `next`.
 */
function cloudAt(orgId: string, asks: any[] = [], perPage = 0): typeof fetch {
  const node = { _id: NODE, orgIds: [orgId], linkLevel: 'full' }
  return (async (url: unknown, init: any) => {
    const ask = JSON.parse(String(init?.body))
    asks.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), ask })
    const page: any = await keptSalesFor(node, ask, { db: cloudDb(), home: async () => ({ home: NODE }) })
    if (perPage && page.sales.length > perPage) {
      page.sales = page.sales.slice(0, perPage)
      page.next = String(page.sales[perPage - 1]._id)
    }
    return new Response(BSON.EJSON.stringify(page, { relaxed: false }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

/** The org's runs of the sales lgrai.app's copy kept, as this server holds them. */
async function cloudRuns(orgId: string): Promise<{ runId: string; state: string }[]> {
  const rows = await NodeState.find({ _id: { $regex: '^kept-import:' }, 'value.orgId': orgId, 'value.source': 'cloud' }).lean()
  return rows.map(r => ({ runId: String(r._id).slice('kept-import:'.length), state: String((r.value as { state?: string } | undefined)?.state) }))
}

/** A session of `user` in the org `orgId` as `role`, signed with the API's secret as its own sessions are. */
async function sessionOf(orgId: string, user: { _id: unknown }, role: string): Promise<string> {
  const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  // JSON.parse: the signer's type takes text and numbers only, and a session carries its list of permissions.
  return signer.decorator.jwt.sign({ id: String(user._id), orgId, role, email: `${role}@cloud.test`, username: role, permissions: JSON.parse('[]') })
}

/** A cloud run as `GET /kept` lists it under `cloud`. */
interface ListedRun {
  runId: string
  state: string
  requestedAt: string
  doneAt: string | null
  endedAt: string | null
  counts: Record<string, number> | null
  error: string | null
  code: string | null
  left: { coll: string; outcome: string; reason: string | null; number: string | null }[]
}
/** What the page's routes answer. */
interface PageAnswer {
  code?: string
  import?: { runId: string; state: string; requestedAt: string }
  kept?: unknown[]
  cloud?: ListedRun[]
}

async function runCloudToEnd(runId: string, fetchImpl: typeof fetch) {
  let st: any = null
  for (let i = 0; i < 5; i++) {
    await keptImportTick(new Date(), fetchImpl)
    st = ((await NodeState.findById(`kept-import:${runId}`).lean()) as any)?.value
    if (st?.state === 'done') return st
  }
  throw new Error(`the cloud's kept import never finished: ${st?.error ?? 'no error recorded'}`)
}

/**
 * Global's mirror of this server, run here as `invoice-number-parts-mirror.flow` runs it: from the copy's watermark,
 * each page of what this server journaled for the org, built from this server's database and applied to lgrai.app's
 * copy, until there is none; what the copy asks to have again is journaled again.
 */
async function mirrorToCloud(orgId: unknown): Promise<ApplyResult[]> {
  const client = mongoose.connection.getClient() as unknown as MongoClient
  const home = async (id: unknown) => {
    const r = await cloudDb().collection('org_homes').findOne({ orgId: id })
    return r ? { home: r.home, epoch: r.epoch, state: r.state } : { home: 'global', epoch: 0, state: 'active' as const }
  }
  const out: ApplyResult[] = []
  for (let i = 0; i < 50; i++) {
    const st = await cloudDb().collection('mirror_state').findOne({ orgId })
    const built = await buildPage(client, db(), orgId, { after: st?.watermark ?? 0, afterHash: st?.chainHash ?? '', nodeId: NODE })
    if ('empty' in built) return out
    if ('refused' in built) throw new Error(`this server would not build a page: ${built.refused} ${built.detail}`)
    const r = await applyPage(client, cloudDb(), built.bytes, { nodeId: NODE, home })
    out.push(r)
    if (!r.ok) return out
    for (const rs of r.resend) await rejournal(client, db(), orgId, rs.coll, rs.ids)
  }
  throw new Error('the copy never caught up')
}

/**
 * The same once this server's capture has journaled every write. The change stream journals a burst a moment after
 * its last write, and on a busy machine a longer one: the copy is caught up when three looks, each 700 ms after the
 * one before, find nothing new and `settled` says so. It gives up after a minute, and the caller's own assertions
 * then say what is still different.
 */
async function settleCloud(orgId: unknown, settled: () => Promise<boolean> = async () => true): Promise<ApplyResult[]> {
  const out: ApplyResult[] = []
  const until = Date.now() + 60_000
  for (let quiet = 0; quiet < 3 || !(await settled()); ) {
    if (Date.now() > until) return out
    await new Promise(resolve => setTimeout(resolve, 700))
    const r = await mirrorToCloud(orgId)
    out.push(...r)
    if (r.some(x => !x.ok)) return out
    quiet = r.length ? 0 : quiet + 1
  }
  return out
}

/**
 * A process that dies right after the sale `id` went in: `Invoice.collection.insertOne`, replaced once by one that
 * inserts and then throws, before anything that follows the insert. The function it returns puts it back.
 */
function cutAfterInsert(id: unknown): () => void {
  const coll: any = Invoice.collection
  const insertOne = coll.insertOne
  const restore = () => { coll.insertOne = insertOne }
  coll.insertOne = async function (this: unknown, doc: any, ...rest: any[]) {
    const done = await insertOne.call(this, doc, ...rest)
    if (String(doc?._id) !== String(id)) return done
    restore()
    throw new Error('the process died right after the insert')
  }
  return restore
}

/** For each sale the run `runId` brought in, by the sale's id: how many import entries the org's trail holds for it. */
async function importEntries(org: mongoose.Types.ObjectId, runId: string): Promise<Record<string, number>> {
  const items = await FencedImportItem.find({ exportId: new mongoose.Types.ObjectId(runId), coll: 'invoices', outcome: 'imported' }).lean()
  const entries: Record<string, number> = {}
  for (const item of items) {
    const entityId = new mongoose.Types.ObjectId(String(item.docKey))
    entries[String(item.docKey)] = await AuditLog.countDocuments({ orgId: org, action: 'import', module: 'invoicing', entityType: 'invoice', entityId })
  }
  return entries
}

/** lgrai.app answering `status` with `body` (JSON), or, for `status` 0, a fetch that throws as a dropped line does. */
function cloudAnswering(status: number, body: unknown, asks: any[] = []): typeof fetch {
  return (async (url: unknown, init: any) => {
    asks.push({ url: String(url), ask: JSON.parse(String(init?.body)) })
    if (!status) throw new TypeError('fetch failed')
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe('the sales lgrai.app\'s copy kept, brought into the books on the server (B41)', () => {
  const linked = { registration: (config.replication as any).registrationFile, capture: (config.replication as any).capture, token: (config.outbox as any).tokenFile }
  /** This server's link to lgrai.app: its registration at `level`, and its token. */
  const link = (level: string) => {
    const registration = join(root, 'registration.json')
    const token = join(root, 'node-token.json')
    writeFileSync(registration, JSON.stringify({ linkLevel: level }))
    writeFileSync(token, JSON.stringify({ server: 'https://lgrai.test', token: 'node-token', expiresAt: Math.floor(Date.now() / 1000) + 3600 }))
    ;(config.replication as any).registrationFile = registration
    ;(config.outbox as any).tokenFile = token
    forgetLink()
  }
  beforeEach(() => {
    // The link is read from the registration; this process captures nothing either way.
    ;(config.replication as any).capture = false
    link('full')
  })
  afterEach(async () => {
    await stopCapture()
    ;(config.replication as any).registrationFile = linked.registration
    ;(config.replication as any).capture = linked.capture
    ;(config.outbox as any).tokenFile = linked.token
    forgetLink()
    await cloudDb().dropDatabase()
  })

  it('A: a kept invoice comes in with its id, its types and its number, booked as the file\'s import books one; what this server holds stays as it is', async () => {
    const w = await cloudWorld()
    const before = { customer: await bytesOf('contacts', w.customer._id), inv41: await bytesOf('invoices', w.ids.inv41), inv49: await bytesOf('invoices', w.ids.inv49) }
    const asks: any[] = []
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const done = await runCloudToEnd(run.runId, cloudAt(w.orgId, asks))
    // Asked once, for invoices, with this server's issued ids: its draft INV-49 is none.
    expect(asks.map(a => a.ask)).toEqual([{ orgId: w.orgId, coll: 'invoices', ids: [String(w.ids.inv41)] }])
    expect([asks[0].url, asks[0].auth]).toEqual(['https://lgrai.test/api/node/v1/reconcile/kept-sales', 'Bearer node-token'])
    // ── the sale as the copy kept it: its id, its types, its number, and where it came from ──
    const inv: any = await Invoice.collection.findOne({ _id: w.ids.inv50 } as any)
    expect(inv).toMatchObject({ invoiceNumber: `INV-${year}-00050`, status: 'sent', contactId: w.ids.newCustomer })
    const typed = { _id: w.ids.inv50, contactId: { $type: 'objectId' }, total: { $type: 'double' }, 'keptTypes.amount': { $type: 'decimal' }, 'keptTypes.at': { $type: 'date' }, 'lines.quantity': { $type: 'int' } }
    expect(await Invoice.collection.countDocuments(typed as any)).toBe(1)
    expect(inv.importedFrom).toMatchObject({ kind: 'cloud_kept', nodeId: NODE })
    expect([String(inv.importedFrom.runId), String(inv.importedFrom.by)]).toEqual([run.runId, String(w.admin._id)])
    // ── what only the page named came with it ──
    expect(await db().collection('contacts').findOne({ _id: w.ids.newCustomer })).toMatchObject({ companyName: 'Sold to after the disk went back' })
    expect(await db().collection('products').findOne({ _id: w.ids.nut })).toMatchObject({ name: 'Nut M8' })
    expect(await db().collection('productcategories').findOne({ _id: w.ids.nuts })).toMatchObject({ name: 'Nuts' })
    // ── booked as the file's import books one: its stock, its entry, its payment's entry ──
    expect(await StockMovement.findOne({ orgId: w.oid, invoiceId: w.ids.inv50 }).lean()).toMatchObject({ type: 'dispatch', status: 'completed' })
    expect(await JournalEntry.exists({ _id: inv.journalEntryId })).toBeTruthy()
    const paid: any = await Invoice.collection.findOne({ _id: w.ids.inv52 } as any)
    expect(await JournalEntry.exists({ _id: paid.payments[0].journalEntryId })).toBeTruthy()
    // 10 − 2 (INV-50) − 1 (INV-52); the nut below zero, as the shelf went.
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(7)
    expect(await stockOf(w.oid, w.ids.nut, w.wh._id)).toBe(-3)
    // ── the series goes on above what came in ──
    expect(Number(((await Sequence.findOne({ orgId: w.oid, prefix: 'SALES_DOC', year }).lean()) as any)?.lastNumber)).toBe(52)
    // ── what this server holds stays as it is, byte for byte ──
    expect(await bytesOf('contacts', w.customer._id)).toBe(before.customer)
    expect(await bytesOf('invoices', w.ids.inv41)).toBe(before.inv41)
    expect(await bytesOf('invoices', w.ids.inv49)).toBe(before.inv49)
    // ── listed, each under its own name ──
    const outcome = async (id: unknown) => FencedImportItem.findOne({ exportId: new mongoose.Types.ObjectId(run.runId), coll: 'invoices', docKey: String(id) }).lean()
    expect(await outcome(w.ids.inv49)).toMatchObject({ outcome: 'skipped', reason: 'held_here', number: `INV-${year}-00049` })
    expect(await outcome(w.ids.inv51)).toMatchObject({ outcome: 'skipped', reason: 'missing_reference', number: `INV-${year}-00051` })
    expect(await Invoice.exists({ _id: w.ids.inv51 })).toBeNull()
    expect(done.counts).toEqual({ imported: 5, 'skipped:held_here': 1, 'skipped:missing_reference': 1 })
    // One import entry in the org's trail per sale brought in.
    expect(await importEntries(w.oid, run.runId)).toEqual({ [String(w.ids.inv50)]: 1, [String(w.ids.inv52)]: 1 })
  }, 120_000)

  it('A: follows `next` to the last page, and imports every page', async () => {
    const w = await cloudWorld()
    const asks: any[] = []
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    await runCloudToEnd(run.runId, cloudAt(w.orgId, asks, 2))
    // Two sales a page: INV-49 and INV-50, then INV-51 and INV-52, asked for above the last one answered.
    expect(asks.map(a => [a.ask.after ?? null, a.ask.ids])).toEqual([[null, [String(w.ids.inv41)]], [String(w.ids.inv50), []]])
    expect([await Invoice.exists({ _id: w.ids.inv50 }), await Invoice.exists({ _id: w.ids.inv52 })].every(Boolean)).toBe(true)
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(7)
  }, 120_000)

  it('A: only while the org is written here, and never below Full: else lgrai.app is not asked, and the run waits', async () => {
    const w = await cloudWorld()
    const asks: any[] = []
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const st = async () => ((await NodeState.findById(`kept-import:${run.runId}`).lean()) as any)?.value
    link('control')
    expect(await keptImportTick(new Date(), cloudAt(w.orgId, asks))).toBe(0)
    expect([asks.length, (await st()).state, /Full/.test(String((await st()).error))]).toEqual([0, 'running', true])
    link('full')
    await OrgHome.updateOne({ orgId: w.oid }, { $set: { state: 'freezing' } }).exec()
    forgetAllHomes()
    expect(await keptImportTick(new Date(), cloudAt(w.orgId, asks))).toBe(0)
    expect([asks.length, (await st()).state, await Invoice.exists({ _id: w.ids.inv50 })]).toEqual([0, 'running', null])
    // Written here again: the same run goes on, and finishes.
    await OrgHome.updateOne({ orgId: w.oid }, { $set: { state: 'active' } }).exec()
    forgetAllHomes()
    expect((await runCloudToEnd(run.runId, cloudAt(w.orgId, asks))).state).toBe('done')
    expect(await Invoice.exists({ _id: w.ids.inv50 })).toBeTruthy()
  }, 120_000)

  it('A: a sale and a customer of another organization in lgrai.app\'s answer stay out, the sale listed as not this org\'s; the org\'s own sale beside them comes in', async () => {
    const w = await cloudWorld()
    const other = new mongoose.Types.ObjectId()
    const foreign = { sale: new mongoose.Types.ObjectId(), customer: new mongoose.Types.ObjectId() }
    const good = cloudAt(w.orgId)
    // lgrai.app's answer: of this org's sales INV-50 alone, and beside it a sale of another organization and the customer it names.
    const mixed = (async (url: unknown, init: any) => {
      const page = BSON.EJSON.parse(await (await good(String(url), init)).text(), { relaxed: false })
      const inv50 = page.sales.find((s: { _id: unknown }) => String(s._id) === String(w.ids.inv50))
      page.sales = [inv50, { ...inv50, _id: foreign.sale, orgId: other, invoiceNumber: `INV-${year}-00060`, contactId: foreign.customer }]
      page.named = { ...page.named, contacts: [...(page.named?.contacts ?? []), { _id: foreign.customer, orgId: other, companyName: 'A customer of another organization', type: 'customer', isActive: true }] }
      return new Response(BSON.EJSON.stringify(page, { relaxed: false }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const done = await runCloudToEnd(run.runId, mixed)
    const outcome = async (id: unknown) => FencedImportItem.findOne({ exportId: new mongoose.Types.ObjectId(run.runId), coll: 'invoices', docKey: String(id) }).lean()
    // The other organization's sale is listed under its own reason, and neither it nor its customer is in this server's database.
    expect(await outcome(foreign.sale)).toMatchObject({ outcome: 'skipped', reason: 'not_this_org', number: `INV-${year}-00060` })
    expect([await db().collection('invoices').findOne({ _id: foreign.sale }), await db().collection('contacts').findOne({ _id: foreign.customer })]).toEqual([null, null])
    expect([await db().collection('invoices').countDocuments({ orgId: other }), await db().collection('contacts').countDocuments({ orgId: other })]).toEqual([0, 0])
    // This org's sale came in and is booked, with the customer it names.
    expect(await outcome(w.ids.inv50)).toMatchObject({ outcome: 'imported' })
    expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.inv50 })).toBe(1)
    expect(await db().collection('contacts').findOne({ _id: w.ids.newCustomer })).toMatchObject({ companyName: 'Sold to after the disk went back' })
    expect(done.counts).toEqual({ imported: 4, 'skipped:not_this_org': 1 })
  }, 120_000)

  it('B: a run cut short right after a kept sale went in finishes at the next tick: booked once, and the series above its number', async () => {
    const w = await cloudWorld()
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const st = async () => ((await NodeState.findById(`kept-import:${run.runId}`).lean()) as any)?.value
    // The process dies right after INV-52, the highest number answered, was written: with its stock and its entries, or not at all.
    const restore = cutAfterInsert(w.ids.inv52)
    try {
      expect(await keptImportTick(new Date(), cloudAt(w.orgId))).toBe(0)
    } finally {
      restore()
    }
    expect([(await st()).state, Boolean(await Invoice.exists({ _id: w.ids.inv52 })), await StockMovement.exists({ orgId: w.oid, invoiceId: w.ids.inv52 })]).toEqual(['running', false, null])
    // The next tick finishes it, and books it once: one movement, its entry and its payment's, the shelf as after one run.
    const done = await runCloudToEnd(run.runId, cloudAt(w.orgId))
    expect(done.counts).toEqual({ imported: 5, 'skipped:held_here': 1, 'skipped:missing_reference': 1 })
    expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.inv52 })).toBe(1)
    // Its import's entry in the trail: one, written by the tick that finished it.
    expect(await importEntries(w.oid, run.runId)).toEqual({ [String(w.ids.inv50)]: 1, [String(w.ids.inv52)]: 1 })
    expect(await JournalEntry.countDocuments({ orgId: w.oid })).toBe(3)
    expect([await stockOf(w.oid, w.bolt._id, w.wh._id), await stockOf(w.oid, w.ids.nut, w.wh._id)]).toEqual([7, -3])
    // The series stands at its number, so the next invoice issued here takes a higher one.
    expect(Number(((await Sequence.findOne({ orgId: w.oid, prefix: 'SALES_DOC', year }).lean()) as any)?.lastNumber)).toBeGreaterThanOrEqual(52)
    const next = await getNextInvoiceNumber(w.orgId, 'outgoing', 'invoice')
    expect(Number(next.split('-').pop())).toBeGreaterThan(52)
  }, 120_000)

  it('B: a second run right after one that was cut short and finished asks with the sales it brought in, and brings in nothing', async () => {
    const w = await cloudWorld()
    const first = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const restore = cutAfterInsert(w.ids.inv52)
    try {
      await keptImportTick(new Date(), cloudAt(w.orgId))
    } finally {
      restore()
    }
    await runCloudToEnd(first.runId, cloudAt(w.orgId))
    const counted = async () => [await Invoice.collection.countDocuments({ orgId: w.oid } as any), await StockMovement.countDocuments({ orgId: w.oid }), await JournalEntry.countDocuments({ orgId: w.oid }), await stockOf(w.oid, w.bolt._id, w.wh._id)]
    const before = await counted()
    const asks: any[] = []
    const second = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const done = await runCloudToEnd(second.runId, cloudAt(w.orgId, asks))
    // This server's issued sales now hold what the first run brought in: lgrai.app answers only what stays out.
    expect(asks.map(a => a.ask.ids)).toEqual([[String(w.ids.inv41), String(w.ids.inv50), String(w.ids.inv52)]])
    expect(done.counts).toEqual({ 'skipped:held_here': 1, 'skipped:missing_reference': 1 })
    expect(await counted()).toEqual(before)
    // Still one import entry per sale, the one cut short included.
    expect(await importEntries(w.oid, first.runId)).toEqual({ [String(w.ids.inv50)]: 1, [String(w.ids.inv52)]: 1 })
  }, 120_000)

  it('T: a cloud too old to answer ends the run with nothing imported, says what to do first, and is not asked again', async () => {
    const w = await cloudWorld()
    const asks: any[] = []
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const st = async () => ((await NodeState.findById(`kept-import:${run.runId}`).lean()) as any)?.value
    // An earlier release of lgrai.app has no such route: its 404 is the API's own, with no code of the route's.
    expect(await keptImportTick(new Date(), cloudAnswering(404, { message: 'Not found' }, asks))).toBe(0)
    expect(await st()).toMatchObject({ state: 'ended', code: 'cloud_too_old', leaseUntil: null })
    expect(String((await st()).error)).toContain('lgrai.app must be updated first')
    const brought = [await Invoice.exists({ _id: w.ids.inv50 }), await db().collection('contacts').findOne({ _id: w.ids.newCustomer }), await FencedImportItem.countDocuments({ exportId: new mongoose.Types.ObjectId(run.runId) })]
    expect(brought).toEqual([null, null, 0])
    // The next tick asks nothing, even of a lgrai.app that would answer now.
    expect(await keptImportTick(new Date(), cloudAt(w.orgId, asks))).toBe(0)
    expect([asks.length, (await st()).state, await Invoice.exists({ _id: w.ids.inv50 })]).toEqual([1, 'ended', null])
  }, 120_000)

  it('T: a run lgrai.app has answered is never too old: after a cut, a 404 with no code of the route\'s leaves it waiting, and the next tick books the sale once', async () => {
    const w = await cloudWorld()
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const st = async () => ((await NodeState.findById(`kept-import:${run.runId}`).lean()) as any)?.value
    // lgrai.app answers the first page, and the process dies right after INV-52 went in: before its series, its stock and its entries.
    const restore = cutAfterInsert(w.ids.inv52)
    try {
      expect(await keptImportTick(new Date(), cloudAt(w.orgId))).toBe(0)
    } finally {
      restore()
    }
    // The next ask meets a 404 with no code of the route's, as a page in front of lgrai.app answers while it is rolled out.
    expect(await keptImportTick(new Date(), cloudAnswering(404, { message: 'Not found' }))).toBe(0)
    const waiting = await st()
    expect([waiting.state, waiting.code ?? null, waiting.endedAt ?? null, waiting.leaseUntil, waiting.answeredAt instanceof Date]).toEqual(['running', null, null, null, true])
    expect(String(waiting.error)).toContain('lgrai.app answered this run before')
    expect([Boolean(await Invoice.exists({ _id: w.ids.inv52 })), await StockMovement.exists({ orgId: w.oid, invoiceId: w.ids.inv52 })]).toEqual([false, null])
    // Once the route answers, the next tick finishes the run: the sale booked once, with its entry, and the series above its number.
    const done = await runCloudToEnd(run.runId, cloudAt(w.orgId))
    expect([done.state, done.counts]).toEqual(['done', { imported: 5, 'skipped:held_here': 1, 'skipped:missing_reference': 1 }])
    expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.inv52 })).toBe(1)
    expect(await JournalEntry.countDocuments({ orgId: w.oid })).toBe(3)
    expect(await importEntries(w.oid, run.runId)).toEqual({ [String(w.ids.inv50)]: 1, [String(w.ids.inv52)]: 1 })
    expect(Number(((await Sequence.findOne({ orgId: w.oid, prefix: 'SALES_DOC', year }).lean()) as any)?.lastNumber)).toBeGreaterThanOrEqual(52)
    expect(Number((await getNextInvoiceNumber(w.orgId, 'outgoing', 'invoice')).split('-').pop())).toBeGreaterThan(52)
  }, 120_000)

  it('T: a 404 of the route\'s own, a 409, a 500 and a dropped line each leave the run waiting; it finishes once the route answers', async () => {
    const w = await cloudWorld()
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const st = async () => ((await NodeState.findById(`kept-import:${run.runId}`).lean()) as any)?.value
    const failures: Array<[number, unknown]> = [
      [404, { code: 'not_found', message: 'No such organization here.' }],
      [409, { code: 'reconciling', message: 'A reconcile of this org is running.' }],
      [500, { message: 'Internal error' }],
      [0, null],
    ]
    for (const [status, body] of failures) {
      expect(await keptImportTick(new Date(), cloudAnswering(status, body))).toBe(0)
      const now = await st()
      expect([status, now.state, now.code ?? null, now.leaseUntil, Boolean(now.error)]).toEqual([status, 'running', null, null, true])
    }
    expect(await Invoice.exists({ _id: w.ids.inv50 })).toBeNull()
    expect((await runCloudToEnd(run.runId, cloudAt(w.orgId))).state).toBe('done')
    expect(await Invoice.exists({ _id: w.ids.inv50 })).toBeTruthy()
  }, 120_000)

  it('Q: asked for on the org\'s server at Full: one run and one entry in the trail; each refusal writes nothing', async () => {
    const w = await cloudWorld()
    const by = { id: String(w.admin._id) }
    const written = async () => [(await cloudRuns(w.orgId)).length, await NodeState.countDocuments({ _id: `kept-cloud:${w.orgId}` }), await AuditLog.countDocuments({ orgId: w.oid, entityType: 'kept_sales' })]
    // Refused: no such org; the org written elsewhere than here; a link below Full.
    expect((await captureRejection(requestCloudKeptImport('no-such-org', by)))?.code).toBe('not_found')
    await OrgHome.collection.updateOne({ orgId: w.oid }, { $set: { state: 'frozen' } })
    forgetAllHomes()
    expect((await captureRejection(requestCloudKeptImport(w.orgId, by)))?.code).toBe('org_home_elsewhere')
    await OrgHome.collection.updateOne({ orgId: w.oid }, { $set: { state: 'active' } })
    forgetAllHomes()
    link('control')
    expect((await captureRejection(requestCloudKeptImport(w.orgId, by)))?.code).toBe('not_full')
    link('full')
    expect(await written()).toEqual([0, 0, 0])
    // Asked: one run, requested by this admin, and its entry in the org's trail under the run's id.
    const run = await requestCloudKeptImport(w.orgId, by)
    expect(run).toMatchObject({ orgId: w.orgId, source: 'cloud', state: 'requested', requestedBy: by.id })
    expect(await cloudRuns(w.orgId)).toEqual([{ runId: run.runId, state: 'requested' }])
    const entry = { orgId: w.oid, action: 'import', module: 'admin', entityType: 'kept_sales', entityId: new mongoose.Types.ObjectId(run.runId), entityName: 'kept by lgrai.app\'s copy' }
    expect(await AuditLog.countDocuments(entry)).toBe(1)
    // While it is live, another ask is refused and writes nothing.
    const before = await written()
    expect((await captureRejection(requestCloudKeptImport(w.orgId, by)))?.code).toBe('already_running')
    expect(await written()).toEqual(before)
  }, 120_000)

  it('Q: one run however many ask at once; an ask stopped between its writes is taken over; a finished run lets a new one be asked for', async () => {
    const w = await cloudWorld()
    const by = { id: String(w.admin._id) }
    // Two asks started together: one run, and one refusal.
    const both = await Promise.allSettled([requestCloudKeptImport(w.orgId, by), requestCloudKeptImport(w.orgId, by)])
    expect(both.map(s => (s.status === 'fulfilled' ? 'asked' : s.reason?.code)).sort()).toEqual(['already_running', 'asked'])
    const runs = await cloudRuns(w.orgId)
    expect(runs.map(r => r.state)).toEqual(['requested'])
    // Once it is done, the next ask makes a new run, under an id of its own.
    await runCloudToEnd(runs[0].runId, cloudAt(w.orgId))
    const second = await requestCloudKeptImport(w.orgId, by)
    expect(second.runId).not.toBe(runs[0].runId)
    // An ask that stopped right after it moved the org's marker, before it wrote its run: the marker names a run
    // that does not exist. The next ask takes it over and writes that run.
    await NodeState.updateOne({ _id: `kept-import:${second.runId}` }, { $set: { 'value.state': 'ended' } })
    const stopped = String(new mongoose.Types.ObjectId())
    await NodeState.updateOne({ _id: `kept-cloud:${w.orgId}` }, { $set: { 'value.runId': stopped } })
    const third = await requestCloudKeptImport(w.orgId, by)
    expect(third.runId).toBe(stopped)
    expect((await cloudRuns(w.orgId)).map(r => r.state).sort()).toEqual(['done', 'ended', 'requested'])
  }, 120_000)

  it('Q: the route: the org\'s admin on its server asks, a member 403, no one 401, lgrai.app 404; the run is listed, with its counts once it ran', async () => {
    const w = await cloudWorld()
    const app = new Elysia().use(serverStatusController)
    const member = await createTestUser(w.oid, { email: 'member@cloud.test', role: 'member' })
    const call = async (method: string, path: string, session?: string) => {
      const res = await app.handle(new Request(`http://localhost/org/${w.orgId}/server${path}`, { method, headers: session ? { authorization: `Bearer ${session}` } : {} }))
      return { status: res.status, json: (await res.json().catch(() => ({}))) as PageAnswer }
    }
    const admin = await sessionOf(w.orgId, w.admin, 'admin')
    expect((await call('POST', '/kept/from-cloud')).status).toBe(401)
    expect((await call('POST', '/kept/from-cloud', await sessionOf(w.orgId, member, 'member'))).status).toBe(403)
    expect(await cloudRuns(w.orgId)).toEqual([])
    const asked = await call('POST', '/kept/from-cloud', admin)
    const runId = String(asked.json.import?.runId)
    expect([asked.status, asked.json.import]).toEqual([200, { runId, state: 'requested', requestedAt: expect.any(String) }])
    const again = await call('POST', '/kept/from-cloud', admin)
    expect([again.status, again.json.code]).toEqual([409, 'already_running'])
    // Listed under `cloud`; `kept`, the re-seeds' copies, as it was.
    const listed = await call('GET', '/kept', admin)
    expect([listed.status, listed.json.kept, listed.json.cloud?.map(r => [r.runId, r.state, r.counts])]).toEqual([200, [], [[runId, 'requested', null]]])
    // The tick runs it to its end against lgrai.app; the listing shows what it brought in and what it left.
    await runCloudToEnd(runId, cloudAt(w.orgId))
    const ran = (await call('GET', '/kept', admin)).json.cloud?.[0]
    expect(ran).toMatchObject({ runId, state: 'done', counts: { imported: 5, 'skipped:held_here': 1, 'skipped:missing_reference': 1 }, error: null, code: null, endedAt: null })
    expect(ran?.left.map(l => [l.reason, l.number])).toEqual([['held_here', `INV-${year}-00049`], ['missing_reference', `INV-${year}-00051`]])
    // lgrai.app has no such page.
    Object.assign(config.node, { role: 'global' })
    await OrgHome.deleteMany({}).exec()
    forgetAllHomes()
    expect((await call('POST', '/kept/from-cloud', admin)).status).toBe(404)
  }, 120_000)

  it('W: on this server a detail names this server; where lgrai.app runs the same code it names lgrai.app, as always; the codes are the same', async () => {
    const w = await cloudWorld()
    // A sale only the copy kept, naming a customer neither this server nor the copy holds.
    const kept41 = await cloudDb().collection('invoices').findOne({ _id: w.ids.inv41 })
    const ghostSale = { ...kept41, _id: oid(), invoiceNumber: `INV-${year}-00053`, contactId: oid() }
    await cloudDb().collection('invoices').insertOne(ghostSale)
    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    await runCloudToEnd(run.runId, cloudAt(w.orgId))
    // Read before any matcher: Bun's `toMatchObject` writes an asymmetric matcher into the object it checks.
    const named = (await cloudKeptOf(w.orgId))[0]?.left.find(l => l.number === `INV-${year}-00053`)
    const onServer = String(named?.detail)
    expect([named?.outcome, named?.reason]).toEqual(['skipped', 'missing_reference'])
    expect(onServer).toMatch(/^it names .+, which this server does not hold$/)
    expect(onServer.includes('lgrai.app')).toBe(false)
    // A sale whose id this server holds, changed since the cutoff: `same_id`, and this server named.
    const runId = new mongoose.Types.ObjectId(run.runId)
    const ctx: Ctx = { orgId: w.orgId, org: w.oid, runId, source: { kind: 'cloud_kept', runId, nodeId: NODE }, by: String(w.admin._id), at: new Date() }
    const held = { outcome: 'skipped', reason: 'same_id', number: `INV-${year}-00041` }
    expect(await importSale(ctx, kept41)).toEqual({ ...held, detail: 'this server holds this document, changed since the cutoff' })
    // Where lgrai.app runs the same code, both details are what they have always been there.
    Object.assign(config.node, { role: 'global' })
    expect(await importSale(ctx, kept41)).toEqual({ ...held, detail: 'lgrai.app holds this document, changed since the cutoff' })
    const missing = { outcome: 'skipped', reason: 'missing_reference', number: `INV-${year}-00053` }
    const onCloud = onServer.replace('this server', 'lgrai.app')
    expect(onCloud).toMatch(/^it names contacts [0-9a-f]{24}, which lgrai\.app does not hold$/)
    expect(await importSale(ctx, ghostSale)).toEqual({ ...missing, detail: onCloud })
  }, 120_000)

  it('D: what this server journals of the import reaches lgrai.app\'s copy and leaves the two sides\' digests equal, so a move back can finish', async () => {
    const w = await cloudWorld(false)
    const copy = cloudDb()
    // Global's records of the org and of this server, as `invoice-number-parts-mirror.flow` keeps them.
    await copy.collection('org_homes').updateOne({ orgId: w.oid }, { $setOnInsert: { home: NODE, epoch: 1, state: 'active' } }, { upsert: true })
    await copy.collection('nodes').updateOne({ _id: NODE }, { $set: { status: 'active', linkLevel: 'full' }, $addToSet: { orgIds: w.oid } }, { upsert: true })
    // This server captures its writes as a server at Full does: its change stream from now on, and the org seeded.
    Object.assign(config.replication, { capture: true })
    expect(await captureTick()).toEqual({ tailing: true, enabled: 1 })
    // What a move back compares: lgrai.app's copy against this server.
    const mismatch = async () => digestMismatch(await homeDigests(copy, w.oid), await homeDigests(db(), w.oid))
    expect(await mismatch()).toContain('invoices')

    const run = await queueCloudKeptRun(w.orgId, { id: String(w.admin._id) })
    const done = await runCloudToEnd(run.runId, cloudAt(w.orgId))
    expect(done.state).toBe('done')
    // Both sales, the customer, the article and its category; nothing left for a person.
    expect(done.counts).toEqual({ imported: 5 })
    expect(await Invoice.countDocuments({ _id: { $in: [w.ids.inv50, w.ids.inv52] } })).toBe(2)
    // What the import wrote here is not on the copy until its pages are applied there.
    expect(await mismatch()).not.toEqual([])

    const results = await settleCloud(w.oid, async () => (await mismatch()).length === 0)
    expect(results.length).toBeGreaterThan(0)
    expect(results.every(r => r.ok)).toBe(true)
    expect(await mismatch()).toEqual([])
    // The two kept sales on the copy are this server's, byte for byte.
    for (const id of [w.ids.inv50, w.ids.inv52]) expect(await cloudBytesOf('invoices', id)).toBe(await bytesOf('invoices', id))
  }, 120_000)
})
