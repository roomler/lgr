import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { orgYearNow, createTestAccount, createTestContact, createTestOrg, createTestProduct, createTestStockLevel, createTestUser, createTestWarehouse } from '../helpers/factories'
import { heldAtPromotion, keepHeld } from 'services/biz/move/promotion-held.service'
import { captureRejection } from '../helpers/capture-rejection'
import { stopInTheHandOf } from '../helpers/stop-mid-import'
import { haltSchedulers, forgetHalt } from 'services/scheduler/registry'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { AuditLog, FencedExport, FencedImportItem, Invoice, Journal, JournalEntry, OrgHome, OrgMove, POSSession, PostingJob, PromotionHeld, Sequence, StockLevel, StockMovement } from 'db/models'
import { withNumberParts } from 'db/plugins/invoice-number-parts'
import { forgetAllHomes } from 'db/home/home'
import { fencedExportPath, fencedExportsOf, receiveFencedChunk, writeFencedExport } from 'services/biz/move/fenced-export.service'
import { disk } from 'services/biz/move/fenced-files'
import { bookingOf, fencedImportTick, finishRun, requestFencedImport, runImportBatch, type Hold } from 'services/biz/move/fenced-import.service'
import { receiptBillingState } from 'services/biz/receipt-bill.service'
import { freezeRefusal, receiptInDoubt } from 'services/biz/cash-register/payment-receipt.service'; import { settleInDoubt } from 'services/biz/cash-register/settle.service'; import { deviceless, finishInterruptedDocuments } from 'api/src/invoicing/lib/cash-register-till'

/**
 * The audited import of a fenced export (FR-20.84, plan step P3-6e, second half): a replaced
 * server's sales, kept as they were and booked on lgrai.app, the rest listed for a person.
 *
 * The export is the real one: written by `writeFencedExport` from a second database playing the
 * site, and received by `receiveFencedChunk`.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, upload: config.upload.dir }
const NODE = 'master-fencedimporttest'
let root = ''
let siteDbName = ''
let n = 0

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  await teardownTestDB()
}, 60_000)
beforeEach(() => {
  ;(config.node as any).role = 'global'
  root = mkdtempSync(join(tmpdir(), 'lgr-fi-'))
  siteDbName = `site_fi_${++n}`
})
afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.upload as any).dir = saved.upload
  Object.assign(disk, room)
  forgetAllHomes()
  await (mongoose.connection as any).client.db(siteDbName).dropDatabase().catch(() => {})
  if (root) rmSync(root, { recursive: true, force: true })
  await clearCollections()
}, 60_000)

const db = () => mongoose.connection.db as any
const room = { ...disk }
const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' })
const oid = () => new mongoose.Types.ObjectId()
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const year = orgYearNow()
const line = (productId: unknown, warehouseId: unknown, quantity: number, unitPrice = 10) => ({
  _id: oid(), productId, warehouseId, description: 'goods', quantity, unit: 'pcs', unitPrice, discount: 0, taxRate: 20,
  taxAmount: +(quantity * unitPrice * 0.2).toFixed(2), lineTotal: +(quantity * unitPrice * 1.2).toFixed(2),
})

/**
 * lgrai.app after a promotion, and what the replaced server did after the cutoff, as its export.
 * `more` adds documents the site held beside the usual ones.
 */
async function world(o: { deadReceipt?: boolean; deadFiscal?: Record<string, unknown>; deadNumber?: string; deadStorno?: Record<string, unknown>; deadRefund?: boolean; more?: (r: any) => Record<string, any[]>; alsoHere?: (r: any) => Record<string, any[]>; noList?: boolean; everything?: boolean } = {}) {
  const org = await createTestOrg({ slug: `fenced-import-${n}` } as any)
  const orgId = org._id as any
  const admin = await createTestUser(orgId, { role: 'admin' } as any)
  const customer = await createTestContact(orgId, { companyName: 'Customer from before', type: 'customer' } as any)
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
  // What lgrai.app did after the promotion: an invoice numbered 42, a draft numbered 3, a movement SM-…-00007.
  const ours42 = oid()
  await db().collection('invoices').insertMany([
    { _id: ours42, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00042`, status: 'sent', issueDate: new Date(), contactId: customer._id, currency: 'EUR', total: 12, subtotal: 10, taxTotal: 2, lines: [], payments: [] },
    { _id: oid(), orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `DRF-INV-${year}-00003`, status: 'draft', issueDate: new Date(), contactId: customer._id, currency: 'EUR', total: 0, lines: [], payments: [] },
  ])
  await db().collection('stockmovements').insertOne({ _id: oid(), orgId, movementNumber: `SM-${year}-00007`, type: 'adjustment', status: 'confirmed', date: new Date(), lines: [] })
  await Sequence.collection.insertMany([
    { orgId, prefix: 'SALES_DOC', year, lastNumber: 42 },
    { orgId, prefix: 'DRAFT_INV', year, lastNumber: 3 },
  ] as any)

  // ── the site, in its own database ──
  const site = (mongoose.connection as any).client.db(siteDbName)
  const ids = {
    newCustomer: oid(), newProduct: oid(), session: oid(), invoice50: oid(), cashSale: oid(), draft: oid(), clash: oid(),
    missing: oid(), paid52: oid(), saleMovement: oid(), receipt: oid(), doc: oid(), audit: oid(), je: oid(), gone: oid(), payment: oid(), held: oid(), dead: oid(), deadStorno: oid(),
  }
  const at = new Date()
  const newCustomer = { _id: ids.newCustomer, orgId, companyName: 'Sold to after the cutoff', type: 'customer', isActive: true }
  const newProduct = { _id: ids.newProduct, orgId, name: 'Nut M8', sku: `NUT-${n}`, sellingPrice: 10, taxRate: 20, isActive: true }
  const session = { _id: ids.session, orgId, sessionNumber: 'POS-2026-000009', status: 'closed', warehouseId: wh._id, cashierId: admin._id, openedAt: at, closedAt: at, openingBalance: 0, closingBalance: 36, totalSales: 36, totalCash: 36, journalEntryId: ids.je }
  const invoice50 = { _id: ids.invoice50, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00050`, status: 'sent', issueDate: at, createdAt: at, contactId: ids.newCustomer, currency: 'EUR', exchangeRate: 1, subtotal: 20, taxTotal: 4, total: 24, amountPaid: 0, amountDue: 24, lines: [line(bolt._id, wh._id, 2)], payments: [], journalEntryId: ids.je }
  const cashSale = {
    _id: ids.cashSale, orgId, type: 'cash_sale', direction: 'outgoing', invoiceNumber: `CS-${year}-00010`, status: 'paid', issueDate: at, currency: 'EUR', exchangeRate: 1, subtotal: 30, taxTotal: 6, total: 36, amountPaid: 36, amountDue: 0,
    lines: [line(ids.newProduct, wh._id, 3)], payments: [{ _id: oid(), method: 'cash', amount: 36, date: at }],
    register: {
      origin: 'pos', sessionId: ids.session, warehouseId: wh._id, unp: 'ED123456-0001-0000007', fiscal: { mode: 'fiscal', state: 'printed' }, movementId: ids.saleMovement, sessionTotalsApplied: true,
      ...(o.deadStorno ? { stornoState: 'full', stornoedBy: [ids.deadStorno] } : {}),
    },
    completedAt: at,
  }
  const draft = { _id: ids.draft, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `DRF-INV-${year}-00003`, status: 'draft', issueDate: at, contactId: customer._id, currency: 'EUR', total: 0, lines: [], payments: [] }
  const clash = { _id: ids.clash, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00042`, status: 'sent', issueDate: at, contactId: customer._id, currency: 'EUR', total: 12, lines: [line(bolt._id, wh._id, 1)], payments: [] }
  const missing = { _id: ids.missing, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00051`, status: 'sent', issueDate: at, contactId: customer._id, currency: 'EUR', total: 12, lines: [line(oid(), wh._id, 1)], payments: [] }
  const paid52 = { _id: ids.paid52, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00052`, status: 'paid', issueDate: at, contactId: customer._id, currency: 'EUR', exchangeRate: 1, subtotal: 10, taxTotal: 2, total: 12, amountPaid: 12, amountDue: 0, lines: [line(bolt._id, wh._id, 1)], payments: [{ _id: ids.payment, method: 'bank_transfer', amount: 12, date: at, journalEntryId: ids.je }] }
  const saleMovement = { _id: ids.saleMovement, orgId, movementNumber: `SM-${year}-00099`, type: 'dispatch', status: 'completed', date: at, invoiceId: ids.cashSale, lines: [] }
  const receipt = { _id: ids.receipt, orgId, movementNumber: `SM-${year}-00007`, type: 'receipt', status: 'completed', date: at, toWarehouseId: wh._id, lines: [{ productId: bolt._id, quantity: 5, unitCost: 4, totalCost: 20 }] }
  const content = randomBytes(2000)
  const rel = `${String(orgId)}/docs/2026-10-27/late.pdf`
  const doc = { _id: ids.doc, orgId, docType: 'invoice', docNumber: 'late', docDate: '2026-10-27', originalName: 'late.pdf', currentPath: rel, currentChecksum: sha(content), version: 1, mimeType: 'application/pdf', size: content.length, status: 'uploaded', uploadedAt: at }
  const audit = { _id: ids.audit, orgId, userId: admin._id, action: 'create', module: 'invoicing', entityType: 'invoice', entityId: ids.invoice50, entityName: `INV-${year}-00050`, createdAt: at }
  const je = { _id: ids.je, orgId, entryNumber: `JE-${year}-00009`, date: at, lines: [] }
  await site.collection('contacts').insertOne(newCustomer)
  await site.collection('products').insertOne(newProduct)
  await site.collection('possessions').insertOne(session)
  const added = o.more?.({ orgId, wh, bolt, customer, at, ids }) ?? {}
  await site.collection('invoices').insertMany([invoice50, cashSale, draft, clash, missing, paid52, ...(added.invoices ?? [])])
  await site.collection('stockmovements').insertMany([saleMovement, receipt, ...(added.stockmovements ?? [])])
  for (const [coll, docs] of Object.entries(added)) if (!['invoices', 'stockmovements'].includes(coll) && docs.length) await site.collection(coll).insertMany(docs)
  await site.collection('docfiles').insertOne(doc)
  await site.collection('auditlogs').insertOne(audit)
  await site.collection('journalentries').insertOne(je)
  const dead = { _id: ids.dead, orgId, type: o.deadRefund ? 'payment_storno' : 'payment_receipt', direction: 'outgoing', invoiceNumber: o.deadNumber ?? `CS-${year}-00011`, status: 'paid', issueDate: at, createdAt: at, currency: 'EUR', exchangeRate: 1, total: 24, paymentMethod: 'cash', payments: [{ _id: oid(), date: at, method: 'cash', amount: 24 }], leaseUntil: at, register: { origin: 'invoice', sessionId: ids.session, warehouseId: wh._id, ...(o.deadRefund ? { refundOf: ids.held, refundOfNumber: `INV-${year}-00053`, storno: { originalId: ids.gone, originalUnp: 'ED123456-0001-0000001', originalReceiptNumber: '0000101', reason: 'customer_return' } } : { paidInvoiceId: ids.held, paidInvoiceNumber: `INV-${year}-00053` }), unp: 'ED123456-0001-0000008', tendered: { method: 'cash', amount: 24, date: at }, fiscal: o.deadFiscal ?? { mode: 'fiscal', state: 'pending', attemptedAt: at, counterBefore: 7 } } }; if (o.deadReceipt) await site.collection('invoices').insertMany([{ ...invoice50, _id: ids.held, invoiceNumber: `INV-${year}-00053`, receiptHolds: [{ receiptId: ids.dead, amount: 24 }] }, dead]); const journal: Array<[string, unknown, string?]> = [
    ['contacts', ids.newCustomer], ['products', ids.newProduct], ['possessions', ids.session],
    ['invoices', ids.invoice50], ['invoices', ids.cashSale], ['invoices', ids.draft], ['invoices', ids.clash], ['invoices', ids.missing], ['invoices', ids.paid52],
    ['stockmovements', ids.saleMovement], ['stockmovements', ids.receipt], ['docfiles', ids.doc], ['auditlogs', ids.audit], ['journalentries', ids.je],
    ...Object.entries(added).flatMap(([coll, docs]) => docs.map((d: any) => [coll, d._id] as [string, unknown])),
    ['contacts', ids.gone, 'delete'], ...(o.deadReceipt ? [['invoices', ids.held], ['invoices', ids.dead]] as Array<[string, unknown]> : []),
  ]
  if (o.deadStorno) {
    await site.collection('invoices').insertOne({
      _id: ids.deadStorno, orgId, type: 'cash_storno', direction: 'outgoing', invoiceNumber: o.deadNumber ?? `CS-${year}-00012`, status: 'paid', issueDate: at, createdAt: at, currency: 'EUR', exchangeRate: 1,
      subtotal: 30, taxTotal: 6, total: 36, amountPaid: 36, amountDue: 0, lines: [line(ids.newProduct, wh._id, 3)], payments: [{ _id: oid(), date: at, method: 'cash', amount: 36 }], relatedInvoiceId: ids.cashSale, leaseUntil: at,
      register: { origin: 'pos', sessionId: ids.session, warehouseId: wh._id, unp: 'ED123456-0001-0000009', isFiscal: true, fiscal: o.deadStorno, storno: { originalId: ids.cashSale, reason: 'customer_return' } },
    })
    journal.push(['invoices', ids.deadStorno])
  }
  await site.collection('repl_journal').insertMany(journal.map(([coll, docId, op], i) => ({ orgId, coll, docId, seq: 11 + i, op: op ?? 'upsert', changedFields: [], clusterTime: at, journalEpoch: 1, updatedAt: at })))
  await site.collection('repl_orgs').insertOne({ orgId, enabled: true, seq: 11 + journal.length, pages: [] })
  ;(config.upload as any).dir = join(root, 'site')
  mkdirSync(dirname(join(root, 'site', ...rel.split('/'))), { recursive: true })
  writeFileSync(join(root, 'site', ...rel.split('/')), content)

  // What lgrai.app's copy held when the promotion made it the home: the contact the site then deleted, and the test's own.
  await db().collection('contacts').insertOne({ _id: ids.gone, orgId, companyName: 'Deleted at the site', type: 'customer', isActive: true })
  for (const [coll, docs] of Object.entries(o.alsoHere?.({ orgId, wh, bolt, customer, at, ids, added }) ?? {})) if (docs.length) await db().collection(coll).insertMany(docs)

  // The promotion, and its export received on lgrai.app.
  const move: any = (await OrgMove.create({ orgId, kind: 'promote', state: 'verifying', from: NODE, to: 'global', epochFrom: 1, epochTo: 2, startedBy: admin._id, startedAt: at, endedAt: at, fenceCutoff: 10, fenceJournalEpoch: 1, allowMissing: [] } as any)).toObject()
  const held = o.noList ? null : await keepHeld(move)
  await OrgMove.updateOne({ _id: move._id }, { $set: { state: 'done', ...(held ? { held: { at: held.at, documents: held.documents, list: held.list } } : {}) } })
  const local = join(root, 'export.ndjson.zst')
  const w = await writeFencedExport(site, { orgId, nodeId: NODE, moveId: String(move._id), cutoff: 10, journalEpoch: 1, ...(o.everything ? { everything: true } : {}) }, local)
  ;(config.upload as any).dir = join(root, 'global')
  const r = await receiveFencedChunk(NODE, String(move._id), { offset: 0, size: w.size, sha256: w.sha256 }, readFileSync(local))
  expect(r.state).toBe('received')
  const ex: any = await FencedExport.findOne({ moveId: move._id }).lean()
  return { orgId: String(orgId), oid: orgId, admin, customer, wh, bolt, ids, ours42, ex, content, rel, sales, bank }
}

/** The import's ticks, until it is done. */
async function runToEnd(exportId: unknown) {
  for (let i = 0; i < 20; i++) {
    await fencedImportTick()
    const row: any = await FencedExport.findById(exportId).lean()
    if (row?.import?.state === 'done') return row
  }
  throw new Error('the import never finished')
}

const stockOf = async (orgId: unknown, productId: unknown, warehouseId: unknown) => Number(((await StockLevel.findOne({ orgId, productId, warehouseId }).lean()) as any)?.quantity ?? 0)

describe('the audited import of a fenced export (FR-20.84)', () => {
  it('brings the sales in as they were, books them on lgrai.app, and leaves the rest for a person', async () => {
    const w = await world()
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    const done = await runToEnd(w.ex._id)
    const outcome = async (coll: string, id: unknown) => ((await FencedImportItem.findOne({ exportId: w.ex._id, coll, docKey: String(id) }).lean()) as any)
    // ── kept as it was, with where it came from ──
    const inv: any = await Invoice.collection.findOne({ _id: w.ids.invoice50 } as any)
    expect(inv).toMatchObject({ invoiceNumber: `INV-${year}-00050`, status: 'sent', total: 24, contactId: w.ids.newCustomer })
    expect(inv.importedFrom).toMatchObject({ kind: 'fenced_export', nodeId: NODE, exportId: w.ex._id, moveId: w.ex.moveId })
    expect(String(inv.importedFrom.by)).toBe(String(w.admin._id))
    // The customer it names came with it.
    expect(await db().collection('contacts').findOne({ _id: w.ids.newCustomer })).toMatchObject({ companyName: 'Sold to after the cutoff' })
    // ── booked here: stock, its entry, the payment's entry ──
    const dispatch: any = await StockMovement.findOne({ orgId: w.oid, invoiceId: w.ids.invoice50 }).lean()
    expect(dispatch).toMatchObject({ type: 'dispatch', status: 'completed' })
    expect(String(inv.journalEntryId)).not.toBe(String(w.ids.je))
    expect(await JournalEntry.exists({ _id: inv.journalEntryId })).toBeTruthy()
    const paid: any = await Invoice.collection.findOne({ _id: w.ids.paid52 } as any)
    expect(paid.payments[0].journalEntryId && String(paid.payments[0].journalEntryId) !== String(w.ids.je)).toBe(true)
    expect(await JournalEntry.exists({ _id: paid.payments[0].journalEntryId })).toBeTruthy()
    // 10 − 2 (INV-50) − 1 (INV-52) − 1 (the INV-42 issued twice: the goods left all the same) + 5 (the
    // delivery) = 11; the nut went below zero, as the shelf did.
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(11)
    expect(await stockOf(w.oid, w.ids.newProduct, w.wh._id)).toBe(-3)
    // ── a till sale: its stock here, its session journaled at its close ──
    const cs: any = await Invoice.collection.findOne({ _id: w.ids.cashSale } as any)
    expect(cs.register).toMatchObject({ origin: 'pos', unp: 'ED123456-0001-0000007', fiscal: { state: 'printed' } })
    expect(String(cs.register.movementId)).not.toBe(String(w.ids.saleMovement))
    expect(await StockMovement.exists({ _id: cs.register.movementId, invoiceId: w.ids.cashSale })).toBeTruthy()
    const session: any = await POSSession.findById(w.ids.session).lean()
    expect(session.journalEntryId && String(session.journalEntryId) !== String(w.ids.je)).toBe(true)
    // ── a delivery of its own: confirmed here, under the next number (lgrai.app had used 00007) ──
    const receipt: any = await StockMovement.collection.findOne({ _id: w.ids.receipt } as any)
    expect(receipt.status).toBe('completed')
    expect(receipt.movementNumber).not.toBe(`SM-${year}-00007`)
    expect(receipt.importedFrom.number).toBe(`SM-${year}-00007`)
    // ── a draft whose number lgrai.app used: the next draft number, the site's kept ──
    const draft: any = await Invoice.collection.findOne({ _id: w.ids.draft } as any)
    expect(draft.invoiceNumber).toBe(`DRF-INV-${year}-00004`)
    expect(draft.importedFrom.number).toBe(`DRF-INV-${year}-00003`)
    // #929: the site wrote no running number (an older server); the import derives it from the number it KEPT.
    expect(draft).toMatchObject({ numberHead: `DRF-INV-${year}`, numberSeq: 4 })
    expect(await Invoice.collection.findOne({ _id: w.ids.invoice50 } as any)).toMatchObject({ numberHead: `INV-${year}`, numberSeq: 50 })
    // ── the document and its file, where the row says; the site's trail ──
    expect(await db().collection('docfiles').findOne({ _id: w.ids.doc })).toBeTruthy()
    expect(sha(readFileSync(join(root, 'global', ...w.rel.split('/'))))).toBe(sha(w.content))
    expect(await AuditLog.exists({ _id: w.ids.audit })).toBeTruthy()
    // ── left for a person, each with why ──
    // AC 51: a number issued twice. Both are on paper, so both are in the books: the site's under its
    // number, flagged with lgrai.app's (the later is corrected by a credit note and a re-issue).
    const clash: any = await Invoice.collection.findOne({ _id: w.ids.clash } as any)
    expect([clash?.invoiceNumber, String(clash?.numberClash?.withId), clash?.numberClash?.source]).toEqual([`INV-${year}-00042`, String(w.ours42), 'fenced_export'])
    expect(await outcome('invoices', w.ids.clash)).toMatchObject({ outcome: 'imported', reason: 'number_clash', number: `INV-${year}-00042` })
    expect(await Invoice.exists({ _id: w.ids.missing })).toBeNull()
    expect(await outcome('invoices', w.ids.missing)).toMatchObject({ outcome: 'skipped', reason: 'missing_reference' })
    expect(await outcome('stockmovements', w.ids.saleMovement)).toMatchObject({ outcome: 'skipped', reason: 'made_by_its_sale' })
    expect(await outcome('journalentries', w.ids.je)).toMatchObject({ outcome: 'skipped', reason: 'not_imported_kind' })
    expect(await outcome('contacts', `deleted:${String(w.ids.gone)}`)).toMatchObject({ outcome: 'skipped', reason: 'deletion' })
    expect(await JournalEntry.exists({ _id: w.ids.je })).toBeNull()
    // ── numbering goes on above what was imported ──
    const seq = async (prefix: string, y = year) => Number(((await Sequence.findOne({ orgId: w.oid, prefix, year: y }).lean()) as any)?.lastNumber ?? 0)
    expect(await seq('SALES_DOC')).toBe(52)
    expect(await seq('CASH_SALE')).toBe(10)
    expect(await seq('UNP-ED123456', 0)).toBe(7)
    // ── done, counted, and the review says what became of each sale ──
    expect(done.import.counts).toMatchObject({ 'imported': expect.any(Number), 'imported:number_clash': 1, 'skipped:missing_reference': 1, 'skipped:made_by_its_sale': 1, 'skipped:not_imported_kind': 1, 'skipped:deletion': 1 })
    const [review] = await fencedExportsOf(w.orgId)
    const by = Object.fromEntries(review.legal.map(l => [l.number, l]))
    expect(by[`INV-${year}-00050`]).toMatchObject({ onGlobal: 'absent', imported: { outcome: 'imported' } })
    expect(by[`INV-${year}-00042`]).toMatchObject({ onGlobal: 'collision', imported: { outcome: 'imported', reason: 'number_clash' } })
    expect(review).toMatchObject({ nodeName: null, import: { state: 'done' } })
    expect(await AuditLog.exists({ orgId: w.oid, entityType: 'fenced_export', action: 'import', entityId: w.ex._id })).toBeTruthy()
  }, 120_000)

  it('a receipt whose request died on the site arrives for a person to settle: its device stayed behind', async () => {
    const w = await world({ deadReceipt: true })
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)

    const receipt: any = await Invoice.collection.findOne({ _id: w.ids.dead } as any)
    expect(receipt.register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
    expect(receipt.leaseUntil).toBeUndefined()
    // Its hold came with its invoice, and a person can now see why, and let go of it.
    const held = String(w.ids.held)
    expect(await receiptInDoubt(w.orgId, held)).toMatchObject({ invoiceNumber: `CS-${year}-00011` })
    expect(await freezeRefusal(w.orgId, held)).toMatchObject({ code: 'receipt_in_doubt' })
    const settled = await settleInDoubt(deviceless(w.orgId, { id: String(w.admin._id), operatorCode: '0001' } as any), String(w.ids.dead), { printed: false })
    expect(settled.status).toBe('voided')
    expect(((await Invoice.collection.findOne({ _id: w.ids.held } as any)) as any).receiptHolds ?? []).toHaveLength(0)
    expect(await freezeRefusal(w.orgId, held)).toBeNull()
  })

  it('a refund\'s storno that died on the site arrives the same way: held, its hold on the credit note, for a person to let go of', async () => {
    const w = await world({ deadReceipt: true, deadRefund: true })
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)

    const storno: any = await Invoice.collection.findOne({ _id: w.ids.dead } as any)
    expect(storno.type).toBe('payment_storno')
    expect(storno.register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
    expect(storno.leaseUntil).toBeUndefined()
    const held = String(w.ids.held)
    expect(await receiptInDoubt(w.orgId, held)).toMatchObject({ invoiceNumber: `CS-${year}-00011` })
    const settled = await settleInDoubt(deviceless(w.orgId, { id: String(w.admin._id), operatorCode: '0001' } as any), String(w.ids.dead), { printed: false })
    expect(settled.status).toBe('voided')
    expect(((await Invoice.collection.findOne({ _id: w.ids.held } as any)) as any).receiptHolds ?? []).toHaveLength(0)
  })

  it('a storno settled not printed that stopped before its void books nothing: `failed` and still `paid`, it refunded nothing', () => {
    const storno = (state: string) => ({ type: 'cash_storno', status: 'paid', direction: 'outgoing', register: { fiscal: { state } } })
    for (const state of ['pending', 'unknown', 'failed']) expect(bookingOf(storno(state))).toBe('none')
    expect(bookingOf(storno('printed'))).toBe('register')
  })

  describe('a printed storno brings its stock back, whole or in part (the reader, finding 1)', () => {
    /** The storno the site printed of its cash sale of 3, as it stands there: finished, its stock its own. */
    const printedStorno = (r: any, quantity: number, partial: boolean) => ({
      _id: oid(), orgId: r.orgId, type: 'cash_storno', direction: 'outgoing', invoiceNumber: `CS-${year}-00020`, status: 'paid', issueDate: r.at, createdAt: r.at, currency: 'EUR', exchangeRate: 1,
      subtotal: 10 * quantity, taxTotal: 2 * quantity, total: 12 * quantity, amountPaid: 12 * quantity, amountDue: 0,
      lines: [line(r.ids.newProduct, r.wh._id, quantity)], payments: [{ _id: oid(), date: r.at, method: 'cash', amount: 12 * quantity }],
      relatedInvoiceId: r.ids.cashSale, completedAt: r.at,
      register: {
        origin: 'pos', sessionId: r.ids.session, warehouseId: r.wh._id, unp: 'ED123456-0001-0000010', isFiscal: true, fiscal: { mode: 'fiscal', state: 'printed' }, sessionTotalsApplied: true,
        storno: { originalId: r.ids.cashSale, reason: 'customer_return', ...(partial ? { partial: true } : {}) },
      },
    })
    /** Imported to the end, with what that storno moved here. */
    async function imported(quantity: number, partial: boolean) {
      let id: unknown
      const w = await world({ more: (r) => {
        const storno = printedStorno(r, quantity, partial)
        id = storno._id
        return { invoices: [storno] }
      } })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const moved: any[] = await StockMovement.find({ orgId: w.oid, invoiceId: id } as any).lean().exec()
      return { w, id, moved, stock: await stockOf(w.oid, w.ids.newProduct, w.wh._id) }
    }

    it('all of the sale: it comes back, as a return, and the shelf reads what it held before the sale', async () => {
      const { w, id, moved, stock } = await imported(3, false)
      expect(moved.map(m => [m.type, m.status])).toEqual([['return', 'completed']])
      expect(String(moved[0].toWarehouseId)).toBe(String(w.wh._id))
      expect(moved[0].lines.map((l: any) => [String(l.productId), l.quantity])).toEqual([[String(w.ids.newProduct), 3]])
      expect(stock).toBe(0)
      const storno: any = await Invoice.collection.findOne({ _id: id } as any)
      expect(String(storno.register.movementId)).toBe(String(moved[0]._id))
    })

    it('a part: only its lines come back, and at what the sale\'s dispatch cost here', async () => {
      const { w, moved, stock } = await imported(1, true)
      expect(moved.map(m => m.type)).toEqual(['return'])
      expect(moved[0].lines.map((l: any) => l.quantity)).toEqual([1])
      expect(stock).toBe(-2)
      const dispatch: any = await StockMovement.findOne({ orgId: w.oid, invoiceId: w.ids.cashSale, type: 'dispatch' }).lean().exec()
      expect(moved[0].lines[0].unitCost).toBe(Number(dispatch.lines[0].resolvedUnitCost ?? dispatch.lines[0].unitCost))
    })

    it('one whose sale stayed behind has nothing to bring back: it moves nothing, and never goes out', async () => {
      const gone = oid()
      let id: unknown
      const w = await world({ more: (r) => {
        const storno: any = printedStorno(r, 1, true)
        id = storno._id
        return { invoices: [{ ...storno, relatedInvoiceId: gone, register: { ...storno.register, storno: { ...storno.register.storno, originalId: gone } } }] }
      } })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      expect(await StockMovement.exists({ orgId: w.oid, invoiceId: id } as any)).toBeNull()
      expect(await stockOf(w.oid, w.ids.newProduct, w.wh._id)).toBe(-3)
      // ⚠ In the books, and a person's: entered by hand, the sale would take its goods out and nothing would bring them back.
      expect(((await FencedImportItem.findOne({ exportId: w.ex._id, coll: 'invoices', docKey: String(id) }).lean()) as any)).toMatchObject({ outcome: 'imported', reason: 'return_not_booked' })
    })
  })

  it('a storno whose request died on the site arrives held, books nothing, and a person settling it books it here', async () => {
    const w = await world({ deadStorno: { mode: 'fiscal', state: 'pending', attemptedAt: new Date(), counterBefore: 7 } })
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)

    const storno: any = await Invoice.collection.findOne({ _id: w.ids.deadStorno } as any)
    expect(storno.register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
    expect(storno.leaseUntil).toBeUndefined()
    expect(await StockMovement.exists({ orgId: w.oid, invoiceId: w.ids.deadStorno })).toBeNull()
    const sale: any = await Invoice.collection.findOne({ _id: w.ids.cashSale } as any)
    expect(sale.register.stornoState).toBe('full')

    const settled = await settleInDoubt(deviceless(w.orgId, { id: String(w.admin._id), operatorCode: '0001' } as any), String(w.ids.deadStorno), { printed: true })

    expect(settled.completedAt).toBeTruthy()
    expect(settled.register.settled).toMatchObject({ printed: true })
    expect(await StockMovement.exists({ orgId: w.oid, invoiceId: w.ids.deadStorno, type: 'return' })).toBeTruthy()
  })

  // The second review's finding 7, proved here first: it booked under its placeholder.
  describe('one that died under its placeholder, its number never drawn', () => {
    const NUMBER = /^CS-\d{4}-\d+$/
    const user = (w: any) => deviceless(w.orgId, { id: String(w.admin._id), operatorCode: '0001' } as any)

    it('a receipt settled as printed is numbered first, and the money is booked under that number', async () => {
      const w = await world({ deadReceipt: true, deadNumber: '~pending:doc:died-on-the-site' })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      expect(((await Invoice.collection.findOne({ _id: w.ids.dead } as any)) as any).invoiceNumber).toBe('~pending:doc:died-on-the-site')

      const settled = await settleInDoubt(user(w), String(w.ids.dead), { printed: true })

      expect(settled.invoiceNumber).toMatch(NUMBER)
      expect(settled.numberHistory.at(-1).number).toBe(settled.invoiceNumber)
      expect(settled.completedAt).toBeTruthy()
      const invoice: any = await Invoice.collection.findOne({ _id: w.ids.held } as any)
      expect(invoice.payments.map((p: any) => String(p.receiptId))).toContain(String(w.ids.dead))
      expect(invoice.receiptHolds ?? []).toHaveLength(0)
    })

    it('one settled as not printed leaves nothing behind and draws no number', async () => {
      const w = await world({ deadReceipt: true, deadNumber: '~pending:doc:died-on-the-site' })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      await Invoice.collection.updateOne({ _id: w.ids.dead } as any, { $unset: { 'register.unp': 1 } })

      await settleInDoubt(user(w), String(w.ids.dead), { printed: false })

      expect(await Invoice.collection.findOne({ _id: w.ids.dead } as any)).toBeNull()
      expect(((await Invoice.collection.findOne({ _id: w.ids.held } as any)) as any).receiptHolds ?? []).toHaveLength(0)
    })

    it('one that had drawn its УНП stays, voided under a number: no УНП may be missing (#1617)', async () => {
      const w = await world({ deadReceipt: true, deadNumber: '~pending:doc:died-on-the-site' })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const { unp } = ((await Invoice.collection.findOne({ _id: w.ids.dead } as any)) as any).register
      expect(unp).toBeTruthy()

      await settleInDoubt(user(w), String(w.ids.dead), { printed: false })

      const left: any = await Invoice.collection.findOne({ _id: w.ids.dead } as any)
      expect([left.status, left.register.unp, !!left.completedAt]).toEqual(['voided', unp, true])
      expect(left.invoiceNumber).toMatch(NUMBER)
      expect(((await Invoice.collection.findOne({ _id: w.ids.held } as any)) as any).receiptHolds ?? []).toHaveLength(0)
    })

    it('a storno settled as printed is numbered too', async () => {
      const w = await world({ deadStorno: { mode: 'fiscal', state: 'pending', attemptedAt: new Date(), counterBefore: 7 }, deadNumber: '~pending:doc:storno-died-there' })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)

      const settled = await settleInDoubt(user(w), String(w.ids.deadStorno), { printed: true })

      expect(settled.invoiceNumber).toMatch(NUMBER)
      expect(settled.completedAt).toBeTruthy()
    })
  })

  it('one that had printed before its request died arrives finishable, and the next touch finishes it', async () => {
    const w = await world({ deadStorno: { mode: 'fiscal', state: 'printed', attemptedAt: new Date(), printedAt: new Date() } })
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)

    const storno: any = await Invoice.collection.findOne({ _id: w.ids.deadStorno } as any)
    expect(storno.register.fiscal.inDoubt).toBeUndefined()
    expect(new Date(storno.leaseUntil).getTime()).toBeLessThan(Date.now())
    const user = { id: String(w.admin._id), operatorCode: '0001' } as any

    expect(await finishInterruptedDocuments(w.orgId, user, { ids: [w.ids.deadStorno] })).toBe(true)

    expect(((await Invoice.collection.findOne({ _id: w.ids.deadStorno } as any)) as any).completedAt).toBeTruthy()
  })

  // Finding 8: past the print nothing is left to prove, and only the money waits. Its lease does not
  // travel, and with neither a lease nor a doubt nothing could ever finish it.
  describe('a receipt that got further before its request died arrives finishable', () => {
    const after = async (fiscal: Record<string, unknown>) => {
      const w = await world({ deadReceipt: true, deadFiscal: { mode: 'fiscal', attemptedAt: new Date(), ...fiscal } })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const receipt: any = await Invoice.collection.findOne({ _id: w.ids.dead } as any)
      expect(receipt.register.fiscal.inDoubt).toBeUndefined()
      expect(new Date(receipt.leaseUntil).getTime()).toBeLessThan(Date.now())
      const user = { id: String(w.admin._id), operatorCode: '0001' } as any
      expect(await finishInterruptedDocuments(w.orgId, user, String(w.ids.held))).toBe(true)
      return {
        w,
        receipt: await Invoice.collection.findOne({ _id: w.ids.dead } as any) as any,
        invoice: await Invoice.collection.findOne({ _id: w.ids.held } as any) as any,
      }
    }

    it('printed: the next touch books the money it took, with no device', async () => {
      const { w, receipt, invoice } = await after({ state: 'printed', printedAt: new Date() })
      expect(receipt.completedAt).toBeTruthy()
      expect(invoice.receiptHolds ?? []).toHaveLength(0)
      expect(invoice.payments.map((p: any) => String(p.receiptId))).toContain(String(w.ids.dead))
    })

    it('unknown: it is a person\'s, as it is anywhere now, with no money moved on a maybe', async () => {
      const { w, receipt, invoice } = await after({ state: 'unknown' })
      expect(receipt.completedAt).toBeUndefined()
      expect(receipt.register.fiscal).toMatchObject({ state: 'unknown', inDoubt: true })
      expect(invoice.receiptHolds.map((h: any) => String(h.receiptId))).toContain(String(w.ids.dead))
      expect((invoice.payments ?? []).some((p: any) => p.receiptId)).toBe(false)
    })

    it('failed: it is given up, and the hold goes', async () => {
      const { receipt, invoice } = await after({ state: 'failed' })
      expect(receipt.status).toBe('voided')
      expect(invoice.receiptHolds ?? []).toHaveLength(0)
      expect((invoice.payments ?? []).some((p: any) => p.receiptId)).toBe(false)
    })

    it('already in doubt: it stays a person\'s, and travels with what they need', async () => {
      const w = await world({ deadReceipt: true, deadFiscal: { mode: 'fiscal', state: 'unknown', inDoubt: true, attemptedAt: new Date() } })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const receipt: any = await Invoice.collection.findOne({ _id: w.ids.dead } as any)
      expect(receipt.register.fiscal.inDoubt).toBe(true)
      expect(await receiptInDoubt(w.orgId, String(w.ids.held))).toBeTruthy()
    })
  })

  it('a receipt its bill lists is the site\'s own delivery: the bill moved nothing, so the goods come in here, claim and all (#168)', async () => {
    const claimed = oid()
    const behind = oid()
    const ownReceipt = oid()
    const billId = oid()
    const behindBill = oid()
    const ownBill = oid()
    const invoiceForCash = oid()
    const w = await world({ more: ({ orgId, wh, bolt, customer, at, ids }) => {
      const bill = (id: unknown, number: string, rest: any) => ({
        _id: id, orgId, type: 'invoice', direction: 'incoming', invoiceNumber: number, status: 'received', issueDate: at, contactId: customer._id, currency: 'EUR', exchangeRate: 1,
        subtotal: 10, taxTotal: 2, total: 12, amountPaid: 0, amountDue: 12, payments: [], lines: [line(bolt._id, wh._id, 7)], ...rest,
      })
      const link = (id: unknown) => ({ stockSource: { marker: `movement:${id}`, docNumber: 'SM', movementIds: [id], detectedBy: 'manual', linkedAt: at } })
      const delivery = (id: unknown, number: string, quantity: number, invoiceId: unknown) => ({
        _id: id, orgId, movementNumber: number, type: 'receipt', status: 'completed', date: at, toWarehouseId: wh._id, contactId: customer._id, invoiceId,
        lines: [{ productId: bolt._id, quantity, unitCost: 1, totalCost: quantity }],
      })
      return {
        invoices: [
          bill(billId, `BILL-${year}-00061`, link(claimed)),
          // It names an article lgrai.app does not hold, so it stays behind. It moved no stock all the same.
          bill(behindBill, `BILL-${year}-00062`, { ...link(behind), lines: [line(oid(), wh._id, 30)] }),
          // Its own receipt, which its import books again, once.
          bill(ownBill, `BILL-${year}-00063`, { lines: [line(bolt._id, wh._id, 20)] }),
          // An invoice for the cash sale lists the sale's dispatch, whose `invoiceId` names the sale.
          {
            _id: invoiceForCash, orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00064`, status: 'paid', issueDate: at, contactId: customer._id, currency: 'EUR', exchangeRate: 1,
            subtotal: 30, taxTotal: 6, total: 36, amountPaid: 36, amountDue: 0, payments: [], lines: [line(ids.newProduct, wh._id, 3)], cashSaleRef: { cashSaleId: ids.cashSale, number: 'CS' },
            stockSource: { marker: `cash_sale:${ids.cashSale}`, docNumber: 'CS', movementIds: [ids.saleMovement], detectedBy: 'cash_sale', linkedAt: at },
          },
        ],
        stockmovements: [
          delivery(claimed, `SM-${year}-00061`, 7, billId),
          delivery(behind, `SM-${year}-00062`, 30, behindBill),
          delivery(ownReceipt, `SM-${year}-00063`, 20, ownBill),
        ],
      }
    } })
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)
    const outcome = async (coll: string, id: unknown) => ((await FencedImportItem.findOne({ exportId: w.ex._id, coll, docKey: String(id) }).lean()) as any)

    // 11 as in the test above, + 7 and 30 (the two listed) + 20 (the bill's own, booked by its import).
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(68)

    const kept: any = await StockMovement.collection.findOne({ _id: claimed } as any)
    expect(kept).toMatchObject({ status: 'completed', movementNumber: `SM-${year}-00061` })
    expect(String(kept.invoiceId)).toBe(String(billId))
    expect(kept.importedFrom).toMatchObject({ kind: 'fenced_export' })
    expect(await outcome('stockmovements', claimed)).toMatchObject({ outcome: 'imported' })
    // The claim reads as one here: the bill holds it, and nothing else can take it.
    const held = await receiptBillingState(w.orgId, kept)
    expect([held.reason, held.invoice?.number]).toEqual(['receipt_already_billed', `BILL-${year}-00061`])
    expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: billId })).toBe(1)

    expect(await outcome('invoices', behindBill)).toMatchObject({ outcome: 'skipped', reason: 'missing_reference' })
    expect(await outcome('stockmovements', behind)).toMatchObject({ outcome: 'imported' })
    // What a sale or a bill made stays behind for its own import, whoever else lists it.
    expect(await outcome('stockmovements', ownReceipt)).toMatchObject({ outcome: 'skipped', reason: 'made_by_its_sale' })
    expect(await outcome('stockmovements', w.ids.saleMovement)).toMatchObject({ outcome: 'skipped', reason: 'made_by_its_sale' })
    expect(await stockOf(w.oid, w.ids.newProduct, w.wh._id)).toBe(-3)

    // A crash after it was booked repeats nothing.
    await FencedImportItem.deleteOne({ exportId: w.ex._id, coll: 'stockmovements', docKey: String(claimed) })
    await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.state': 'running', 'import.leaseUntil': null } })
    await runToEnd(w.ex._id)
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(68)
  }, 120_000)

  it('repeats nothing when a crash cuts it short, and never twice', async () => {
    const w = await world()
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)
    const entries = await JournalEntry.countDocuments({ orgId: w.oid })
    const movements = await StockMovement.countDocuments({ orgId: w.oid })
    const bolt = await stockOf(w.oid, w.bolt._id, w.wh._id)
    // A process died after booking INV-50 and before writing its row: the next one takes it as its own.
    await FencedImportItem.deleteOne({ exportId: w.ex._id, coll: 'invoices', docKey: String(w.ids.invoice50) })
    await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.state': 'running', 'import.leaseUntil': null } })
    await runToEnd(w.ex._id)
    expect(await FencedImportItem.findOne({ exportId: w.ex._id, coll: 'invoices', docKey: String(w.ids.invoice50) }).lean()).toMatchObject({ outcome: 'imported' })
    expect(await JournalEntry.countDocuments({ orgId: w.oid })).toBe(entries)
    expect(await StockMovement.countDocuments({ orgId: w.oid })).toBe(movements)
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(bolt)
    // Asked for once.
    expect((await captureRejection(requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })))?.code).toBe('already_imported')
  }, 120_000)

  // ── #1691: what lgrai.app deleted since the promotion ──
  describe('what lgrai.app held at the promotion and deleted since is listed, never inserted again (#1691)', () => {
    const run = async (w: any) => {
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      return runToEnd(w.ex._id)
    }
    const said = async (w: any, coll: string, id: unknown) => (await FencedImportItem.findOne({ exportId: w.ex._id, coll, docKey: String(id) }).lean()) as any
    const isHere = async (coll: string, id: unknown) => !!(await db().collection(coll).findOne({ _id: id }))
    const invoice = (r: any, number: string, rest: Record<string, unknown> = {}) => ({
      _id: oid(), orgId: r.orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: number, status: 'sent', issueDate: r.at, createdAt: r.at, contactId: r.customer._id, currency: 'EUR', exchangeRate: 1,
      subtotal: 10, taxTotal: 2, total: 12, amountPaid: 0, amountDue: 12, lines: [line(r.bolt._id, r.wh._id, 1)], payments: [], ...rest,
    })
    const movement = (r: any, number: string, status: string) => ({ _id: oid(), orgId: r.orgId, movementNumber: number, type: 'receipt', status, date: r.at, toWarehouseId: r.wh._id, lines: [{ productId: r.bolt._id, quantity: 1, unitCost: 4, totalCost: 4 }] })

    for (const everything of [true, false]) {
      it(`a contact, a tag, a draft invoice and a draft movement, in an export of ${everything ? 'every document' : 'what changed after the cutoff'}`, async () => {
        let own: any
        const w = await world({ everything, more: (r) => (own = {
          contacts: [{ _id: oid(), orgId: r.orgId, companyName: 'Entered twice', type: 'customer', isActive: true }],
          tags: [{ _id: oid(), orgId: r.orgId, type: 'contact', value: 'Old tag' }],
          invoices: [invoice(r, `DRF-INV-${year}-00001`, { status: 'draft' })],
          stockmovements: [movement(r, `SM-${year}-00001`, 'draft')],
        }), alsoHere: r => r.added })
        for (const [coll, [doc]] of Object.entries(own) as any) await db().collection(coll).deleteOne({ _id: doc._id })
        const done = await run(w)
        for (const [coll, [doc]] of Object.entries(own) as any) {
          expect([coll, await isHere(coll, doc._id)]).toEqual([coll, false])
          expect(await said(w, coll, doc._id)).toMatchObject({ outcome: 'skipped', reason: 'deleted_here' })
        }
        expect(done.import.counts['skipped:deleted_here']).toBe(4)
        // Named where the page lists it; the draft invoice is in the table of the sales.
        const [review] = await fencedExportsOf(w.orgId)
        const others = review.others.filter(o => o.reason === 'deleted_here')
        expect(others.map(o => [o.coll, o.n, o.names])).toEqual([['contacts', 1, ['Entered twice']], ['stockmovements', 1, [`SM-${year}-00001`]], ['tags', 1, ['Old tag']]])
        expect(review.legal.find(l => l.id === String(own.invoices[0]._id))).toMatchObject({ onGlobal: 'deleted_here', needsPerson: true, imported: { reason: 'deleted_here' } })
        // The site's own work came in all the same.
        expect(await isHere('invoices', w.ids.invoice50)).toBe(true)
        expect(await isHere('contacts', w.ids.newCustomer)).toBe(true)
      }, 120_000)
    }

    it('a document of Files deleted here is listed, and its file is not put back', async () => {
      const w = await world()
      await PromotionHeld.create({ orgId: w.oid, moveId: w.ex.moveId, list: ((await OrgMove.findById(w.ex.moveId).lean()) as any).held.list, coll: 'docfiles', part: 0, open: true, ids: [w.ids.doc] })
      await run(w)
      expect(await said(w, 'docfiles', w.ids.doc)).toMatchObject({ outcome: 'skipped', reason: 'deleted_here', name: 'late.pdf' })
      expect(await isHere('docfiles', w.ids.doc)).toBe(false)
      expect(existsSync(join(root, 'global', ...w.rel.split('/')))).toBe(false)
    }, 60_000)

    it('two rows of one file both get it, one whose file is not in the export comes in and says so (#1690)', async () => {
      const twin = oid(), alone = oid()
      const w = await world({ more: r => ({ files: [
        { _id: twin, orgId: r.orgId, originalName: 'twin.pdf', storagePath: `${String(r.orgId)}/docs/2026-10-27/late.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 1 },
        { _id: alone, orgId: r.orgId, originalName: 'alone.pdf', storagePath: `${String(r.orgId)}/files/alone.pdf`, storageProvider: 'local', mimeType: 'application/pdf', size: 1 },
      ] }) })
      await run(w)
      expect(sha(readFileSync(join(root, 'global', ...w.rel.split('/'))))).toBe(sha(w.content))
      expect((await said(w, 'files', twin)).outcome).toBe('imported')
      expect((await said(w, 'files', twin)).reason).toBeUndefined()
      expect((await said(w, 'docfiles', w.ids.doc)).reason).toBeUndefined()
      expect(await said(w, 'files', alone)).toMatchObject({ outcome: 'imported', reason: 'without_file', name: 'alone.pdf' })
    }, 60_000)

    it('a process that lost the import to another stops before its next document, and leaves the other\'s lease (#1690)', async () => {
      const w = await world()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      // Stalled for longer than its lease: the other takes the import over, and both go on.
      const stalled = fencedImportTick(new Date(Date.now() - 10 * 60_000))
      for (let i = 0; i < 200 && !((await FencedExport.findById(w.ex._id).lean()) as any).import.holder; i++) await Bun.sleep(5)
      await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.holder': 'another', 'import.leaseUntil': new Date(Date.now() + 60_000) } })
      const before = await FencedImportItem.countDocuments({ exportId: w.ex._id })
      expect(await stalled).toBe(0)
      const row: any = await FencedExport.findById(w.ex._id).lean()
      expect(row.import).toMatchObject({ state: 'running', holder: 'another' })
      expect(row.import.leaseUntil.getTime()).toBeGreaterThan(Date.now())
      expect(row.import.error).toBeUndefined()
      // The document under way, and none after it.
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id })).toBeLessThanOrEqual(before + 1)
      await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.leaseUntil': null } })
      await runToEnd(w.ex._id)
      expect(await StockMovement.countDocuments({ invoiceId: w.ids.cashSale })).toBe(1)
    }, 60_000)

    it('two processes at one import book each sale once (#1690)', async () => {
      const w = await world()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await Promise.all([fencedImportTick(new Date(Date.now() - 10 * 60_000)), fencedImportTick()])
      await runToEnd(w.ex._id)
      for (const id of [w.ids.invoice50, w.ids.cashSale, w.ids.paid52]) expect(await StockMovement.countDocuments({ invoiceId: id })).toBe(1)
      expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(10 - 2 - 1 - 1 + 5)
    }, 60_000)

    /** `n` documents with a file each of `bytes`, at the site and in its export; `stay` more whose files are on no disk. */
    const papers = (n: number, bytes: number, stay = 0) => (r: any) => ({ docfiles: Array.from({ length: n + stay }, (_, i) => {
      const currentPath = `${String(r.orgId)}/docs/2026-10-27/paper-${String(i).padStart(3, '0')}.jpg`
      if (i < n) {
        mkdirSync(dirname(join(root, 'site', ...currentPath.split('/'))), { recursive: true })
        writeFileSync(join(root, 'site', ...currentPath.split('/')), randomBytes(bytes))
      }
      return { _id: oid(), orgId: r.orgId, docType: 'invoice', docNumber: `p${i}`, docDate: '2026-10-27', originalName: `paper-${i}.jpg`, currentPath, currentChecksum: 'x', version: 1, mimeType: 'image/jpeg', size: bytes, status: 'uploaded', uploadedAt: r.at }
    }) })
    /** Every file of the org on lgrai.app but the export itself, by its path and sha256. */
    const onDisk = (orgId: string) => Object.fromEntries((readdirSync(join(root, 'global', orgId), { recursive: true, withFileTypes: true }) as any[])
      .filter(e => e.isFile() && !String(e.name).startsWith('fenced-')).map(e => join(e.parentPath, e.name))
      .map(f => [f.split(orgId)[1]!.replaceAll('\\', '/'), sha(readFileSync(f))]).sort())
    const atSite = (orgId: string, n: number) => Array.from({ length: n }, (_, i) => `/docs/2026-10-27/paper-${String(i).padStart(3, '0')}.jpg`).map(p => [p, sha(readFileSync(join(root, 'site', orgId, ...p.slice(1).split('/'))))])
    /** The files put apart, by their size. */
    const apartOf = (orgId: string) => {
      const fenced = join(root, 'global', orgId, 'docs', 'fenced')
      const dir = join(fenced, readdirSync(fenced).find(f => f.endsWith('.files'))!)
      return { dir, files: readdirSync(dir).filter(f => f.length === 64).map(f => join(dir, f)).sort() }
    }
    const beside = (w: { orgId: string }) => readdirSync(join(root, 'global', w.orgId, 'docs', 'fenced')).filter(f => !/\.(zst|(left-out|carried)\.jsonl)$/.test(f))
    /** Passes of one document each, until the files are apart and one of them is in its place. */
    const unpacked = async (w: Awaited<ReturnType<typeof world>>) => {
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      for (let i = 0; i < 60 && !(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles' })); i++) await fencedImportTick(new Date(), 1)
    }

    it('reads the files of the export once, whatever the passes: a later one takes nothing from them again (#1690)', async () => {
      const w = await world({ more: papers(12, 200_000, 3) })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const placed = () => FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles' })
      for (let i = 0; i < 60 && !(await placed()); i++) await fencedImportTick(new Date(), 1)
      expect(await placed()).toBe(1)
      // The files' part of the export can be read no more; its documents, before it, can.
      const path = fencedExportPath(w.orgId, String(w.ex.moveId))
      truncateSync(path, 1_000_000)
      let passes = 0
      for (; (await fencedImportTick(new Date(), 1)) && passes < 60; passes++);
      expect(passes).toBeGreaterThan(10)
      expect((await FencedExport.findById(w.ex._id).lean() as any).import).toMatchObject({ state: 'done' })
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 12) as any)
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles', reason: 'without_file' })).toBe(3)
      expect(beside(w)).toEqual([])
    }, 120_000)

    it('an export cut on this disk is an error, never its end: no file is said to be missing (#1690)', async () => {
      const w = await world({ more: papers(6, 200_000) })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const path = fencedExportPath(w.orgId, String(w.ex.moveId))
      const all = readFileSync(path)
      // Four files were put apart when a pass was cut; the export then ends inside one of them.
      let writes = 0
      disk.write = (fh, bytes, pos) => {
        if (++writes > 4) throw new Error('killed')
        return room.write(fh, bytes, pos)
      }
      await fencedImportTick()
      Object.assign(disk, room)
      truncateSync(path, 500_000)
      for (let i = 0; i < 3; i++) await fencedImportTick()
      expect((await FencedExport.findById(w.ex._id).lean() as any).import).toMatchObject({ state: 'running', at: { phase: 4 } })
      expect((await FencedExport.findById(w.ex._id).lean() as any).import.error).toBeTruthy()
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles' })).toBe(0)
      writeFileSync(path, all)
      await runToEnd(w.ex._id)
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, reason: 'without_file' })).toBe(0)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 6) as any)
    }, 120_000)

    it('killed at each of its writes and taken up again, an import ends as an uncut one does (#1690)', async () => {
      /** What became of each document, the files in their places, and the stock. */
      const end = async (w: Awaited<ReturnType<typeof world>>) => ({
        rows: Object.fromEntries((await FencedImportItem.find({ exportId: w.ex._id }).lean() as any[]).map(i => [i.name ?? i.number ?? i.coll, `${i.coll} ${i.outcome} ${i.reason ?? ''}`]).sort()),
        n: await FencedImportItem.countDocuments({ exportId: w.ex._id }),
        papers: Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-')).length,
        stock: await stockOf(w.oid, w.bolt._id, w.wh._id),
      })
      const uncut = await world({ more: papers(6, 60_000, 2) })
      await run(uncut)
      const whole = await end(uncut)
      await clearCollections()
      siteDbName = `site_fi_${++n}`
      const w = await world({ more: papers(6, 60_000, 2) })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      // Each pass dies at a write further on than the last: of the database, of the disk, or right after one.
      let kills = 0
      for (let at = 1, finished = false; !finished; at++) {
        let left = 1 + (at % 4)
        const write = async (after: boolean, fn: () => Promise<any>) => {
          if (--left > 0) return fn()
          if (after) await fn()
          left = 0
          throw new Error('killed')
        }
        const row: any = await FencedExport.findById(w.ex._id).lean()
        const put = (more: Record<string, unknown>) => FencedExport.updateOne({ _id: w.ex._id }, { $set: more })
        const hold: Hold = {
          fence: () => write(false, async () => {}), ask: async () => {},
          stand: s => write(at % 2 === 0, () => put({ 'import.at': s })), apart: n => write(at % 2 === 0, () => put({ 'import.apart': n })),
        }
        disk.write = (fh, bytes, pos) => write(at % 2 === 0, () => room.write(fh, bytes, pos))
        try {
          finished = (await runImportBatch(row, hold)).finished
        } catch (e: any) {
          expect(e.message).toBe('killed')
          kills++
        }
        expect(at).toBeLessThan(200)
      }
      Object.assign(disk, room)
      expect(kills).toBeGreaterThan(20)
      await runToEnd(w.ex._id)
      expect(await end(w)).toEqual(whole)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 6) as any)
      expect(beside(w)).toEqual([])
    }, 240_000)

    it('a full disk during the import is no conflict: nothing is said of a document, no file is cut, and it goes on once there is room (#1690)', async () => {
      const w = await world({ more: papers(6, 60_000) })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      // The third file: its first write takes a part of it, as a disk that fills does, and the next one fails.
      let writes = 0
      disk.write = async (fh, bytes, pos) => {
        writes++
        if (writes === 3) return room.write(fh, bytes.subarray(0, 1000), pos)
        if (writes > 3) throw full()
        return room.write(fh, bytes, pos)
      }
      await fencedImportTick()
      const row: any = await FencedExport.findById(w.ex._id).lean()
      expect(row.import).toMatchObject({ state: 'running', error: 'no_room' })
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles' })).toBe(0)
      expect(Object.keys(onDisk(w.orgId)).filter(p => !p.startsWith('/docs/fenced/'))).toEqual([])
      expect(beside(w)).toEqual([])
      // Not at every tick: each try reads the whole export.
      const at = writes
      await fencedImportTick()
      expect(writes).toBe(at)
      Object.assign(disk, room)
      await fencedImportTick(new Date(Date.now() + 11 * 60_000), 1)
      expect((await FencedExport.findById(w.ex._id).lean() as any).import.error).toBeUndefined()
      await runToEnd(w.ex._id)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 6) as any)
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, reason: 'file_conflict' })).toBe(0)
    }, 120_000)

    it('an organisation that moves to a server meanwhile: the unpacked files go, the page has a word for it, and it goes on once it is back (#1766)', async () => {
      const w = await world({ more: papers(6, 20_000) })
      await unpacked(w)
      expect(beside(w)).toHaveLength(1)
      const home = (state: string, home = 'master-somewhereelse00') => OrgHome.collection.updateOne({ orgId: w.oid }, { $set: { orgId: w.oid, home, state, since: new Date() }, $inc: { epoch: 1 } } as any, { upsert: true }).then(() => forgetAllHomes())
      const said = async () => ((await FencedExport.findById(w.ex._id).lean()) as any).import
      // Not yet there: nothing is decided.
      await home('moving', 'global')
      await fencedImportTick()
      expect(await said()).toMatchObject({ state: 'running', error: 'elsewhere' })
      expect(beside(w)).toHaveLength(1)
      await home('active')
      const later = (min: number) => new Date(Date.now() + min * 60_000)
      await fencedImportTick(later(11))
      expect(await said()).toMatchObject({ state: 'running', error: 'elsewhere' })
      expect(beside(w)).toEqual([])
      // Not at every tick: another organisation's import has its turn.
      expect((await said()).leaseUntil.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000)
      await home('active', 'global')
      await fencedImportTick(later(11), 1)
      expect((await said()).error).toBeUndefined()
      await runToEnd(w.ex._id)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 6) as any)
      expect(beside(w)).toEqual([])
    }, 120_000)

    it('the power goes right after the files were unpacked: what had not reached the disk is lost, and none of it was called whole (#1690)', async () => {
      const w = await world({ more: papers(6, 60_000) })
      // A power cut keeps the bytes of a file that was synced; of any other the name alone.
      const synced = new Set<bigint>()
      const order: string[] = []
      disk.sync = async (fh) => {
        synced.add((await fh.stat({ bigint: true })).ino)
        await room.sync(fh)
        order.push('file')
      }
      disk.syncDir = async (dir) => {
        await room.syncDir(dir)
        order.push(dir.endsWith('.files') ? 'apart' : dir.split(/[\\/]/).pop()!)
      }
      await unpacked(w)
      // Seven files, their names, the mark and its name; then the one put in its place, before its row said so.
      expect(order).toEqual([...Array(7).fill('file'), 'apart', 'file', 'apart', '2026-10-27', 'docs'])
      const { files } = apartOf(w.orgId)
      expect(files).toHaveLength(6)
      for (const f of files) if (!synced.has(statSync(f, { bigint: true }).ino)) truncateSync(f, 0)
      await runToEnd(w.ex._id)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 6) as any)
    }, 120_000)

    it('a file put apart that is empty, short or not the one the export has is never put in its place: it is unpacked again (#1690)', async () => {
      const w = await world({ more: papers(8, 60_000) })
      await unpacked(w)
      const { files } = apartOf(w.orgId)
      truncateSync(files[1]!, 0)
      truncateSync(files[3]!, 59_999)
      writeFileSync(files[5]!, randomBytes(statSync(files[5]!).size))
      rmSync(files[6]!)
      await runToEnd(w.ex._id)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 8) as any)
      expect(sha(readFileSync(join(root, 'global', ...w.rel.split('/'))))).toBe(sha(w.content))
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles', outcome: 'imported', reason: { $exists: false } })).toBe(9)
      expect(beside(w)).toEqual([])
    }, 120_000)

    it('the room the files need is asked for before the first is unpacked, without those that are here already (#1690)', async () => {
      const w = await world({ more: papers(4, 60_000) })
      const at = join(root, 'global', w.orgId, 'docs', '2026-10-27', 'paper-000.jpg')
      mkdirSync(dirname(at), { recursive: true })
      writeFileSync(at, readFileSync(join(root, 'site', w.orgId, 'docs', '2026-10-27', 'paper-000.jpg')))
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      let writes = 0
      disk.write = (fh, bytes, pos) => {
        writes++
        return room.write(fh, bytes, pos)
      }
      // Three of 60,000 bytes and one of 2,000, in blocks of 4,096.
      const needs = 3 * 61_440 + 4096
      disk.free = async () => needs - 1
      await fencedImportTick()
      expect(writes).toBe(0)
      expect((await FencedExport.findById(w.ex._id).lean() as any).import).toMatchObject({ state: 'running', error: 'no_room' })
      expect(beside(w)).toEqual([])
      disk.free = async () => needs
      await fencedImportTick(new Date(Date.now() + 11 * 60_000))
      await runToEnd(w.ex._id)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 4) as any)
    }, 120_000)

    it('an export that arrived before what it carries was kept beside it is imported the same (#1690)', async () => {
      const w = await world({ more: papers(3, 5000) })
      rmSync(`${fencedExportPath(w.orgId, String(w.ex.moveId))}.carried.jsonl`)
      await run(w)
      expect(Object.entries(onDisk(w.orgId)).filter(([p]) => p.includes('paper-'))).toEqual(atSite(w.orgId, 3) as any)
      expect(readdirSync(join(root, 'global', w.orgId, 'docs', 'fenced'))).toHaveLength(1)
    }, 60_000)

    it('a file already in its place is not put on the disk a second time, and other bytes there are a conflict (#1690)', async () => {
      const w = await world({ more: papers(3, 5000) })
      const paper = (i: number) => join(root, 'global', w.orgId, 'docs', '2026-10-27', `paper-00${i}.jpg`)
      mkdirSync(dirname(paper(0)), { recursive: true })
      writeFileSync(paper(0), readFileSync(join(root, 'site', w.orgId, 'docs', '2026-10-27', 'paper-000.jpg')))
      writeFileSync(paper(1), randomBytes(5000))
      const mine = sha(readFileSync(paper(1)))
      let put = 0
      disk.write = (fh, bytes, pos) => {
        put += bytes.length
        return room.write(fh, bytes, pos)
      }
      await run(w)
      expect(put).toBe(10_000 + w.content.length)
      expect(sha(readFileSync(paper(1)))).toBe(mine)
      expect((await FencedImportItem.find({ exportId: w.ex._id, reason: 'file_conflict' }).lean() as any[]).map(i => i.name)).toEqual(['paper-1.jpg'])
      expect(beside(w)).toEqual([])
    }, 60_000)

    it('the review says how many of its documents an import has done (#1690)', async () => {
      const w = await world({ more: papers(4, 1000) })
      expect((await fencedExportsOf(w.orgId))[0]!.import).toBeNull()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const of = (await fencedExportsOf(w.orgId))[0]!.summary!
      const seen: number[] = []
      for (let i = 0; i < 60; i++) {
        const { import: at } = (await fencedExportsOf(w.orgId))[0]! as any
        expect(at.progress.of).toBe(of.documents + of.deleted)
        seen.push(at.progress.done)
        if (at.state === 'done') break
        await fencedImportTick(new Date(), 1)
      }
      expect(seen[0]).toBe(0)
      expect(new Set(seen).size).toBeGreaterThan(5)
      expect(seen).toEqual([...seen].sort((a, b) => a - b))
      expect(seen.at(-1)).toBe(of.documents + of.deleted)
    }, 120_000)

    it('before the import the review says it already of a draft', async () => {
      let draft: any
      const w = await world({ more: r => ({ invoices: [(draft = invoice(r, `DRF-INV-${year}-00001`, { status: 'draft' }))] }), alsoHere: r => r.added })
      await db().collection('invoices').deleteOne({ _id: draft._id })
      const [review] = await fencedExportsOf(w.orgId)
      expect(review.legal.find(l => l.id === String(draft._id))?.onGlobal).toBe('deleted_here')
      expect(review.legal.find(l => l.id === String(w.ids.draft))?.onGlobal).toBe('collision')
    }, 60_000)

    it('a draft the site issued, a sale it finished and a movement it confirmed after the cutoff come in, though the unfinished ones were deleted here', async () => {
      const own: any = {}
      const w = await world({ more: (r) => {
        own.issued = invoice(r, `INV-${year}-00061`)
        own.sale = {
          _id: oid(), orgId: r.orgId, type: 'cash_sale', direction: 'outgoing', invoiceNumber: `CS-${year}-00061`, status: 'paid', issueDate: r.at, currency: 'EUR', exchangeRate: 1, subtotal: 10, taxTotal: 2, total: 12, amountPaid: 12, amountDue: 0,
          lines: [line(r.bolt._id, r.wh._id, 1)], payments: [{ _id: oid(), method: 'cash', amount: 12, date: r.at }], completedAt: r.at,
          register: { origin: 'pos', sessionId: r.ids.session, warehouseId: r.wh._id, unp: 'ED123456-0001-0000061', fiscal: { mode: 'fiscal', state: 'printed' } },
        }
        own.delivery = movement(r, `SM-${year}-00061`, 'completed')
        return { invoices: [own.issued, own.sale], stockmovements: [own.delivery] }
      }, alsoHere: () => ({
        invoices: [
          { ...own.issued, status: 'draft', invoiceNumber: `DRF-INV-${year}-00002` },
          { ...own.sale, invoiceNumber: '~pending:doc:x', completedAt: undefined, register: { ...own.sale.register, unp: undefined, fiscal: { mode: 'fiscal', state: 'pending' } } },
        ],
        stockmovements: [{ ...own.delivery, status: 'draft' }],
      }) })
      await db().collection('invoices').deleteMany({ _id: { $in: [own.issued._id, own.sale._id] } })
      await db().collection('stockmovements').deleteOne({ _id: own.delivery._id })
      await run(w)
      for (const id of [own.issued._id, own.sale._id]) {
        expect(await said(w, 'invoices', id)).toMatchObject({ outcome: 'imported' })
        expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: id })).toBe(1)
      }
      expect(await said(w, 'stockmovements', own.delivery._id)).toMatchObject({ outcome: 'imported' })
      // 11 as in the first test, − 1 (the invoice) − 1 (the sale) + 1 (the delivery).
      expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(10)
    }, 120_000)

    it('a customer and an article deleted here come back for a sale of the site that names them, and it is said; nobody else\'s does', async () => {
      const own: any = {}
      const w = await world({ everything: true, more: (r) => {
        own.named = { _id: oid(), orgId: r.orgId, companyName: 'Bought again at the site', type: 'customer', isActive: true }
        own.article = { _id: oid(), orgId: r.orgId, name: 'Washer M8', sku: `W-${n}`, sellingPrice: 10, taxRate: 20, isActive: true }
        own.unnamed = { _id: oid(), orgId: r.orgId, companyName: 'Named by a deleted draft alone', type: 'customer', isActive: true }
        own.sale = invoice(r, `INV-${year}-00062`, { contactId: own.named._id, lines: [line(own.article._id, r.wh._id, 2)] })
        own.draft = invoice(r, `DRF-INV-${year}-00001`, { status: 'draft', contactId: own.unnamed._id })
        return { contacts: [own.named, own.unnamed], products: [own.article], invoices: [own.sale, own.draft] }
      }, alsoHere: () => ({ contacts: [own.named, own.unnamed], products: [own.article], invoices: [own.draft] }) })
      await db().collection('contacts').deleteMany({ _id: { $in: [own.named._id, own.unnamed._id] } })
      await db().collection('products').deleteOne({ _id: own.article._id })
      await db().collection('invoices').deleteOne({ _id: own.draft._id })
      await run(w)
      expect(await said(w, 'invoices', own.sale._id)).toMatchObject({ outcome: 'imported' })
      expect(await stockOf(w.oid, own.article._id, w.wh._id)).toBe(-2)
      expect(await said(w, 'contacts', own.named._id)).toMatchObject({ outcome: 'imported', reason: 'brought_back', name: 'Bought again at the site' })
      expect(await said(w, 'products', own.article._id)).toMatchObject({ outcome: 'imported', reason: 'brought_back' })
      expect(await said(w, 'contacts', own.unnamed._id)).toMatchObject({ outcome: 'skipped', reason: 'deleted_here' })
      const [review] = await fencedExportsOf(w.orgId)
      expect(review.others.find(o => o.coll === 'contacts' && o.reason === 'brought_back')?.names).toEqual(['Bought again at the site'])
    }, 120_000)

    it('without a list of what lgrai.app held, the sales come in with what they name, and what may have been deleted is listed', async () => {
      let lone: any
      const w = await world({ noList: true, more: r => ({ contacts: [(lone = { _id: oid(), orgId: r.orgId, companyName: 'New or deleted', type: 'customer', isActive: true })] }) })
      await run(w)
      expect(await isHere('contacts', lone._id)).toBe(false)
      expect(await said(w, 'contacts', lone._id)).toMatchObject({ outcome: 'skipped', reason: 'maybe_deleted_here' })
      expect(await said(w, 'invoices', w.ids.draft)).toMatchObject({ outcome: 'skipped', reason: 'maybe_deleted_here' })
      for (const id of [w.ids.invoice50, w.ids.cashSale, w.ids.paid52, w.ids.clash]) expect(await said(w, 'invoices', id)).toMatchObject({ outcome: 'imported' })
      expect(await said(w, 'contacts', w.ids.newCustomer)).toMatchObject({ outcome: 'imported' })
      // ⚠ No list says that lgrai.app ever held it, so nothing says that it was deleted here.
      expect((await said(w, 'contacts', w.ids.newCustomer)).reason).toBeUndefined()
      expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(11)
    }, 120_000)
  })

  // ── #1694: whose business each document is ──
  describe('the four numbers, and every sale that needs a person (#1694)', () => {
    it('an export of every document: what nobody changed is here already, with the fields lgrai.app derives; stock and entries of a sale brought in are nobody\'s', async () => {
      const own: any = {}
      const w = await world({ everything: true, more: (r) => {
        const sale = (number: string) => ({ _id: oid(), orgId: r.orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: number, status: 'sent', issueDate: r.at, contactId: r.customer._id, currency: 'EUR', total: 12, lines: [line(r.bolt._id, r.wh._id, 1)], payments: [] })
        const stock = (id: unknown, number: string) => ({ _id: oid(), orgId: r.orgId, movementNumber: number, type: 'dispatch', status: 'completed', date: r.at, invoiceId: id, lines: [{ productId: r.bolt._id, quantity: 1 }] })
        own.old = sale(`INV-${year}-00030`)
        own.cut = sale(`INV-${year}-00031`)
        own.oldStock = stock(own.old._id, `SM-${year}-00030`)
        own.cutStock = stock(own.cut._id, `SM-${year}-00031`)
        own.lostStock = stock(oid(), `SM-${year}-00032`)
        own.oldEntry = { _id: oid(), orgId: r.orgId, entryNumber: 'JE-OLD', date: r.at, sourceModule: 'invoicing', sourceId: own.old._id, lines: [] }
        own.newEntry = { _id: oid(), orgId: r.orgId, entryNumber: 'JE-NEW', date: r.at, sourceModule: 'invoicing', sourceId: r.ids.invoice50, lines: [] }
        own.cutEntry = { _id: oid(), orgId: r.orgId, entryNumber: 'JE-CUT', date: r.at, sourceModule: 'invoicing', sourceId: own.cut._id, lines: [] }
        own.level = { _id: oid(), orgId: r.orgId, productId: r.ids.newProduct, warehouseId: r.wh._id, quantity: 7 }
        return { invoices: [own.old, own.cut], stockmovements: [own.oldStock, own.cutStock, own.lostStock], journalentries: [own.oldEntry, own.newEntry, own.cutEntry], stocklevels: [own.level] }
      }, alsoHere: () => ({
        // As the mirror wrote them: with the running number each server derives for itself. The cut one's stock and entry never came.
        invoices: [withNumberParts(own.old), withNumberParts(own.cut)], stockmovements: [own.oldStock], journalentries: [own.oldEntry],
      }) })
      const before = await stockOf(w.oid, w.bolt._id, w.wh._id)
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const said = async (coll: string, id: unknown) => {
        const i: any = await FencedImportItem.findOne({ exportId: w.ex._id, coll, docKey: String(id) }).lean()
        return [i.outcome, i.reason]
      }
      const here = ['imported', 'already_here']
      expect(await said('invoices', own.old._id)).toEqual(here)
      expect(await said('stockmovements', own.oldStock._id)).toEqual(here)
      expect(await said('journalentries', own.oldEntry._id)).toEqual(here)
      expect(await said('journalentries', own.newEntry._id)).toEqual(['skipped', 'made_again'])
      expect(await said('stocklevels', own.level._id)).toEqual(['skipped', 'made_again'])
      expect(await said('stockmovements', w.ids.saleMovement)).toEqual(['skipped', 'made_by_its_sale'])
      // ⚠ Nothing makes these again: the sale was here before, and its stock and its entry never arrived.
      expect(await said('stockmovements', own.cutStock._id)).toEqual(['skipped', 'stock_not_here'])
      expect(await said('journalentries', own.cutEntry._id)).toEqual(['skipped', 'not_imported_kind'])
      expect(await said('stockmovements', own.lostStock._id)).toEqual(['skipped', 'sale_not_here'])
      expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(before + 1)

      const [review] = await fencedExportsOf(w.orgId)
      const total = await FencedImportItem.countDocuments({ exportId: w.ex._id })
      const t = review.import!.tally!
      expect(t.broughtIn + t.here + t.person + t.notBooked + t.nobody).toBe(total)
      // For a person: the sale naming an article lgrai.app lacks, the number issued twice, the two movements, that entry, the entry of nothing (`je`), the site's deletion.
      expect(t).toMatchObject({ here: 4, person: 7, notBooked: 0, nobody: 3 })
    }, 120_000)

    it('a booking that stops after its stock says that the sale is in the books, for a person, and books its stock once', async () => {
      const w = await world()
      await db().collection('journals').deleteMany({ orgId: w.oid })
      await db().collection('orgs').updateOne({ _id: w.oid }, { $set: { 'settings.accounting.defaultReceivableAccountId': 'no account' } })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const i: any = await FencedImportItem.findOne({ exportId: w.ex._id, coll: 'invoices', docKey: String(w.ids.invoice50) }).lean()
      expect(i).toMatchObject({ outcome: 'failed', reason: 'booked_in_part' })
      expect(await Invoice.exists({ _id: w.ids.invoice50 })).toBeTruthy()
      expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.invoice50 })).toBe(1)
      const [review] = await fencedExportsOf(w.orgId)
      expect(review.legal.find(l => l.id === String(w.ids.invoice50))).toMatchObject({ needsPerson: true })
      expect(review.import!.tally!.notBooked).toBe(0)
    }, 120_000)
  })

  it('a pass that died between an entry and its link, or between a draft of its stock and its confirm, makes neither twice', async () => {
    const w = await world()
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await runToEnd(w.ex._id)
    const entries = await JournalEntry.countDocuments({ orgId: w.oid })
    const bolt = await stockOf(w.oid, w.bolt._id, w.wh._id)
    const again = async (coll: string, id: unknown) => {
      await FencedImportItem.deleteOne({ exportId: w.ex._id, coll, docKey: String(id) })
      await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.state': 'running', 'import.leaseUntil': null } })
      await runToEnd(w.ex._id)
    }
    /** As a cut inside an entry's own booking leaves its job: owed, its hold run out. */
    const owedAgain = (event: string) => PostingJob.collection.updateMany({ orgId: w.oid, event } as any, { $set: { state: 'queued', leaseUntil: new Date(0) } })
    await owedAgain('invoice.posted')
    await owedAgain('payment.recorded')
    const linked = String(((await Invoice.collection.findOne({ _id: w.ids.invoice50 } as any)) as any).journalEntryId)
    await Invoice.collection.updateOne({ _id: w.ids.invoice50 } as any, { $unset: { journalEntryId: '' } })
    await Invoice.collection.updateOne({ _id: w.ids.paid52 } as any, { $unset: { 'payments.0.journalEntryId': '' } })
    await again('invoices', w.ids.invoice50)
    await again('invoices', w.ids.paid52)
    expect(String(((await Invoice.collection.findOne({ _id: w.ids.invoice50 } as any)) as any).journalEntryId)).toBe(linked)
    // The session: its entry made, its link not.
    await owedAgain('pos.session.closed')
    await POSSession.collection.updateOne({ _id: w.ids.session } as any, { $unset: { journalEntryId: '' } })
    await again('auditlogs', w.ids.audit)
    expect((await FencedImportItem.findOne({ exportId: w.ex._id, coll: 'possessions' }).lean()) as any).toMatchObject({ outcome: 'imported', detail: 'closed' })
    expect(((await POSSession.collection.findOne({ _id: w.ids.session } as any)) as any).journalEntryId).toBeTruthy()
    expect(await JournalEntry.countDocuments({ orgId: w.oid })).toBe(entries)
    // A draft of the sale's stock, never confirmed: the goods have not moved.
    await StockMovement.collection.updateOne({ orgId: w.oid, invoiceId: w.ids.invoice50 } as any, { $set: { status: 'draft' } })
    await StockLevel.updateOne({ orgId: w.oid, productId: w.bolt._id, warehouseId: w.wh._id }, { $inc: { quantity: 2, availableQuantity: 2 } })
    await again('invoices', w.ids.invoice50)
    expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.invoice50 })).toBe(1)
    expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(bolt)
  }, 120_000)

  // ── The review of #1749: what a cut, a second process and an open day leave ──
  describe('nothing is lost, booked twice or called done that is not (#1691, #1694)', () => {
    const go = async (w: any) => {
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      return runToEnd(w.ex._id)
    }
    const said = async (w: any, coll: string, id: unknown) => (await FencedImportItem.findOne({ exportId: w.ex._id, coll, docKey: String(id) }).lean()) as any
    /** The numbers of the card, and of the lists under it. */
    const asSaid = async (w: any) => {
      const [v] = await fencedExportsOf(w.orgId)
      const listed = v.legal.filter(l => l.needsPerson)
      return { t: v.import!.tally!, listed, inLists: listed.length + v.others.filter(o => !['without_file', 'brought_back'].includes(o.reason)).reduce((n, o) => n + o.n, 0), v }
    }
    const storno = (r: any) => ({
      _id: oid(), orgId: r.orgId, type: 'cash_storno', direction: 'outgoing', invoiceNumber: `CS-${year}-00020`, status: 'paid', issueDate: r.at, createdAt: r.at, currency: 'EUR', exchangeRate: 1, subtotal: 30, taxTotal: 6, total: 36, amountPaid: 36, amountDue: 0,
      lines: [line(r.ids.newProduct, r.wh._id, 3)], payments: [{ _id: oid(), date: r.at, method: 'cash', amount: 36 }], relatedInvoiceId: r.ids.cashSale, completedAt: r.at,
      register: { origin: 'pos', sessionId: r.ids.session, warehouseId: r.wh._id, unp: 'ED123456-0001-0000010', fiscal: { mode: 'fiscal', state: 'printed' }, storno: { originalId: r.ids.cashSale, reason: 'customer_return' } },
    })

    it('a session that was open when the server was lost: its entry is a person\'s, and it says that late sales came into it', async () => {
      let entry: any
      const w = await world({
        more: r => ({ journalentries: [(entry = { _id: oid(), orgId: r.orgId, entryNumber: 'JE-S', date: r.at, sourceModule: 'pos', sourceId: r.ids.session, lines: [] })] }),
        alsoHere: r => ({ possessions: [{ _id: r.ids.session, orgId: r.orgId, sessionNumber: 'POS-2026-000009', status: 'closed', warehouseId: r.wh._id, openedAt: r.at, closedAt: r.at, openingBalance: 0, closingBalance: 0, totalSales: 0, totalCash: 0 }] }),
      })
      await go(w)
      expect(await said(w, 'journalentries', entry._id)).toMatchObject({ outcome: 'skipped', reason: 'not_imported_kind' })
      expect(await said(w, 'possessions', w.ids.session)).toMatchObject({ outcome: 'skipped', reason: 'late_sales' })
      expect((await said(w, 'possessions', w.ids.session)).detail).toContain('1 of its sales')
      const a = await asSaid(w)
      expect(a.v.others.map(o => o.reason)).toContain('late_sales')
      expect(a.t.person).toBe(a.inLists)
    }, 120_000)

    it('a receipt in doubt stands in the list; the card and the list count the same, a number issued twice too, a draft that got the next one not', async () => {
      const w = await world({ deadReceipt: true })
      await go(w)
      expect(await said(w, 'invoices', w.ids.dead)).toMatchObject({ outcome: 'imported', reason: 'in_doubt' })
      const { t, listed, inLists } = await asSaid(w)
      expect(listed.map(l => l.id).sort()).toEqual([w.ids.dead, w.ids.clash, w.ids.missing].map(String).sort())
      expect(t.person + t.notBooked).toBe(inLists)
    }, 120_000)

    it('a refund in doubt too', async () => {
      const w = await world({ deadReceipt: true, deadRefund: true })
      await go(w)
      expect((await asSaid(w)).listed.map(l => l.id)).toContain(String(w.ids.dead))
    }, 120_000)

    it('a movement somebody is confirming is no outcome: nothing is said, and a later tick goes on', async () => {
      let s: any
      const w = await world({ more: r => ({ invoices: [(s = storno(r))] }) })
      // An earlier release's pass, cut while it confirmed the sale's stock: the sale is in, its draft held for ten minutes.
      const site = (mongoose.connection as any).client.db(siteDbName)
      const sale = await site.collection('invoices').findOne({ _id: w.ids.cashSale })
      await db().collection('invoices').insertOne({ ...sale, importedFrom: { kind: 'fenced_export', exportId: w.ex._id, moveId: w.ex.moveId, nodeId: NODE, at: new Date(), by: w.admin._id } })
      const held = await db().collection('stockmovements').insertOne({ _id: oid(), orgId: w.oid, movementNumber: `SM-${year}-00120`, type: 'dispatch', status: 'draft', date: new Date(), fromWarehouseId: w.wh._id, invoiceId: w.ids.cashSale, lines: [{ productId: w.ids.newProduct, quantity: 3, unitCost: 10 }], claimedUntil: new Date(Date.now() + 480_000) })
      // Its goods of another store have left already: what is held is no reason to call the sale booked in part for good.
      await db().collection('stockmovements').insertOne({ _id: oid(), orgId: w.oid, movementNumber: `SM-${year}-00121`, type: 'dispatch', status: 'completed', date: new Date(), fromWarehouseId: oid(), invoiceId: w.ids.cashSale, lines: [] })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      for (let i = 0; i < 3; i++) await fencedImportTick()
      const row: any = await FencedExport.findById(w.ex._id).lean()
      expect([row.import.state, row.import.error, row.import.leaseUntil]).toEqual(['running', undefined, null])
      expect(await said(w, 'invoices', w.ids.cashSale)).toBeNull()
      expect(await said(w, 'invoices', s._id)).toBeNull()
      expect(await Invoice.exists({ _id: w.ids.cashSale })).toBeTruthy()
      // The hold lapses, as after a crash.
      await db().collection('stockmovements').updateOne({ _id: held.insertedId }, { $set: { claimedUntil: new Date(0) } })
      await runToEnd(w.ex._id)
      expect(await said(w, 'invoices', w.ids.cashSale)).toMatchObject({ outcome: 'imported' })
      expect((await said(w, 'invoices', s._id)).reason).toBeUndefined()
      expect(await stockOf(w.oid, w.ids.newProduct, w.wh._id)).toBe(0)
    }, 120_000)

    it('⚠ a process that lost the import writes nothing more, though it had checked: no sale, no stock, no entry, no word of it', async () => {
      const w = await world()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const look = Invoice.collection.findOne
      let taken = false
      // Another process takes the import over right as this one looks for its first sale: after every check, before the write.
      ;(Invoice.collection as any).findOne = async function (...a: any[]) {
        const r = await (look as any).apply(this, a)
        if (!taken) {
          taken = true
          await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.holder': 'another', 'import.leaseUntil': new Date(Date.now() + 60_000) } })
        }
        return r
      }
      const sales = await Invoice.countDocuments({ orgId: w.oid })
      try {
        await fencedImportTick()
      } finally {
        ;(Invoice.collection as any).findOne = look
      }
      expect(taken).toBe(true)
      expect(await Invoice.countDocuments({ orgId: w.oid })).toBe(sales)
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'invoices' })).toBe(0)
      expect(await JournalEntry.countDocuments({ orgId: w.oid })).toBe(0)
      const row: any = await FencedExport.findById(w.ex._id).lean()
      expect([row.import.holder, row.import.error]).toEqual(['another', undefined])
      // The other one, gone too: the next goes on.
      await FencedExport.updateOne({ _id: w.ex._id }, { $set: { 'import.leaseUntil': null } })
      await runToEnd(w.ex._id)
      expect(await said(w, 'invoices', w.ids.invoice50)).toMatchObject({ outcome: 'imported' })
    }, 120_000)

    it('a sale whose stock cannot be booked leaves nothing behind, its number and its movement neither', async () => {
      const w = await world({ more: r => ({ invoices: [{ _id: r.ids.gone, orgId: r.orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00077`, status: 'sent', issueDate: r.at, contactId: r.customer._id, currency: 'EUR', total: 12, lines: [line(r.bolt._id, undefined, 1)], payments: [] }] }) })
      await go(w)
      const i = await said(w, 'invoices', w.ids.gone)
      expect(i.outcome).toBe('failed')
      expect(await Invoice.exists({ _id: w.ids.gone })).toBeNull()
      expect(await StockMovement.exists({ orgId: w.oid, invoiceId: w.ids.gone } as any)).toBeNull()
      expect(await AuditLog.countDocuments({ orgId: w.oid, action: 'import', entityId: w.ids.gone })).toBe(0)
    }, 120_000)

    it('a list of what lgrai.app held is never made again after the flip, and what a late one wrote is read by nobody', async () => {
      let c: any
      const w = await world({ more: r => ({ contacts: [(c = { _id: oid(), orgId: r.orgId, companyName: 'Twice', type: 'customer', isActive: true })] }), alsoHere: r => r.added })
      await db().collection('contacts').deleteOne({ _id: c._id })
      expect(await keepHeld({ _id: w.ex.moveId, orgId: w.oid } as any)).toBeNull()
      // One that began before the flip and wrote after it.
      await PromotionHeld.create({ orgId: w.oid, moveId: w.ex.moveId, list: 'late', coll: 'contacts', part: 0, open: true, ids: [] })
      expect(await (await heldAtPromotion(w.ex.moveId)).deleted('contacts', c)).toBe('deleted_here')
      await go(w)
      expect(await said(w, 'contacts', c._id)).toMatchObject({ outcome: 'skipped', reason: 'deleted_here' })
    }, 120_000)

    it('without a list, an article\'s category comes in with it, and so do those above it', async () => {
      const o: any = {}
      const w = await world({ noList: true, more: (r) => {
        o.top = { _id: oid(), orgId: r.orgId, name: 'Top' }
        o.cat = { _id: oid(), orgId: r.orgId, name: 'Under it', parentId: o.top._id }
        o.lone = { _id: oid(), orgId: r.orgId, name: 'Nobody\'s' }
        o.p = { _id: oid(), orgId: r.orgId, name: 'New', sku: 'NP1', categoryId: o.cat._id, sellingPrice: 1, isActive: true }
        return { productcategories: [o.top, o.cat, o.lone], products: [o.p], invoices: [{ _id: oid(), orgId: r.orgId, type: 'invoice', direction: 'outgoing', invoiceNumber: `INV-${year}-00071`, status: 'sent', issueDate: r.at, contactId: r.customer._id, currency: 'EUR', total: 12, lines: [line(o.p._id, r.wh._id, 1)], payments: [] }] }
      } })
      await go(w)
      for (const id of [o.top._id, o.cat._id]) expect(await said(w, 'productcategories', id)).toMatchObject({ outcome: 'imported' })
      expect(await said(w, 'productcategories', o.lone._id)).toMatchObject({ outcome: 'skipped', reason: 'maybe_deleted_here' })
    }, 120_000)

    it('a pass goes on where the last one stood, however short each is, and says each document once', async () => {
      const w = await world({ everything: true })
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const stood: string[] = []
      for (let i = 0; i < 60; i++) {
        await fencedImportTick(new Date(), 0)
        const row: any = await FencedExport.findById(w.ex._id).lean()
        if (row.import.state === 'done') break
        expect(row.import.leaseUntil).toBeNull()
        if (row.import.at) stood.push(`${row.import.at.phase}.${String(row.import.at.n).padStart(3, '0')}`)
      }
      const row: any = await FencedExport.findById(w.ex._id).lean()
      expect([row.import.state, row.import.at, row.import.holder]).toEqual(['done', undefined, undefined])
      expect(stood.length).toBeGreaterThan(3)
      expect(stood).toEqual([...stood].sort())
      expect(await FencedImportItem.countDocuments({ exportId: w.ex._id })).toBe(w.ex.summary.documents + w.ex.summary.deleted)
      expect(await stockOf(w.oid, w.bolt._id, w.wh._id)).toBe(11)
    }, 120_000)
  })

  describe('a server that stops in the middle of an import (#1756)', () => {
    const importOf = async (w: any) => ((await FencedExport.findById(w.ex._id).lean()) as any).import
    const rowsOf = async (w: any) => (await FencedImportItem.find({ exportId: w.ex._id, coll: 'invoices' }, { docKey: 1 }).lean()).map(r => String(r.docKey))

    it('finishes the sale in hand before it goes, begins no other, lets the import go, and the next process brings the rest in once', async () => {
      const w = await world()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const stop = stopInTheHandOf(w.ids.invoice50, async () => ({
        said: await rowsOf(w), booked: await StockMovement.countDocuments({ orgId: w.oid, invoiceId: w.ids.invoice50 }), lease: (await importOf(w)).leaseUntil,
      }))
      try {
        const pass = fencedImportTick()
        const atExit = await stop.ended
        expect(atExit.booked).toBe(1)
        expect(atExit.said).toContain(String(w.ids.invoice50))
        expect(atExit.lease).toBeNull()
        await pass
        // Nothing after it, and no failure said of the import or of a sale.
        expect(await rowsOf(w)).toEqual(atExit.said)
        expect(await Invoice.countDocuments({ _id: { $in: [w.ids.cashSale, w.ids.paid52] } })).toBe(0)
        const imp = await importOf(w)
        expect([imp.state, imp.error, imp.leaseUntil]).toEqual(['running', undefined, null])
        // A tick that comes all the same begins nothing.
        await fencedImportTick()
        expect(await rowsOf(w)).toEqual(atExit.said)
      } finally {
        stop.forget()
      }
      await runToEnd(w.ex._id)
      for (const id of [w.ids.invoice50, w.ids.cashSale]) expect(await StockMovement.countDocuments({ orgId: w.oid, invoiceId: id })).toBe(1)
      expect((await rowsOf(w)).length).toBe(new Set(await rowsOf(w)).size)
      expect(await stockOf(w.oid, w.ids.newProduct, w.wh._id)).toBe(-3)
    }, 90_000)

    it('stopped at the import\'s end, it makes no further session\'s entry', async () => {
      const w = await world()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      await runToEnd(w.ex._id)
      const owed = { orgId: w.oid, event: 'pos.session.closed' }
      expect((await PostingJob.deleteMany(owed)).deletedCount).toBe(1)
      haltSchedulers()
      try {
        expect((await captureRejection(finishRun(w.orgId, w.ex._id, String(w.admin._id))))?.name).toBe('ServerStopsError')
        expect(await PostingJob.countDocuments(owed)).toBe(0)
      } finally {
        forgetHalt()
      }
      expect(await finishRun(w.orgId, w.ex._id, String(w.admin._id))).toEqual((await FencedExport.findById(w.ex._id).lean() as any).import.counts)
    }, 90_000)

    it('stopped between two of the files it puts apart, it leaves them and the import\'s end to the next process', async () => {
      const w = await world()
      await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
      const write = disk.write
      disk.write = async (...a) => { haltSchedulers(); return write(...a) }
      try {
        await fencedImportTick()
        // The first file's bytes were under way: neither its row nor the import's end.
        expect(await FencedImportItem.countDocuments({ exportId: w.ex._id, coll: 'docfiles' })).toBe(0)
        const imp = await importOf(w)
        expect([imp.state, imp.error, imp.leaseUntil]).toEqual(['running', undefined, null])
      } finally {
        disk.write = write
        forgetHalt()
      }
      const done = await runToEnd(w.ex._id)
      expect(existsSync(join(root, 'global', ...w.rel.split('/')))).toBe(true)
      expect(done.import.error).toBeUndefined()
    }, 90_000)
  })

  it('imports only a received export, of its own org', async () => {
    const w = await world()
    await FencedExport.updateOne({ _id: w.ex._id }, { $set: { state: 'refused' } })
    expect((await captureRejection(requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })))?.code).toBe('not_received')
    const other = await createTestOrg({ slug: `fenced-other-${n}` } as any)
    expect((await captureRejection(requestFencedImport(String(other._id), String(w.ex._id), { id: String(w.admin._id) })))?.code).toBe('not_found')
    expect(await fencedImportTick()).toBe(0)
    // Asked for while the org was written here, but it moved to a server since: nothing is written.
    await FencedExport.updateOne({ _id: w.ex._id }, { $set: { state: 'received' } })
    await requestFencedImport(w.orgId, String(w.ex._id), { id: String(w.admin._id) })
    await OrgHome.collection.insertOne({ orgId: w.oid, home: 'master-somewhereelse00', epoch: 3, state: 'active', since: new Date() } as any)
    forgetAllHomes()
    expect(await fencedImportTick()).toBe(0)
    expect(((await FencedExport.findById(w.ex._id).lean()) as any).import.error).toBeTruthy()
    expect(await Invoice.exists({ _id: w.ids.invoice50 })).toBeNull()
    expect(await FencedImportItem.countDocuments({ exportId: w.ex._id })).toBe(0)
  }, 60_000)
})
