import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import ExcelJS from 'exceljs'
import { setupTestDB, teardownTestDB } from '../setup'
import {
  createTestAccount, createTestBankAccount, createTestContact, createTestInvoice, createTestJournalEntry, createTestOrg,
  createTestProduct, createTestStockMovement, createTestUser, createTestWarehouse,
} from '../helpers/factories'
import { createApiApp } from '../../../api/src/api.js'
import { spaErrorHandler } from '../../../api/src/spa-fallback.js'
import { config } from 'config'
import { Account, AccountingAnalytic, DocFile, IMPORTED_OPENING, Invoice, JournalEntry, Order, Org, StockMovement, User } from 'db/models'
import { loadGroupCosts } from 'services/biz/accounting-books/group-cost.service'
import { GOODS_ROOT } from 'services/biz/accounting-books/posting-rule-seed'
import { tokenize } from 'services/biz/auth.service'
import { planDeleteDocFiles } from 'services/biz/files/doc-delete.service'
import { listFilter } from 'services/biz/document/document-list'
import { journalListFilter } from 'services/biz/journal-header.service'
import { listJournal } from 'services/biz/cash-register/journal.service'
import { documentDayWindow, localInstant } from 'services/biz/local-day'

/**
 * #1919: a filter "from the 1st to the 31st" takes the organisation's days, on a list, its export, its tiles and the report of
 * the same documents alike, so their totals agree. Each holds documents of both kinds at both ends of a month and of a year:
 * a MOMENT at 23:50, 00:10 and 01:59 by the shop's clock (a till's sale, what a document booked), and a STORED DAY (00:00 UTC
 * of it), which west of UTC is still the evening before (#1457).
 *
 * The process runs in UTC as the container does; `SERVER_TZ=Europe/Sofia` runs it as a shop's own server does, on the PC's zone.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
let app: Elysia
let tzBefore: string | undefined

beforeAll(async () => {
  tzBefore = process.env.TZ
  process.env.TZ = process.env.SERVER_TZ || 'UTC'
  await setupTestDB()
  app = new Elysia().onError(spaErrorHandler({}) as any).use(createApiApp()) as any
}, 60_000)
afterAll(async () => {
  if (tzBefore === undefined) delete process.env.TZ
  else process.env.TZ = tzBefore
  await teardownTestDB()
}, 60_000)

const stored = (day: string) => new Date(`${day}T00:00:00.000Z`)
const PERIODS = [['2026-07-01', '2026-07-31'], ['2026-01-01', '2026-12-31']] as const
/** The days around both ends of both periods. */
const DAYS = ['2025-12-31', '2026-01-01', '2026-06-30', '2026-07-01', '2026-07-31', '2026-08-01', '2026-12-31', '2027-01-01']
const TIMES = [[23, 50], [0, 10], [1, 59]] as const

interface Seeded { day: string; at: Date; total: number }
/** Every day of `DAYS` as a stored day and at each of `TIMES`, each with a total of its own, so a sum names what is in it. */
function seeds(zone: string): Seeded[] {
  const out: Seeded[] = []
  for (const day of DAYS) {
    for (const at of [stored(day), ...TIMES.map(([h, m]) => localInstant(day, h, m, 0, 0, zone))]) out.push({ day, at, total: 1000 + 2 ** (out.length % 16) + (out.length >= 16 ? 0.5 : 0) })
  }
  return out
}
const within = (rows: Seeded[], [from, to]: readonly [string, string]) => rows.filter(r => r.day >= from && r.day <= to)
const sum = (ns: number[]) => Math.round(ns.reduce((s, n) => s + n, 0) * 100) / 100

const ZONES = ['Europe/Sofia', 'Europe/Berlin', 'America/New_York']

for (const zone of ZONES) {
  describe(`${zone}: a period's documents`, () => {
    let orgId: string
    let org: any
    let user: any
    let send: (method: string, path: string, body?: unknown) => Promise<Response>
    const rows = seeds(zone)

    const json = async (method: string, path: string, body?: unknown) => {
      const res = await send(method, path, body)
      if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`)
      return await res.json() as any
    }
    /** The document numbers a sheet holds. */
    async function numbersOf(path: string, body: unknown): Promise<string[]> {
      const res = await send('POST', path, body)
      if (res.status === 404) return []
      if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`)
      const book = new ExcelJS.Workbook()
      await book.xlsx.load(await res.arrayBuffer() as any)
      const found = new Set<string>()
      book.worksheets[0]!.eachRow(row => row.eachCell((cell) => { for (const n of String(cell.value ?? '').match(/\b(OUT|CRS|BIL)-\d+\b/g) ?? []) found.add(n) }))
      return [...found].sort()
    }

    beforeAll(async () => {
      org = await createTestOrg()
      orgId = String(org._id)
      await Org.collection.updateOne({ _id: org._id }, { $set: { 'settings.timezone': zone } })
      user = await createTestUser(org._id)
      const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(user._id).exec())!))
      send = (method, path, body) => app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })) as Promise<Response>
      const contact: any = await createTestContact(org._id)
      const warehouse: any = await createTestWarehouse(org._id)
      const bolt: any = await createTestProduct(org._id)
      const kinds = [['OUT', 'invoice', 'outgoing', 'sent'], ['BIL', 'invoice', 'incoming', 'received'], ['CRS', 'cash_sale', 'outgoing', 'paid']] as const
      for (const [i, r] of rows.entries()) {
        for (const [prefix, type, direction, status] of kinds) {
          await createTestInvoice(org._id, contact._id, {
            invoiceNumber: `${prefix}-${i}`, type, direction, status, issueDate: r.at, dueDate: r.at, subtotal: r.total, taxTotal: 0, total: r.total,
            totalBase: r.total, amountDue: status === 'paid' ? 0 : r.total, ...(status === 'paid' ? { amountPaid: r.total, paidAt: new Date() } : {}),
          } as any)
        }
        await createTestStockMovement(org._id, {
          movementNumber: `MOV-${i}`, type: 'receipt', status: 'confirmed', createdBy: user._id, date: r.at, toWarehouseId: warehouse._id, totalAmount: r.total,
          lines: [{ productId: bolt._id, quantity: 1, unitCost: r.total, totalCost: r.total }],
        } as any)
        await Order.create({
          orgId: org._id, orderNumber: `ORD-${i}`, status: 'sent', statusHistory: [{ status: 'sent', changedAt: r.at }], issueDate: r.at, currency: 'EUR', exchangeRate: 1, createdBy: user._id,
          supplierGroups: [{ supplierId: contact._id, lines: [{ productId: bolt._id, description: 'Болт', quantity: 1, unit: 'бр', allocations: [{ warehouseId: warehouse._id, quantity: 1 }] }] }],
        } as any)
        await createTestJournalEntry(org._id, org._id, user._id, { entryNumber: `JE-${i}`, date: r.at, status: 'posted', totalDebit: r.total, totalCredit: r.total } as any)
      }
    }, 60_000)

    for (const period of PERIODS) {
      const [from, to] = period
      const wanted = within(rows, period)
      const names = (prefix: string) => rows.flatMap((r, i) => (wanted.includes(r) ? [`${prefix}-${i}`] : [])).sort()
      const total = sum(wanted.map(r => r.total))
      const report = (id: string, params: Record<string, unknown> = {}) => json('POST', `/reports/${id}/run`, { params: { period: { from, to }, ...params } })

      it(`${from} to ${to}: the invoices' list, tiles, exports and report hold the same documents`, async () => {
        for (const [prefix, query, kind, id, docType] of [
          ['OUT', 'type=invoice&direction=outgoing', 'outgoing', 'sales-documents', 'invoice'],
          ['BIL', 'type=invoice&direction=incoming', 'incoming', 'purchase-documents', 'bill'],
          ['CRS', 'type=cash_sale', 'cash_register', 'cash-register', 'cash_sale'],
        ] as const) {
          const list = await json('GET', `/invoices?${query}&startDate=${from}&endDate=${to}&size=0`)
          expect({ prefix, on: 'list', numbers: list.invoices.map((d: any) => d.invoiceNumber).sort() }).toEqual({ prefix, on: 'list', numbers: names(prefix) })
          const listed = sum(list.invoices.map((d: any) => d.total))
          const ran = await report(id)
          const days = Object.fromEntries(ran.rows.map((r: any) => [r.number, String(r.date).slice(0, 10)]))
          expect({ prefix, listed, reported: sum(ran.rows.map((r: any) => r.total)) }).toEqual({ prefix, listed: total, reported: total })
          expect(days).toEqual(Object.fromEntries(rows.flatMap((r, i) => (wanted.includes(r) ? [[`${prefix}-${i}`, r.day]] : []))))
          const body = { startDate: from, endDate: to, format: 'xlsx', mode: 'compact', locale: 'en' }
          expect({ prefix, on: 'kind', numbers: await numbersOf(`/invoicing/export/kind/${kind}`, body) }).toEqual({ prefix, on: 'kind', numbers: names(prefix) })
          expect({ prefix, on: 'export', numbers: await numbersOf('/invoicing/export/list', { ...body, docType }) }).toEqual({ prefix, on: 'export', numbers: names(prefix) })
          if (prefix === 'CRS') {
            const till = await listJournal({ orgId, dateFrom: from, dateTo: to, timeZone: zone, page: 0, size: 100 } as any)
            expect({ on: 'till', numbers: till.rows.map((r: any) => r.number).sort() }).toEqual({ on: 'till', numbers: names('CRS') })
            continue
          }
          const { summary } = await json('GET', `/invoices/summary?${query}&startDate=${from}&endDate=${to}`)
          expect({ prefix, tile: summary.outstanding }).toEqual({ prefix, tile: { amount: total, count: wanted.length } })
        }
        // A list of several types, as a customer's documents are.
        const mixed = await json('GET', `/invoices?types=invoice,cash_sale&direction=outgoing&startDate=${from}&endDate=${to}&size=0`)
        expect(mixed.invoices.map((d: any) => d.invoiceNumber).sort()).toEqual([...names('OUT'), ...names('CRS')].sort())
      }, 60_000)

      it(`${from} to ${to}: the movements' list and their report hold the same movements`, async () => {
        const list = await json('GET', `/warehouse/movement?dateFrom=${from}&dateTo=${to}&size=0`)
        expect(list.stockMovements.map((m: any) => m.movementNumber).sort()).toEqual(names('MOV'))
        const ran = await report('stock-movements', { groupBy: 'document' })
        expect(Object.fromEntries(ran.rows.map((r: any) => [r.movementNumber, String(r.date).slice(0, 10)])))
          .toEqual(Object.fromEntries(rows.flatMap((r, i) => (wanted.includes(r) ? [[`MOV-${i}`, r.day]] : []))))
        expect(sum(ran.rows.map((r: any) => r.totalCost))).toBe(total)
      }, 60_000)

      it(`${from} to ${to}: the supplier orders' report`, async () => {
        const ran = await report('order-sheet')
        expect(Object.fromEntries(ran.rows.map((r: any) => [r.orderNumber, String(r.date).slice(0, 10)])))
          .toEqual(Object.fromEntries(rows.flatMap((r, i) => (wanted.includes(r) ? [[`ORD-${i}`, r.day]] : []))))
      }, 60_000)

      it(`${from} to ${to}: the journal`, async () => {
        const list = await json('GET', `/accounting/journal?startDate=${from}&endDate=${to}&size=0`)
        const entries = list.journalEntries
        expect(entries.map((e: any) => e.entryNumber).sort()).toEqual(names('JE'))
        expect(sum(entries.map((e: any) => e.totalDebit))).toBe(total)
      }, 60_000)
    }

    it('"another month" compares the month an entry names with the month of its day', async () => {
      for (const [i, r] of rows.entries()) await JournalEntry.updateOne({ orgId: org._id, entryNumber: `JE-${i}` }, { $set: { reportingMonth: r.day.slice(0, 7).replace('-', '') } })
      const off = rows.findIndex(r => r.day === '2026-07-31')
      await JournalEntry.updateOne({ orgId: org._id, entryNumber: `JE-${off}` }, { $set: { reportingMonth: '202608' } })
      const list = await json('GET', '/accounting/journal?otherMonth=true&size=0')
      expect(list.journalEntries.map((e: any) => e.entryNumber)).toEqual([`JE-${off}`])
    }, 60_000)

    it('the books side of a reconciliation runs to the end of the org\'s day', async () => {
      const gl: any = await createTestAccount(org._id, { code: '503' } as any)
      const bank: any = await createTestBankAccount(org._id, { accountId: gl._id } as any)
      const line = (n: number) => ({ accountId: gl._id, debit: n, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: n, baseCredit: 0 })
      for (const [i, r] of rows.entries()) await createTestJournalEntry(org._id, org._id, user._id, { entryNumber: `BNK-${i}`, date: r.at, status: 'posted', lines: [line(r.total)] } as any)
      const view = await json('GET', `/accounting/reconciliation/transactions?bankAccountId=${bank._id}&date=2026-07-31`)
      expect(view.bookBalance).toBe(sum(rows.filter(r => r.day <= '2026-07-31').map(r => r.total)))
    }, 60_000)

    it('a goods group leaves at the average of its day: what was booked at 00:10 is the new day\'s', async () => {
      const goods: any = await createTestAccount(org._id, { code: '304' } as any)
      const root: any = await AccountingAnalytic.create({ orgId: org._id, root: GOODS_ROOT, path: `${GOODS_ROOT}\\Болтове`, name: 'Болтове', nameLower: 'болтове', kind: 'goods_group' } as any)
      const buy = (quantity: number, value: number, date: Date) => createTestJournalEntry(org._id, org._id, user._id, {
        date, status: 'posted', ledger: 'books',
        lines: [{ accountId: goods._id, analyticId: root._id, side: 'debit', quantity, debit: value, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: value, baseCredit: 0 }],
      } as any)
      await buy(10, 10, stored('2026-07-10'))
      await buy(10, 30, localInstant('2026-07-15', 0, 10, 0, 0, zone))
      const costs = await loadGroupCosts(orgId, stored('2026-07-15'), stored('2026-07-16'))
      const at = (day: string) => costs.stateAt(String(root._id), stored(day))?.quantity ?? 0
      expect([at('2026-07-15'), at('2026-07-16')]).toEqual([10, 20])
    }, 60_000)

    it('a goods group\'s average counts what was bought at 00:10 of the day its books open', async () => {
      const goods: any = (await Account.findOne({ orgId, code: '304' }).lean()) ?? (await createTestAccount(org._id, { code: '304' } as any))
      const group: any = await AccountingAnalytic.create({ orgId: org._id, root: GOODS_ROOT, path: `${GOODS_ROOT}\\Гайки`, name: 'Гайки', nameLower: 'гайки', kind: 'goods_group' } as any)
      const buy = (quantity: number, date: Date, over: Record<string, unknown> = {}) => createTestJournalEntry(org._id, org._id, user._id, {
        date, status: 'posted', ledger: 'books', ...over,
        lines: [{ accountId: goods._id, analyticId: group._id, side: 'debit', quantity, debit: quantity, credit: 0, currency: 'EUR', exchangeRate: 1, baseDebit: quantity, baseCredit: 0 }],
      } as any)
      await buy(10, stored('2026-08-10'), IMPORTED_OPENING)
      await buy(5, localInstant('2026-08-10', 0, 10, 0, 0, zone))
      await buy(7, localInstant('2026-08-09', 23, 50, 0, 0, zone))
      const costs = await loadGroupCosts(orgId, stored('2026-08-10'), stored('2026-08-12'))
      expect(costs.stateAt(String(group._id), stored('2026-08-11'))?.quantity).toBe(15)
    }, 60_000)

    it('the plan of a file\'s delete names a document\'s and a movement\'s day', async () => {
      const i = rows.findIndex(r => r.day === '2026-07-31' && r.at.getTime() === localInstant('2026-07-31', 0, 10, 0, 0, zone).getTime())
      const ids = [(await Invoice.findOne({ orgId, invoiceNumber: `BIL-${i}` }).lean())!._id, (await StockMovement.findOne({ orgId, movementNumber: `MOV-${i}` }).lean())!._id]
      const file: any = await DocFile.collection.insertOne({ orgId: org._id, docNumber: 'F1', docType: 'bill', originalName: 'f1.pdf', status: 'committed', version: 1, committedIds: ids } as any)
      const plan: any = (await planDeleteDocFiles(orgId, [String(file.insertedId)], { rollback: true })).plans[0]
      expect([plan.invoices[0]?.issueDate, plan.movements[0]?.date]).toEqual(['2026-07-31', '2026-07-31'])
    }, 60_000)
  })
}

/**
 * One range on the date, so the index that ends in it bounds the read as before: no document outside the period is read. The planner
 * chooses by what it finds, so the plans are read on an org with two years of documents.
 */
describe('a period reads its index, and nothing outside the period', () => {
  const N = 1460
  const from = '2026-07-01', to = '2026-07-31'
  const utc = { $gte: new Date(`${from}T00:00:00.000Z`), $lte: new Date(`${to}T23:59:59.999Z`) }
  let orgId: string
  let org: any

  beforeAll(async () => {
    org = await createTestOrg()
    orgId = String(org._id)
    const [invoice, movement, entry]: any[] = await Promise.all([
      createTestInvoice(org._id, org._id, { status: 'sent' }), createTestStockMovement(org._id), createTestJournalEntry(org._id, org._id, org._id, { status: 'posted' }),
    ])
    // Two years, a document every twelve hours: a stored day, then a moment.
    const many = (one: any, field: string, number: string) => Array.from({ length: N }, (_, i) => {
      const { _id, id, ...rest } = one.toObject()
      return { ...rest, orgId: org._id, [number]: `N-${String(i).padStart(5, '0')}`, [field]: new Date(Date.UTC(2025, 6, 1) + i * 43_200_000) }
    })
    await Invoice.collection.insertMany(many(invoice, 'issueDate', 'invoiceNumber'))
    await StockMovement.collection.insertMany(many(movement, 'date', 'movementNumber'))
    await JournalEntry.collection.insertMany(many(entry, 'date', 'entryNumber'))
  }, 60_000)

  const indexOf = (stage: any): string | undefined => stage?.indexName ?? (stage?.inputStage ? indexOf(stage.inputStage) : undefined)
  async function read(model: any, filter: Record<string, unknown>, by: string) {
    const x: any = await model.find(filter).sort({ [by]: -1 }).explain('executionStats')
    const plan = x.queryPlanner.winningPlan
    return { index: indexOf(plan.queryPlan ?? plan), extra: x.executionStats.totalDocsExamined - x.executionStats.nReturned, keys: x.executionStats.totalKeysExamined - x.executionStats.nReturned }
  }

  for (const zone of ['Europe/Sofia', 'America/New_York']) {
    it(zone, async () => {
      await Org.collection.updateOne({ _id: org._id }, { $set: { 'settings.timezone': zone } })
      const invoices = await listFilter(orgId, { type: 'invoice', direction: 'outgoing', startDate: from, endDate: to }, { role: 'admin', permissions: [] })
      const lists: Array<[string, any, Record<string, any>, string]> = [
        ['invoices', Invoice, invoices, 'issueDate'],
        ['movements', StockMovement, { orgId, date: documentDayWindow(from, to, zone) }, 'date'],
        ['journal', JournalEntry, journalListFilter(orgId, { startDate: from, endDate: to }, zone), 'date'],
      ]
      for (const [on, model, filter, by] of lists) {
        const before = await read(model, { ...filter, [by]: utc }, by)
        const after = await read(model, filter, by)
        expect({ on, index: after.index }).toEqual({ on, index: before.index })
        expect(after.index).toMatch(new RegExp(`_${by}_-?1$`))
        // West of UTC the stored day after the period is left out by the index's own bounds or read as one key.
        expect({ on, extra: after.extra <= before.extra + 2, keys: after.keys <= before.keys + 3 }).toEqual({ on, extra: true, keys: true })
      }
    }, 60_000)
  }
})
