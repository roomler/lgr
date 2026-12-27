import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import {
  AccountingAnalytic, AuditLog, BankAccount, Contact, Employee, EmploymentContract, FixedAsset, GroupCostOverride, Invoice, JournalEntry, Org, PayrollRun, PersonalDataKey, PostingRule, ProductGroupMap,
  Sequence, TaxReturn, VatRegisterEntry,
} from 'db/models'
import { importAnalytics, importChart, importJournalMonth, importOpening, finishImport } from 'services/biz/accounting-books/import.service'
import { linkBooks } from 'services/biz/accounting-books/link-books.service'
import { BOOKS_OUT_MODELS, booksOut, BooksOutError, manifestPath, planBooksOut, sealedStoreBundle } from 'services/biz/accounting-books/books-out.service'
import { companyBooksHeldIn } from 'services/biz/accounting-books/books-held'
import { loadGroupCosts } from 'services/biz/accounting-books/group-cost.service'
import { purchaseOrgsOf } from 'services/biz/accounting-books/purchases/pairing.service'
import { seedPostingRules } from 'services/biz/accounting-books/posting-rule.service'
import { postShadowSales } from 'services/biz/accounting-books/shadow-sales.service'
import { parseAnalyticsFile } from 'services/biz/accounting-books/plusminus-exports'
import type { ImportDocument } from 'services/biz/accounting-books/import.types'
import { compareSalesRegisterOf } from 'services/biz/vat-files/sales-register.service'
import { applyVatImport, planVatImport } from 'services/biz/vat-files/vat-return.service'
import { importContracts, importEmployees, importMonth } from 'services/biz/payroll/bg/import.service'
import { runItemPath } from 'services/biz/personal-data/crypto'
import { forOrg } from 'services/biz/personal-data/personal-data.service'
import { PERSONAL_DATA_MODELS, personalDataHeldIn } from 'services/biz/personal-data/sealed-paths'
import { generateBackupKeyPair } from 'services/biz/backup/backup-crypto'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { BOOKS_NEVER_CLONED } from 'services/biz/org-clone/policy'
import { preflightMove } from 'services/biz/move/move.service'
import { setupTestDB, teardownTestDB, testDbUri } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * #1718, the whole evening on made-up data: two stores keeping their shares of one company's books, a new home that is no
 * store filled beside them, the proofs, the books taken out of the first store, the switch, the night after it, the
 * move's preflight, and the way back. In order: each case starts where the one before it ended.
 */
const EIK = '999999999'
const A = '90001'
const B = '90002'
const G1 = 'СТОКИ:ТЕСТ ГРУПА 1'
const CUSTOMER = 'КЛИЕНТИ:Тест Клиент'
const BANK = 'БАНКОВИ СМЕТКИ:XX00BANK0000000000000001'
const CHART = [['101', 'Капитал'], ['204', 'Машини'], ['2414', 'Амортизация'], ['603', 'Разходи'], ['304', 'Стоки'], ['401', 'Доставчици'], ['411', 'Клиенти'], ['4531', 'ДДС покупки'], ['4532', 'ДДС продажби'], ['4539', 'ДДС внасяне'], ['501', 'Каса'], ['503', 'Банка'], ['702', 'Стоки'], ['703', 'Услуги']]
  .map(([code, name]) => ({ code, name }))
const ITEMS = parseAnalyticsFile(new TextEncoder().encode(JSON.stringify([
  { ap: 'СТОКИ', params: {}, group: 'true' }, { ap: G1, params: { 'МЯРКА': 'бр' } },
  { ap: 'КЛИЕНТИ', params: {}, group: 'true' }, { ap: CUSTOMER, params: { 'БУЛСТАТ': '000000011' } },
  { ap: 'БАНКОВИ СМЕТКИ', params: {}, group: 'true' }, { ap: BANK, params: {} },
  { ap: 'ДА', params: {}, group: 'true' }, { ap: 'ДА:Тестов актив', params: { 'СМЕТКА': '204', 'ДЕБИТ': '603', 'КРЕДИТ': '2414', 'МЕТОД': 'линеен', 'ДАТА': '15.03.2024', 'СТОЙНОСТ': '1200', 'ОБЩАСТОЙНОСТ': '1500', 'ПРОЦЕНТ': '15', 'СРОК': '6.6667', 'НАЧ.АМ.': '0', 'КАТ': '4' } },
])))
const MARCH: ImportDocument[] = [
  { date: '2026-03-02', docType: '+ФЕ', docNumber: '0000000123', vatKind: '1', total: 96, ops: [{ d: '304', k: '401', ad: G1, qty: 100, amount: 80 }, { d: '4531', k: '401', amount: 16 }] },
  { date: '2026-03-03', docType: '-ФЕ', docNumber: `${A}00001`, vatKind: '1', total: 24, ops: [{ d: '702', k: '304', ak: G1, qty: 10, amount: 5.1234 }, { d: '411', k: '702', ad: CUSTOMER, amount: 20 }, { d: '411', k: '4532', ad: CUSTOMER, amount: 4 }] },
  { date: '2026-03-04', docType: '-ФЕ', docNumber: `${B}00001`, vatKind: '1', total: 24, ops: [{ d: '702', k: '304', ak: G1, qty: 10, amount: 5 }, { d: '411', k: '702', ad: CUSTOMER, amount: 20 }, { d: '411', k: '4532', ad: CUSTOMER, amount: 4 }] },
  { date: '2026-03-12', docType: '+ББ', docNumber: '901', ops: [{ d: '503', k: '411', ad: BANK, ak: CUSTOMER, amount: 48 }] },
  { date: '2026-03-31', ops: [{ d: '4532', k: '4539', amount: 8 }] },
]
const APRIL: ImportDocument[] = [{ date: '2026-04-02', docType: '-ФЕ', docNumber: `${A}00002`, vatKind: '1', total: 12, ops: [{ d: '411', k: '702', ad: CUSTOMER, amount: 10 }, { d: '411', k: '4532', ad: CUSTOMER, amount: 2 }] }]
const COVERAGE = { from: '2026-01-01', to: '2026-12-31' }
const OPENING = {
  year: 2026, accounts: [{ code: '101', debit: 0, credit: 20 }, { code: '304', debit: 20, credit: 0 }],
  analytics: [{ code: '304', path: G1, debit: 20, credit: 0, quantity: 40 }],
}
const vatFiles = () => {
  const dir = join(import.meta.dir, '..', 'fixtures', 'vat-files', '202605', EIK)
  return readdirSync(dir).map(name => ({ name, bytes: new Uint8Array(readFileSync(join(dir, name))) }))
}
const PERSON = '7513020014'
const payrollRow = {
  month: 9, year: 2025, employerId: EIK, personId: PERSON, personIdKind: 0, surname: 'ПРИМЕРОВА', initials: 'ИП', insuredType: 1,
  from1: 0, to1: 0, from2: 0, to2: 0, from3: 0, to3: 0, from4: 0, to4: 0, from5: 0, to5: 0,
  totalDays: '2088', workedDays: 20, sickDays: 0, childcareDays: 0, noContributionDays: 0, unpaidLeaveDays: 0, employerSickDays: 0,
  hoursWorked: 160, overtimeHours: 0, qualificationGroup: 5, kid: '4690', mainActivityRow: 58, summedTimeCode: '0000',
  zoBaseSick: 0, zoRateSick: 0, insurableIncome: 2000, dooRateEmployer: 10.92, dooRateEmployee: 8.38, zoRateEmployer: 4.8, zoRateEmployee: 3.2,
  tzpbRate: 0.5, uchpfRate: 0, ppfRate: 0, upfRateEmployer: 2.8, upfRateEmployee: 2.2, healthOnlyBase: 0, healthOnlyRate: 0,
  grossPay: 2000, gvrsRate: 0, taxableIncome: 2000, tax: 172.44, netPay: 1551.96, kasaCode: 0, correctionCode: 0, developerId: '888888888',
}

let a: any, b: any, home: any = { slug: 'eve-books' }
let by: { id: string }
let dir: string
let bundle: string
const keys = generateBackupKeyPair()
const wasUpload = config.upload.dir
const REPO = join(import.meta.dir, '..', '..', '..', '..')

const run = { eik: EIK, dryRun: false }
/** What the nightly sends each org of a split: the same files. */
async function importBooks(orgId: string, dryRun = false) {
  await importChart(orgId, { ...run, dryRun, accounts: CHART }, by)
  await importAnalytics(orgId, { ...run, dryRun, items: ITEMS }, by)
  await importOpening(orgId, { ...run, dryRun, ...OPENING } as any, by)
  const months = []
  for (const [month, documents] of [['2026-03', MARCH], ['2026-04', APRIL]] as const) months.push(await importJournalMonth(orgId, { ...run, dryRun, month, coverage: COVERAGE, documents }, by))
  await finishImport(orgId, { ...run, dryRun } as any, by)
  return months
}
async function importVatAndPayroll(org: any) {
  await applyVatImport(String(org._id), await planVatImport(org, vatFiles()))
  await Org.updateOne({ _id: org._id }, { $set: { 'settings.payroll.engine': 'bg' } })
  await importEmployees(org._id, [{ personId: PERSON, personIdKind: 0, firstName: 'ИВА', lastName: 'ПРИМЕРОВА', active: true, knownFrom: '2025-09-01' }], { dryRun: false })
  await importContracts(org._id, { events: [], snapshots: [{ personId: PERSON, asOf: '2026-03-31', startDate: '2025-09-01', salary: 2000 }], people: [PERSON] }, { dryRun: false })
  await importMonth(org._id, by.id, { period: '202509', version: '20251010_120000', rows: [payrollRow] } as any, { dryRun: false })
}
const books = async (org: any) => ((await Org.findById(org._id).lean()) as any).settings.accounting.books
const request = () => ({ storeSlug: a.slug, storeId: String(a._id), homeSlug: home.slug, bundlePath: bundle, identity: keys.privateKey })
const codes = async (over = {}) => [...new Set((await planBooksOut({ ...request(), ...over })).refusals.map(r => r.code))]
const costOf = async (org: any) => {
  const g = await AccountingAnalytic.findOne({ orgId: org._id, path: G1 }).lean()
  return (await loadGroupCosts(String(org._id), new Date('2026-04-01'), new Date('2026-04-30'))).unitCost(String(g!._id), new Date('2026-04-30'))
}
const newBundle = async (name: string) => {
  bundle = join(dir, name)
  await sealedStoreBundle(String(a._id), a.slug, keys.publicKey, keys.privateKey, bundle)
}
const switchSpec = () => ({ booksSlug: home.slug, split: true, homeNoStore: true, from: a.slug, branches: [{ slug: a.slug, code: 'A', shareAtHome: true }, { slug: b.slug, code: 'B' }] })

beforeAll(async () => {
  await setupTestDB()
  dir = mkdtempSync(join(tmpdir(), 'books-home-'))
  config.upload.dir = join(dir, 'uploads')
  const org = { taxNumber: EIK, vatNumber: `BG${EIK}` }
  a = await createTestOrg({ slug: 'eve-a', name: 'Тест А', ...org } as any)
  b = await createTestOrg({ slug: 'eve-b', name: 'Тест Б', ...org } as any)
  by = { id: String((await createTestUser(a._id))._id) }
  await Org.updateMany({ _id: { $in: [a._id, b._id] } }, { $set: { ownerId: by.id } })
  await linkBooks({ booksSlug: a.slug, split: true, branches: [{ slug: a.slug, code: 'A', docSeries: [A] }, { slug: b.slug, code: 'B', docSeries: [B] }] }, { dryRun: false })
  // As production stands: both stores hold their share, the first the VAT files and the payroll too, both a shadow.
  for (const o of [a, b]) {
    const c = await createTestContact(o._id, { companyName: 'Тест Клиент', taxNumber: '000000011' } as any)
    await importBooks(String(o._id))
    await seedPostingRules(String(o._id), { execute: true })
    const p: any = await createTestProduct(o._id, { name: 'ТЕСТОВ АРТИКУЛ', type: 'goods' } as any)
    const g = await AccountingAnalytic.findOne({ orgId: o._id, path: G1 }).lean()
    await ProductGroupMap.create({ orgId: o._id, productId: p._id, analyticId: g!._id, source: 'learned', evidenceCount: 1, conflictCount: 0 } as any)
    await createTestInvoice(o._id, c._id, {
      invoiceNumber: `INV-${o === a ? A : B}00001`, status: 'sent', issueDate: new Date(o === a ? '2026-03-03T09:00:00Z' : '2026-03-04T09:00:00Z'), subtotal: 20, taxTotal: 4, total: 24, totalBase: 24, amountDue: 24,
      lines: [{ productId: String(p._id), description: 'Ред', quantity: 10, unit: 'бр', unitPrice: 2, discount: 0, taxRate: 20, taxAmount: 4, lineTotal: 24 }],
    } as any)
  }
  await importVatAndPayroll(a)
  for (const o of [a, b]) await postShadowSales(String(o._id), { from: '2026-03-01', to: '2026-03-31', execute: true, by: by.id })
}, 180_000)

afterAll(async () => {
  config.upload.dir = wasUpload
  if (dir) rmSync(dir, { recursive: true, force: true })
  await teardownTestDB()
}, 60_000)

describe('the evening: a home that is no store takes the books of a store (#1718)', () => {
  let wasCost: number | undefined

  it('1. fills the new home beside the stores, which stay as they are', async () => {
    wasCost = await costOf(b)
    expect(wasCost).toBeGreaterThan(0)
    const before = [await books(a), await books(b)]
    await linkBooks({ ...switchSpec(), createWithName: 'Тест Книги', homeOnly: true }, { dryRun: false })
    home = await Org.findOne({ slug: 'eve-books' }).lean()
    expect(home).toBeTruthy()
    expect([await books(a), await books(b)]).toEqual(before)
    const months = await importBooks(String(home._id))
    // The first store's sales and all that no series names; the other store's sale is not its.
    expect(months.map(m => m.entries)).toEqual([4, 1])
    expect(await JournalEntry.countDocuments({ orgId: home._id, docNumber: { $regex: `^${B}` } })).toBe(0)
    expect(String((await JournalEntry.findOne({ orgId: home._id, docNumber: `${A}00001` }).lean())!.branchOrgId)).toBe(String(a._id))
    // A partner its entries name gets a card, and the shadow's cost of the other store has not moved.
    expect(await Contact.countDocuments({ orgId: home._id })).toBeGreaterThan(0)
    expect(await costOf(b)).toBe(wasCost!)
    // Asked from the home, the store's copy beside it does not count twice.
    expect(await costOf(home)).toBe(wasCost!)
    expect((await importBooks(String(home._id), true)).map(m => [m.unchanged, m.new, m.changed])).toEqual([[4, 0, 0], [1, 0, 0]])
  }, 60_000)

  it('2. a dry run names all that stands in the way: what the home lacks, no backup, no bundle', async () => {
    const plan = await planBooksOut({ ...request(), bundlePath: undefined })
    expect([...new Set(plan.refusals.map(r => r.code))].sort()).toEqual(['declarations_differ', 'home_has_no_backup', 'no_bundle', 'not_the_same'])
    const named = plan.refusals.map(r => r.detail).join('\n')
    for (const part of ['VAT returns', 'VAT register rows', 'employees', 'payroll months: 202509', 'payroll elements']) expect(named).toContain(part)
    expect(named).not.toContain('entries')
    expect(named).not.toContain('ПРИМЕРОВА')
    await importVatAndPayroll(home)
    await newBundle('one.sealed')
    expect(await codes()).toEqual(['home_has_no_backup'])
    expect((await planBooksOut(request())).rows).toMatchObject({ FixedAsset: 1, EmploymentContract: 1, Employee: 1, PayrollRun: 1, TaxReturn: 1, PersonalDataKey: 1 })
    await runBackupForOrg(String(home._id), '2026-12-30', { source: 'manual', mail: false, offsite: false })
    expect(await planBooksOut(request())).toMatchObject({ refusals: [], shadow: { entries: 1, vatRows: 2 }, proof: { trialBalance: { years: [2026], differs: [] }, declarations: { months: 1, differs: [] } } })
  }, 60_000)

  it('3. the proof reads content: one amount, one VAT cell, one sealed pay, one entry too many, each named by its part', async () => {
    const entry: any = await JournalEntry.findOne({ orgId: home._id, docNumber: `${A}00001` }).lean()
    const cases: [string, any, any, Record<string, unknown>, string][] = [
      ['an amount', JournalEntry, entry, { 'lines.0.debit': 5.1235 }, 'entries: 2026-03 '],
      ['a line\'s analytic', JournalEntry, entry, { 'lines.0.analyticId': null, 'lines.1.analyticId': null }, 'entries: 2026-03 '],
      ['a VAT cell', VatRegisterEntry, await VatRegisterEntry.findOne({ orgId: home._id }).lean(), { cells: {} }, 'VAT register rows: 202605 '],
      ['a filed return', TaxReturn, await TaxReturn.findOne({ orgId: home._id }).lean(), { cells: {} }, 'VAT returns: 202605 '],
      ['the opening', JournalEntry, await JournalEntry.findOne({ orgId: home._id, type: 'opening' }).lean(), { 'lines.0.quantity': 41 }, 'entries: 2026-01 opening '],
      ['a bank account', BankAccount, await BankAccount.findOne({ orgId: home._id }).lean(), { bankName: 'друга' }, 'bank accounts'],
      ['an asset', FixedAsset, await FixedAsset.findOne({ orgId: home._id }).lean(), { purchasePrice: 1 }, 'fixed assets'],
      ['a payroll total', PayrollRun, await PayrollRun.findOne({ orgId: home._id }).lean(), { 'totals.net': 1 }, 'payroll months: 202509 '],
      ['a person', Employee, await Employee.findOne({ orgId: home._id }).lean(), { lastName: 'Друга' }, 'employees'],
    ]
    for (const [what, model, doc, set, named] of cases) {
      await model.collection.updateOne({ _id: doc._id }, { $set: set })
      const details = (await planBooksOut(request())).refusals.map(r => r.detail)
      expect([what, details.some(d => d.startsWith(named))]).toEqual([what, true])
      await model.collection.replaceOne({ _id: doc._id }, doc)
    }
    // What differs is told by the field, never by the value.
    await JournalEntry.collection.updateOne({ _id: entry._id }, { $set: { 'lines.0.debit': 5.1235, 'lines.0.unit': 'кг' } })
    expect((await planBooksOut(request())).proof!.fields).toEqual({ 'lines.debit': 1, 'lines.unit': 1 })
    await JournalEntry.collection.replaceOne({ _id: entry._id }, entry)
    // Another pay under the seal of the home's own key.
    const contract: any = await EmploymentContract.findOne({ orgId: home._id }).lean()
    await EmploymentContract.collection.updateOne({ _id: contract._id }, { $set: { pay: (await forOrg(home._id)).seal('EmploymentContract', String(contract._id), 'pay', { monthly: 1 }) } })
    expect((await planBooksOut(request())).refusals.map(r => r.detail).join()).toContain('employment contracts')
    await EmploymentContract.collection.replaceOne({ _id: contract._id }, contract)
    // A payroll line whose declaration is the same and whose days are not: only the sealed line says so.
    const month: any = await PayrollRun.findOne({ orgId: home._id }).lean()
    const vault = await forOrg(home._id)
    const at = runItemPath(month.sealedItems[0])
    const item: any = vault.open('PayrollRun', String(month._id), at, month.sealedItems[0].sealed)
    await PayrollRun.collection.updateOne({ _id: month._id }, { $set: { 'sealedItems.0.sealed': vault.seal('PayrollRun', String(month._id), at, { ...item, days: {} }) } })
    const moved = await planBooksOut(request())
    expect([moved.proof!.declarations.differs, moved.refusals.map(r => r.detail.split(' (')[0])]).toEqual([[], ['payroll months: 202509']])
    await PayrollRun.collection.replaceOne({ _id: month._id }, month)
    // A partner the accountant has since taken out of hers stops nothing: no entry books on it.
    const { insertedId: old } = await AccountingAnalytic.collection.insertOne({ orgId: a._id, root: 'КЛИЕНТИ', path: 'КЛИЕНТИ:Стар' } as any)
    const plan = await planBooksOut(request())
    expect([plan.proof!.parts.find(p => p.part === 'analytics')!.differs, plan.refusals.map(r => r.code)]).toEqual([[{ bucket: 'КЛИЕНТИ', onlyStore: 1, onlyHome: 0 }], ['bundle_stale']])
    await AccountingAnalytic.collection.deleteOne({ _id: old })
    const { _id: _own, ...again } = entry
    const { insertedId } = await JournalEntry.collection.insertOne({ ...again, importKey: 'x', entryNumber: 'x' })
    expect((await planBooksOut(request())).refusals.map(r => r.code)).toContain('not_the_same')
    await JournalEntry.collection.deleteOne({ _id: insertedId })
    expect(await codes()).toEqual([])
  }, 60_000)

  it('4. what a person made in the books, or a shop\'s document that points at them, stops it by name', async () => {
    const raw = (m: any, doc: Record<string, unknown>) => m.collection.insertOne({ orgId: a._id, ...doc })
    const map: any = await ProductGroupMap.findOne({ orgId: a._id }).lean()
    const rule: any = await PostingRule.findOne({ orgId: a._id }).lean()
    const invoice: any = await Invoice.findOne({ orgId: a._id }).lean()
    const entry: any = await JournalEntry.findOne({ orgId: a._id, ledger: 'shadow' }).lean()
    const inserted: [string, any, Record<string, unknown>][] = [
      ['entries written by hand', JournalEntry, { entryNumber: 'JE-1', sourceModule: 'manual', date: new Date() }],
      ['costs of goods groups set by the accountant', GroupCostOverride, { unitCost: 1 }],
      ['fixed assets entered by hand', FixedAsset, { code: 'X' }],
      ['bank accounts entered by hand', BankAccount, { accountNumber: 'ШОП' }],
      ['VAT returns made or filed in LGR', TaxReturn, { kind: 'vat', source: 'generated', periodCode: '202612' }],
      ['payroll months calculated in LGR', PayrollRun, { source: 'engine', periodCode: '202612' }],
    ]
    for (const [words, model, doc] of inserted) {
      const { insertedId } = await raw(model, doc)
      expect([words, (await planBooksOut(request())).refusals.some(r => r.code === 'made_by_a_person' && r.detail.startsWith(words))]).toEqual([words, true])
      expect((await captureRejection(booksOut({ ...request(), execute: true }))).name).toBe('BooksOutError')
      await model.collection.deleteOne({ _id: insertedId })
    }
    const edited: [string, any, any, Record<string, unknown>, string][] = [
      ['accounting groups of products decided', ProductGroupMap, map, { source: 'accountant' }, 'made_by_a_person'],
      ['accounting groups of products decided', ProductGroupMap, map, { reviewedAt: new Date() }, 'made_by_a_person'],
      ['posting rules changed', PostingRule, rule, { isActive: false }, 'made_by_a_person'],
      ['Invoice.', Invoice, invoice, { journalEntryId: entry._id }, 'pointed_at'],
    ]
    for (const [words, model, doc, set, code] of edited) {
      await model.collection.updateOne({ _id: doc._id }, { $set: set })
      expect([words, (await planBooksOut(request())).refusals.some(r => r.code === code && r.detail.startsWith(words))]).toEqual([words, true])
      await model.collection.replaceOne({ _id: doc._id }, doc)
    }
    expect(await codes()).toEqual([])
  }, 60_000)

  it('5. refuses the wrong org, key and bundle, a stale bundle, and a backup older than the home\'s last row', async () => {
    const code = async (over: Record<string, unknown>) => {
      const e = await captureRejection(planBooksOut({ ...request(), ...over } as any))
      expect(e).toBeInstanceOf(BooksOutError)
      return e.code
    }
    expect(await code({ storeSlug: b.slug })).toBe('slug_mismatch')
    expect(await code({ homeSlug: b.slug })).toBe('home_not_linked')
    expect(await code({ homeSlug: a.slug })).toBe('same_org')
    expect(await code({ storeSlug: home.slug, storeId: String(home._id), homeSlug: a.slug })).toBe('home_not_linked')
    expect(await code({ identity: generateBackupKeyPair().privateKey })).toBe('bundle_does_not_open')
    const other = join(dir, 'other.sealed')
    await sealedStoreBundle(String(b._id), b.slug, keys.publicKey, keys.privateKey, other)
    expect(await codes({ bundlePath: other })).toEqual(['bundle_of_another_org'])

    const [mine, theirs]: any[] = [await JournalEntry.findOne({ orgId: a._id, ledger: 'shadow' }).lean(), await JournalEntry.findOne({ orgId: home._id }).lean()]
    await JournalEntry.collection.updateOne({ _id: mine._id }, { $set: { description: 'друго' } })
    expect(await codes()).toEqual(['bundle_stale'])
    await JournalEntry.collection.replaceOne({ _id: mine._id }, mine)
    await JournalEntry.collection.updateOne({ _id: theirs._id }, { $set: { updatedAt: new Date() } })
    expect(await codes()).toEqual(['home_has_no_backup'])
    await JournalEntry.collection.replaceOne({ _id: theirs._id }, theirs)
    expect(await codes()).toEqual([])
    // Nothing was written by any of it, and the switch is refused while the store holds its books.
    expect(existsSync(manifestPath(bundle))).toBe(false)
    expect((await captureRejection(linkBooks(switchSpec(), { dryRun: false }))).code).toBe('still_holds_books')
  }, 60_000)

  it('6. a run cut in the middle says what is left, and goes on only while the home holds what was proven', async () => {
    const trail = await AuditLog.countDocuments({ orgId: a._id })
    const contacts = await Contact.find({ orgId: a._id }).lean()
    const invoices = await Invoice.find({ orgId: a._id }).lean()
    const other = await JournalEntry.countDocuments({ orgId: b._id })
    const cut = await captureRejection(booksOut({ ...request(), execute: true, log: line => { if (line.startsWith('PayrollRun')) throw new Error('cut') } }))
    expect(cut.message).toBe('cut')
    expect(await JournalEntry.countDocuments({ orgId: a._id })).toBe(0)
    // Half done, it is no shop alone yet: neither linked so nor moved.
    expect(await companyBooksHeldIn(a._id)).toBeTruthy()

    const plan = await planBooksOut(request())
    expect(plan.refusals).toEqual([])
    expect(plan.resumes!.left).toBeGreaterThan(0)
    expect(plan.resumes!.left).toBeLessThan(plan.resumes!.listed)
    const theirs: any = await JournalEntry.findOne({ orgId: home._id }).lean()
    await JournalEntry.collection.deleteOne({ _id: theirs._id })
    expect(await codes()).toEqual(['home_changed'])
    await JournalEntry.collection.insertOne(theirs)
    const { insertedId } = await ProductGroupMap.collection.insertOne({ orgId: a._id, source: 'learned' } as any)
    expect(await codes()).toEqual(['rows_added', 'bundle_stale'])
    await ProductGroupMap.collection.deleteOne({ _id: insertedId })

    // The rest by the command itself.
    const key = join(dir, 'key')
    writeFileSync(key, keys.privateKey)
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn(['bun', join(REPO, 'scripts', 'books-out.ts'), 'out', '--org', a.slug, '--id', String(a._id), '--home', home.slug, '--bundle', bundle, '--identity', key, ...args], { cwd: REPO, env: { ...process.env, MONGODB_URI: testDbUri(), UPLOAD_DIR: config.upload.dir }, stdout: 'pipe', stderr: 'pipe' })
      const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      return { exit, out: out + err }
    }
    const dry = await cli()
    expect([dry.exit, dry.out.includes('Nothing stands in the way.'), dry.out.includes('stopped part way')]).toEqual([0, true, true])
    const done = await cli('--execute')
    expect([done.exit, done.out.includes('0 of them missing now, none changed'), done.out.includes('left of the books: 0')]).toEqual([0, true, true])

    expect(await companyBooksHeldIn(a._id)).toBeNull()
    expect(await personalDataHeldIn(a._id)).toBeNull()
    expect(await Sequence.countDocuments({ orgId: a._id, prefix: { $in: ['PM', 'SH'] } })).toBe(0)
    expect(await PersonalDataKey.countDocuments({ orgId: home._id })).toBe(1)
    expect(await Contact.find({ orgId: a._id }).lean()).toEqual(contacts)
    expect(await Invoice.find({ orgId: a._id }).lean()).toEqual(invoices)
    expect(await JournalEntry.countDocuments({ orgId: b._id })).toBe(other)
    // The trail is whole, with one entry more, by counts: no name, no pay.
    expect(await AuditLog.countDocuments({ orgId: a._id })).toBe(trail + 1)
    const audit: any = await AuditLog.findOne({ orgId: a._id, entityType: 'accounting_import', action: 'delete' }).lean()
    expect(audit).toMatchObject({ action: 'delete', module: 'accounting' })
    expect(audit.changes.every((c: any) => typeof c.oldValue === 'number' && c.newValue === 0)).toBe(true)
    // Run once more, it takes nothing and writes no second entry.
    expect((await cli('--execute')).exit).toBe(0)
    expect(await AuditLog.countDocuments({ orgId: a._id })).toBe(trail + 1)
  }, 120_000)

  it('takes every model a test copy leaves out and every one of the payroll, the key after what it seals and the tree last', () => {
    for (const m of [...Object.keys(BOOKS_NEVER_CLONED), ...PERSONAL_DATA_MODELS]) expect(BOOKS_OUT_MODELS).toContain(m)
    // A store left half done answers by its tree that it still holds books (`books-held.ts`).
    expect(BOOKS_OUT_MODELS.at(-1)).toBe('AccountingAnalytic')
    for (const m of PERSONAL_DATA_MODELS) if (m !== 'PersonalDataKey') expect(BOOKS_OUT_MODELS.indexOf(m)).toBeLessThan(BOOKS_OUT_MODELS.indexOf('PersonalDataKey'))
  })

  it('7. the switch: the comparisons still read the store, the cost has not moved, the other store\'s shadow writes its rows in the new home', async () => {
    await linkBooks(switchSpec(), { dryRun: false })
    expect(await books(a)).toEqual({ mode: 'branch', booksOrgId: home._id, branchCode: 'A' })
    expect((await books(b)).split.homeOrgId).toEqual(home._id)
    expect(await costOf(b)).toBe(wasCost!)
    expect((await purchaseOrgsOf(String(home._id))).billOrgs.map(o => o.label).sort()).toEqual(['A', 'B', home.slug].sort())
    expect(await compareSalesRegisterOf(home._id, '202603')).toMatchObject({ derivedRows: 2, branches: ['A', 'B'] })

    const shadow = await postShadowSales(String(b._id), { from: '2026-03-01', to: '2026-03-31', execute: true, by: by.id })
    expect(shadow.written).toMatchObject({ entries: 0, reversals: 0, vatRows: 1 })
    expect(await VatRegisterEntry.countDocuments({ orgId: home._id, ledger: 'shadow' })).toBe(1)
    // The night: the same files into both, unchanged, and the shares add up to the file.
    const night = [await importBooks(String(home._id)), await importBooks(String(b._id))]
    expect(night.map(n => n.map(m => m.unchanged))).toEqual([[4, 1], [1, 0]])
    for (const i of [0, 1]) expect(night[0][i].entries + night[1][i].entries).toBe([MARCH, APRIL][i].length)
    // The store itself takes no books any more.
    expect((await captureRejection(importChart(String(a._id), { ...run, accounts: CHART }, by))).code).toBe('not_a_books_org')
  }, 60_000)

  it('8. the move is no longer refused for the books or the payroll', async () => {
    const { checks } = await preflightMove(String(a._id), String(home._id))
    expect(checks.filter(c => ['not_books', 'personal_data_stays'].includes(c.name)).map(c => c.ok)).toEqual([true, true])
    expect((await preflightMove(String(home._id), String(home._id))).checks.find(c => c.name === 'not_books')!.ok).toBe(false)
  })

  it('9. the way back: the old link, the same files again, and the store holds what the new home holds', async () => {
    await linkBooks({ booksSlug: a.slug, split: true, from: home.slug, branches: [{ slug: a.slug, code: 'A' }, { slug: b.slug, code: 'B' }] }, { dryRun: false })
    await importBooks(String(a._id))
    await importVatAndPayroll(a)
    expect(await costOf(b)).toBe(wasCost!)
    const { refusals } = await planBooksOut({ ...request(), bundlePath: undefined })
    // The home's backup is from before the switch, and a new bundle is due: the books themselves are the same.
    expect(refusals.map(r => r.code).sort()).toEqual(['home_has_no_backup', 'no_bundle'])
  }, 60_000)
})
