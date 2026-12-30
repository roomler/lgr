import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import {
  Account, AccountingAnalytic, AuditLog, BackupRun, BankAccount, Contact, Desktop, Employee, EmploymentContract, FiscalDevice, FiscalPresence, FixedAsset, GroupCostOverride, Invoice, JournalEntry, Org, PayrollElement, PayrollRun, PersonalDataKey, PostingRule, ProductGroupMap,
  Product, RelayJob, Sequence, TaxReturn, VatRegisterEntry,
} from 'db/models'
import { importAnalytics, importChart, importJournalMonth, importOpening, finishImport } from 'services/biz/accounting-books/import.service'
import { linkBooks } from 'services/biz/accounting-books/link-books.service'
import { BOOKS_OUT_MODELS, booksOut, BooksOutError, manifestPath, planBooksOut, sealedStoreBundle } from 'services/biz/accounting-books/books-out.service'
import { WORDING } from 'services/biz/accounting-books/books-proof'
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
import { clearVaultCache, forOrg } from 'services/biz/personal-data/personal-data.service'
import { PERSONAL_DATA_MODELS, personalDataHeldIn } from 'services/biz/personal-data/sealed-paths'
import { buildBundle } from 'services/biz/backup/backup-bundle.service'
import { generateBackupKeyPair, sealBundle } from 'services/biz/backup/backup-crypto'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { BOOKS_NEVER_CLONED } from 'services/biz/org-clone/policy'
import { preflightMove } from 'services/biz/move/move.service'
import { mongoose } from 'db/connection'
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
/** What `books-out` is given back: the checksums of the copies, as `sha256sum` prints them. */
const shaOf = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const copiedOff = () => {
  for (const path of [bundle, manifestPath(bundle)]) copyFileSync(path, `${path}.copy`)
  return { bundle: shaOf(`${bundle}.copy`), list: shaOf(`${manifestPath(bundle)}.copy`) }
}
const execute = (over: Record<string, unknown> = {}) => booksOut({ ...request(), execute: true, copied: copiedOff(), ...over })
/** The command itself. In the ops pod it can read the uploads and not write them: a case asks that nothing was written there (`uploads`). */
async function cli(...args: string[]) {
  const proc = Bun.spawn(['bun', join(REPO, 'scripts', 'books-out.ts'), ...args], { cwd: REPO, env: { ...process.env, MONGODB_URI: testDbUri(), UPLOAD_DIR: config.upload.dir }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { exit, out: out + err }
}
/** Every file under the uploads: what the command must leave as it found it. */
const uploads = () => (readdirSync(config.upload.dir, { recursive: true }) as string[]).sort()
const cliOut = (...args: string[]) => cli('out', '--org', a.slug, '--id', String(a._id), '--home', home.slug, ...args)
const newBundle = async (name: string) => {
  bundle = join(dir, name)
  await sealedStoreBundle(String(a._id), a.slug, keys.publicKey, keys.privateKey, bundle)
}
const switchSpec = () => ({ booksSlug: home.slug, split: true, homeNoStore: true, from: a.slug, branches: [{ slug: a.slug, code: 'A', shareAtHome: true }, { slug: b.slug, code: 'B' }] })

beforeAll(async () => {
  await setupTestDB()
  dir = mkdtempSync(join(tmpdir(), 'books-home-'))
  config.upload.dir = join(dir, 'uploads')
  writeFileSync(join(dir, 'key'), keys.privateKey)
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

  it('2a. the home restored from its own backup is still the same to the proof, and a source really gone is seen (#1730)', async () => {
    const orgId = String(home._id)
    const source = { type: 'run' as const, runId: String((await BackupRun.findOne({ orgId }).sort({ startedAt: -1 }).lean())!._id) }
    // An imported row holds an empty source: the case the restore lost.
    expect(await VatRegisterEntry.collection.countDocuments({ orgId: home._id, source: {} })).toBeGreaterThan(0)
    const inspection = await inspectBundle(orgId, source)
    const restored = await applyRestore(orgId, source, { mode: 'replace', confirmSlug: home.slug, inspectionId: String(inspection._id) })
    expect([restored.status, restored.documentsDeleted > 0]).toEqual(['completed', true])
    expect((await planBooksOut(request())).refusals).toEqual([])
    const again = await inspectBundle(orgId, source)
    expect(again.collections.filter((c: any) => c.missing || c.differing).map((c: any) => c.name)).toEqual([])

    const row: any = await VatRegisterEntry.collection.findOne({ orgId: home._id, source: {} })
    await VatRegisterEntry.collection.updateOne({ _id: row._id }, { $unset: { source: '' } })
    expect((await planBooksOut(request())).refusals.map(r => [r.code, r.detail.split(':')[0]])).toContainEqual(['not_the_same', 'VAT register rows'])
    await VatRegisterEntry.collection.replaceOne({ _id: row._id }, row)
    expect(await codes()).toEqual([])
  }, 60_000)

  it('3. the proof reads content: one amount, one VAT cell, one sealed pay, one entry too many, each named by its part', async () => {
    const entry: any = await JournalEntry.findOne({ orgId: home._id, docNumber: `${A}00001` }).lean()
    const cases: [string, any, any, Record<string, unknown>, string][] = [
      ['a partner', JournalEntry, entry, { partnerAnalyticId: null }, 'entries: 2026-03 '],
      ['a date', JournalEntry, entry, { date: new Date(entry.date.getTime() + 3_600_000) }, 'entries: 2026-03 '],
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
    expect(entry.partnerAnalyticId).toBeTruthy()
    for (const [what, model, doc, set, named] of cases) {
      await model.collection.updateOne({ _id: doc._id }, { $set: set })
      const details = (await planBooksOut(request())).refusals.map(r => r.detail)
      expect([what, details.some(d => d.startsWith(named))]).toEqual([what, true])
      await model.collection.replaceOne({ _id: doc._id }, doc)
    }
    // What differs is told by the field, never by the value.
    await JournalEntry.collection.updateOne({ _id: entry._id }, { $set: { 'lines.0.debit': 5.1235, 'lines.0.unit': 'кг' } })
    expect((await planBooksOut(request())).proof!.fields).toEqual({ entries: { 'lines.debit': 1, 'lines.unit': 1 } })
    await JournalEntry.collection.replaceOne({ _id: entry._id }, entry)
    // Another pay under the seal of the home's own key.
    const contract: any = await EmploymentContract.findOne({ orgId: home._id }).lean()
    const own = await forOrg(home._id)
    const paid: any = own.open('EmploymentContract', String(contract._id), 'pay', contract.pay)
    await EmploymentContract.collection.updateOne({ _id: contract._id }, { $set: { pay: own.seal('EmploymentContract', String(contract._id), 'pay', { ...paid, salaries: paid.salaries.map((x: any) => ({ ...x, amount: 1 })) }) } })
    const pay = await planBooksOut(request())
    expect(pay.refusals.map(r => r.detail).join()).toContain('employment contracts')
    // The contract's own field, and the month that names it has none of its own.
    expect(pay.proof!.fields).toEqual({ 'employment contracts': { 'pay.salaries.amount': 1 }, 'payroll months': {} })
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

  it('3a. the wording of a unit is counted and stops nothing; any other field, and the unit with another field, stops', async () => {
    const entry: any = await JournalEntry.findOne({ orgId: home._id, docNumber: `${A}00001` }).lean()
    expect(WORDING).toEqual(['lines.unit'])
    const set = async (fields: Record<string, unknown>) => {
      await JournalEntry.collection.replaceOne({ _id: entry._id }, entry)
      await JournalEntry.collection.updateOne({ _id: entry._id }, { $set: fields })
      const { proof, refusals } = await planBooksOut(request())
      const { differs, wording } = proof!.parts.find(p => p.part === 'entries')!
      return { differs: differs.length, wording: wording ?? 0, codes: [...new Set(refusals.map(r => r.code))] }
    }
    // As a unit the accountant changed since the store's import: a dry import says unchanged, and no import mends it.
    expect(entry.lines[1].unit).toBe('бр')
    expect(await set({ 'lines.1.unit': 'кг' })).toEqual({ differs: 0, wording: 1, codes: [] })
    expect((await importBooks(String(home._id), true)).map(m => m.unchanged)).toEqual([4, 1])
    expect(await set({ 'lines.1.unit': 'кг', 'lines.1.quantity': 11 })).toEqual({ differs: 1, wording: 0, codes: ['not_the_same', 'trial_balance_differs'] })
    expect(await set({ 'lines.1.description': 'друго' })).toEqual({ differs: 1, wording: 0, codes: ['not_the_same'] })
    await JournalEntry.collection.replaceOne({ _id: entry._id }, entry)
  }, 60_000)

  it('3b. what differs is told by the names of its fields in every part, and never by a value', async () => {
    const one = async (model: any) => (await model.findOne({ orgId: home._id }).lean()) as any
    const cases: [any, Record<string, unknown>, string, Record<string, number>][] = [
      [VatRegisterEntry, { partnerName: 'ТАЙНА', 'cells.02-10': 7 }, 'VAT register rows', { partnerName: 1, 'cells.02-10': 1 }],
      [TaxReturn, { firstName: 'ТАЙНА' }, 'VAT returns', { firstName: 1 }],
      [FixedAsset, { purchasePrice: 1 }, 'fixed assets', { purchasePrice: 1 }],
      [BankAccount, { bankName: 'ТАЙНА' }, 'bank accounts', { bankName: 1 }],
      [PayrollElement, { name: 'ТАЙНА' }, 'payroll elements', { name: 1 }],
      [Employee, { lastName: 'ТАЙНА' }, 'employees', { lastName: 1 }],
      [EmploymentContract, { classPercent: 3 }, 'employment contracts', { classPercent: 1 }],
      [PayrollRun, { fileVersion: 'ТАЙНА', 'totals.net': 1 }, 'payroll months', { fileVersion: 1, 'totals.net': 1 }],
    ]
    for (const [model, set, part, fields] of cases) {
      const doc = await one(model)
      await model.collection.updateOne({ _id: doc._id }, { $set: set })
      const plan = await planBooksOut(request())
      expect([part, plan.proof!.fields![part]]).toEqual([part, fields])
      expect(JSON.stringify(plan)).not.toContain('ТАЙНА')
      await model.collection.replaceOne({ _id: doc._id }, doc)
    }
    expect((await planBooksOut(request())).proof!.fields).toBeUndefined()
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
      // A row no part of the proof reads: it would go with nobody having asked whether the home has it.
      ['VatRegisterEntry: ', VatRegisterEntry, { period: '202605', side: 'sales', rowNo: 999 }],
    ]
    for (const [words, model, doc] of inserted) {
      const { insertedId } = await raw(model, doc)
      const code = model === VatRegisterEntry ? 'unproven_rows' : 'made_by_a_person'
      expect([words, (await planBooksOut(request())).refusals.some(r => r.code === code && r.detail.startsWith(words))]).toEqual([words, true])
      expect((await captureRejection(booksOut({ ...request(), execute: true }))).name).toBe('BooksOutError')
      await model.collection.deleteOne({ _id: insertedId })
    }
    const edited: [string, any, any, Record<string, unknown>, string][] = [
      ['accounting groups of products decided', ProductGroupMap, map, { source: 'accountant' }, 'made_by_a_person'],
      ['accounting groups of products decided', ProductGroupMap, map, { reviewedAt: new Date() }, 'made_by_a_person'],
      ['entries with a file attached', JournalEntry, entry, { attachments: [{ name: 'x' }] }, 'made_by_a_person'],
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
    const delta = await buildBundle(String(a._id), { kind: 'delta', date: '2026-12-30' })
    writeFileSync(join(dir, 'delta.sealed'), sealBundle(readFileSync(delta.absolutePath), keys.publicKey))
    expect(await codes({ bundlePath: join(dir, 'delta.sealed') })).toEqual(['bundle_not_full'])

    // Another company as the home, and a store that would go on posting into the ledger it no longer has.
    const org = async (id: unknown, set: Record<string, unknown>, then: () => Promise<unknown>) => {
      const was: any = await Org.findById(id).lean()
      await Org.collection.updateOne({ _id: was._id }, { $set: set })
      const answer = await then()
      await Org.collection.replaceOne({ _id: was._id }, was)
      return answer
    }
    expect(await org(home._id, { taxNumber: '999999998' }, () => code({}))).toBe('tax_number_differs')
    for (const what of ['autoPostPaymentEntries', 'autoPostInvoiceEntries']) expect(await org(a._id, { [`settings.accounting.${what}`]: true }, () => code({}))).toBe('posts_by_itself')
    await BackupRun.collection.updateMany({ orgId: home._id }, { $set: { artifactPruned: true } })
    expect(await codes()).toEqual(['home_has_no_backup'])
    await BackupRun.collection.updateMany({ orgId: home._id }, { $unset: { artifactPruned: 1 } })
    // The record alone is no backup: its file is there, and is the one recorded.
    const kept: any = await BackupRun.findOne({ orgId: home._id, status: 'completed' }).sort({ startedAt: -1 }).lean()
    const file = join(config.upload.dir, String(home._id), 'backups', kept.filename)
    const bytes = readFileSync(file)
    for (const spoil of [() => rmSync(file), () => writeFileSync(file, bytes.subarray(0, bytes.length - 1)), () => { writeFileSync(file, bytes); appendFileSync(file, 'x') }]) {
      spoil()
      const { refusals, backup } = await planBooksOut(request())
      expect([refusals.map(r => r.code), backup, /its file is (not there|not the one it recorded)/.test(refusals[0].detail)]).toEqual([['home_has_no_backup'], undefined, true])
    }
    writeFileSync(file, bytes)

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
    const held = await JournalEntry.countDocuments({ orgId: a._id })
    const refusedWith = async (over: Record<string, unknown> = {}) => {
      const { code } = await captureRejection(execute(over))
      expect(await JournalEntry.countDocuments({ orgId: a._id })).toBe(held)
      return code
    }
    // The list first, and both files off this machine: the checksums are the copies'.
    expect((await captureRejection(booksOut({ ...request(), execute: true, copied: { bundle: shaOf(bundle), list: '' } }))).code).toBe('no_list')
    const listed = (await booksOut({ ...request(), execute: false, list: true })).listed!
    expect(listed).toEqual({ bundle: { path: bundle, sha256: shaOf(bundle) }, list: { path: manifestPath(bundle), sha256: shaOf(manifestPath(bundle)) } })
    expect(await JournalEntry.countDocuments({ orgId: a._id })).toBe(held)
    expect(await refusedWith({ copied: undefined })).toBe('not_copied')
    expect(await refusedWith({ copied: { ...copiedOff(), list: shaOf(bundle) } })).toBe('not_copied')
    expect(await refusedWith({ copied: { ...copiedOff(), bundle: '' } })).toBe('not_copied')

    // Written between the proof and the first row that goes, in the store or in the home: said, and nothing goes.
    const map: any = await ProductGroupMap.findOne({ orgId: a._id }).lean()
    const atHome: any = await JournalEntry.findOne({ orgId: home._id, docNumber: `${A}00002` }).lean()
    const onLine = (start: string, then: () => Promise<unknown>) => async (line: string) => { if (line.startsWith(start)) await then() }
    expect(await refusedWith({ log: onLine('proven', () => ProductGroupMap.updateOne({ _id: map._id }, { $set: { source: 'accountant' } })) })).toBe('store_changed')
    await ProductGroupMap.collection.replaceOne({ _id: map._id }, map)
    expect(await refusedWith({ log: onLine('proven', () => JournalEntry.collection.deleteOne({ _id: atHome._id })) })).toBe('home_changed')
    await JournalEntry.collection.insertOne(atHome)
    expect(await refusedWith({ log: onLine('proven', () => JournalEntry.collection.updateOne({ _id: atHome._id }, { $set: { description: 'друго' } })) })).toBe('home_changed')
    await JournalEntry.collection.replaceOne({ _id: atHome._id }, atHome)

    const cut = await captureRejection(execute({ log: (line: string) => { if (line.startsWith('PayrollRun')) throw new Error('cut') } }))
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
    // The way on is said, with the row: a new bundle would be of a store half empty.
    const stale = (await planBooksOut(request())).refusals.find(r => r.code === 'bundle_stale')!.detail
    expect([stale.includes(String(insertedId)), stale.includes('never a new bundle'), stale.includes('take a new one')]).toEqual([true, true, false])
    await ProductGroupMap.collection.deleteOne({ _id: insertedId })

    // Not with another bundle, however whole, nor with the list written anew.
    const second = join(dir, 'second.sealed')
    copyFileSync(join(dir, 'other.sealed'), second)
    copyFileSync(manifestPath(bundle), manifestPath(second))
    expect((await captureRejection(planBooksOut({ ...request(), bundlePath: second }))).code).toBe('other_run')
    expect((await captureRejection(booksOut({ ...request(), execute: false, list: true }))).code).toBe('already_begun')
    writeFileSync(manifestPath(second), readFileSync(manifestPath(bundle)).subarray(0, 300))
    expect((await captureRejection(planBooksOut({ ...request(), bundlePath: second }))).code).toBe('list_unreadable')

    // Gone on with, and written into before the first row goes: nothing goes, and the same way on is said.
    const over = await captureRejection(execute({ log: onLine('proven', () => ProductGroupMap.updateOne({ _id: map._id }, { $set: { source: 'accountant' } })) }))
    expect([over.code, over.message.includes(String(map._id)), over.message.includes('never a new bundle'), over.message.includes('take a new bundle')]).toEqual(['store_changed', true, true, false])
    await ProductGroupMap.collection.replaceOne({ _id: map._id }, map)

    // Written while the rows go: a group decided stays and is named, the home's loss is said, and it does not end as done.
    const late = await execute({ log: onLine('PostingRule', async () => {
      await ProductGroupMap.updateOne({ _id: map._id }, { $set: { source: 'accountant' } })
      await JournalEntry.collection.deleteOne({ _id: atHome._id })
    }) })
    expect(late).toMatchObject({ left: 1, kept: { ProductGroupMap: 1 }, homeChanged: true })
    expect(late.audited).toBeUndefined()
    expect(late.settle).toEqual({ ProductGroupMap: [String(map._id)] })
    expect(late.words!.join('\n')).toContain('never a new bundle')
    expect(await AuditLog.countDocuments({ orgId: a._id })).toBe(trail)
    expect((await ProductGroupMap.findOne({ orgId: a._id }).lean())!.source).toBe('accountant')
    await ProductGroupMap.collection.replaceOne({ _id: map._id }, map)
    await JournalEntry.collection.insertOne(atHome)

    // The rest by the command itself.
    const sums = copiedOff()
    const withKey = ['--bundle', bundle, '--identity', join(dir, 'key')]
    const go = [...withKey, '--execute', '--copied-bundle', sums.bundle, '--copied-list', sums.list]
    const dry = await cliOut(...withKey)
    expect([dry.exit, dry.out.includes('Nothing stands in the way.'), dry.out.includes('stopped part way')]).toEqual([0, true, true])
    const done = await cliOut(...go)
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
    expect((await cliOut(...go)).exit).toBe(0)
    expect(await AuditLog.countDocuments({ orgId: a._id })).toBe(trail + 1)
  }, 120_000)

  it('takes every model a test copy leaves out and every one of the payroll, the key after what it seals and the tree last', () => {
    for (const m of [...Object.keys(BOOKS_NEVER_CLONED), ...PERSONAL_DATA_MODELS]) expect(BOOKS_OUT_MODELS).toContain(m)
    // A store left half done answers by its tree that it still holds books (`books-held.ts`).
    expect(BOOKS_OUT_MODELS.at(-1)).toBe('AccountingAnalytic')
    for (const m of PERSONAL_DATA_MODELS) if (m !== 'PersonalDataKey') expect(BOOKS_OUT_MODELS.indexOf(m)).toBeLessThan(BOOKS_OUT_MODELS.indexOf('PersonalDataKey'))
  })

  it('7. the switch: the comparisons still read the store, the cost has not moved, the other store\'s shadow writes its rows in the new home', async () => {
    // Cut at its last write, the same command finishes it: the org they leave is written last.
    const write = Org.updateOne.bind(Org) as any
    let n = 0
    const failing = spyOn(Org, 'updateOne').mockImplementation(((...args: any[]) => { if (++n === 3) throw new Error('cut'); return write(...args) }) as any)
    try {
      expect((await captureRejection(linkBooks(switchSpec(), { dryRun: false }))).message).toBe('cut')
    } finally {
      failing.mockRestore()
    }
    expect([(await books(a)).mode, String((await books(b)).split.homeOrgId)]).toEqual(['books', String(home._id)])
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

  it('10. the whole of it by the command, from the first proof to the end, where the uploads cannot be written', async () => {
    const named = ['--org', a.slug, '--id', String(a._id)]
    const withKey = ['--identity', join(dir, 'key')]
    // A folder that cannot be written is said before anything else is done: before the key is read, or the database.
    const nowhere = await cli('bundle', ...named, '--recipient', keys.publicKey, '--identity', join(dir, 'no-key'), '--out', join(dir, 'key', 'x', 'b.sealed'))
    expect([nowhere.exit, nowhere.out.includes('Refused (work_folder)')]).toEqual([1, true])

    // The first dry run, as the evening of the 30th asks it: no bundle, no backup.
    const first = await cliOut()
    expect(first.out).toContain('trial balance 2026: the same')
    expect([first.exit, [...first.out.matchAll(/IN THE WAY (\w+)/g)].map(m => m[1])]).toEqual([1, ['home_has_no_backup', 'no_bundle']])

    await runBackupForOrg(String(home._id), '2027-01-08', { source: 'manual', mail: false, offsite: false })
    const files = uploads()
    expect(files.some(f => f.endsWith('.zst'))).toBe(true)
    const work = join(dir, 'work')
    const made = await cli('bundle', ...named, '--recipient', keys.publicKey, ...withKey, '--out', join(work, 'eve.sealed'))
    expect([made.exit, made.out.includes('sealed, opened again and verified')]).toEqual([0, true])
    bundle = join(work, 'eve.sealed')
    // Nothing in the clear is left of it.
    expect(readdirSync(work)).toEqual(['eve.sealed'])
    expect(made.out).toContain(`sha256: ${shaOf(bundle).slice(0, 8)}`)

    const dry = await cliOut('--bundle', bundle, ...withKey, '--list')
    expect([dry.exit, dry.out.includes('Nothing stands in the way.')]).toEqual([0, true])
    const sums = copiedOff()
    // Enough to compare a copy by, and not enough to type: the whole of it is only in the file that was copied.
    for (const sum of Object.values(sums)) expect([dry.out.includes(`sha256 ${sum.slice(0, 8)}`), (dry.out + made.out).includes(sum.slice(0, 9))]).toEqual([true, false])
    const go = (list: string) => cliOut('--bundle', bundle, ...withKey, '--execute', '--copied-bundle', sums.bundle, '--copied-list', list)
    const uncopied = await go(sums.bundle)
    expect([uncopied.exit, uncopied.out.includes('Refused (not_copied)')]).toEqual([1, true])
    expect(await companyBooksHeldIn(a._id)).toBeTruthy()

    const trail = await AuditLog.countDocuments({ orgId: a._id })
    // The till is on: its hold of the printer is let go some moment while the command runs, or not.
    await FiscalPresence.collection.insertOne({ orgId: a._id, deviceNumber: 'T-1', heartbeatAt: new Date() } as any)
    const beat = setInterval(() => void FiscalPresence.collection.updateOne({ orgId: a._id }, { $set: { heartbeatAt: new Date() } }).catch(() => undefined), 20)
    const done = await go(sums.list).finally(() => clearInterval(beat))
    expect(done.out).toContain('written by the live shop itself (FiscalPresence 1): counted, no finding')
    await FiscalPresence.collection.deleteMany({ orgId: a._id })
    expect(uploads()).toEqual(files)
    expect(done.out).toContain('left of the books: 0')
    expect(done.out).toContain('0 of them missing now, none changed')
    expect(done.exit).toBe(0)
    expect([await companyBooksHeldIn(a._id), await personalDataHeldIn(a._id)]).toEqual([null, null])
    expect(await AuditLog.countDocuments({ orgId: a._id })).toBe(trail + 1)
  }, 120_000)

  /** The store filled again, as the way back does, and everything ready for the deletion: backup, bundle, list. */
  let round = 0
  const ready = async () => {
    // The command took the key in a process of its own: a vault this one keeps would seal with a key that is gone.
    clearVaultCache(String(a._id))
    await importBooks(String(a._id))
    await importVatAndPayroll(a)
    await runBackupForOrg(String(home._id), `2027-02-0${++round}`, { source: 'manual', mail: false, offsite: false })
    await newBundle(`round-${round}.sealed`)
    expect((await booksOut({ ...request(), execute: false, list: true })).refusals).toEqual([])
  }
  const onceOn = (start: string, then: () => Promise<unknown>) => {
    let done = false
    return async (line: string) => { if (!done && line.startsWith(start)) { done = true; await then() } }
  }
  const opens = async (id: unknown) => {
    clearVaultCache(String(a._id))
    const e: any = await Employee.findById(id).lean()
    return (await forOrg(a._id)).open('Employee', String(e._id), 'personal', e.personal)
  }

  it('11. the payroll\'s key stays while one payroll row is left: a person changed while the rows go, and the way back from there', async () => {
    await ready()
    const person: any = await Employee.findOne({ orgId: a._id }).lean()
    const stopped = await execute({ log: onceOn('JournalEntry', () => Employee.updateOne({ _id: person._id }, { $set: { lastName: 'Нова' } })) })
    expect(stopped).toMatchObject({ kept: { Employee: 1 }, keyHeld: { Employee: 1 }, settle: { Employee: [String(person._id)] } })
    expect(await PersonalDataKey.countDocuments({ orgId: a._id })).toBe(1)
    expect(await opens(person._id)).toBeTruthy()
    // Nothing after the key went either, it is not written down as done, and what to do is said by the row's id alone.
    expect([stopped.deleted.PersonalDataKey, stopped.deleted.AccountingAnalytic, stopped.audited]).toEqual([undefined, undefined, undefined])
    expect(stopped.leftRows).toMatchObject({ Employee: 1, PersonalDataKey: 1 })
    expect(Object.values(stopped.leftRows!).reduce((n, x) => n + x, 0)).toBe(stopped.left)
    const words = stopped.words!.join('\n')
    for (const part of ['the key of the payroll was NOT taken', String(person._id), 'never a new bundle']) expect(words).toContain(part)
    expect(words).not.toContain('Нова')
    // Asked again it stops at the same row, and takes no key.
    expect((await captureRejection(execute())).code).toBe('bundle_stale')
    expect(await PersonalDataKey.countDocuments({ orgId: a._id })).toBe(1)

    // The way back: the same imports into the store, whose people still open.
    await ready()
    expect((await Employee.find({ orgId: a._id }).lean()).map((e: any) => [String(e._id), e.lastName])).toEqual([[String(person._id), 'ПРИМЕРОВА']])
  }, 120_000)

  it('12. a person added while the rows go: the key stays, and once he is taken out by his id the same command ends it', async () => {
    const person: any = await Employee.findOne({ orgId: a._id }).lean()
    const added = new mongoose.Types.ObjectId()
    const stopped = await execute({ log: onceOn('Employee:', () => Employee.collection.insertOne({ ...person, _id: added, employeeNumber: 'n-2' })) })
    expect([stopped.kept, stopped.keyHeld, stopped.settle]).toEqual([{}, { Employee: 1 }, { Employee: [String(added)] }])
    expect(await PersonalDataKey.countDocuments({ orgId: a._id })).toBe(1)
    const { refusals } = await planBooksOut(request())
    expect(refusals.map(r => r.code)).toEqual(['rows_added', 'bundle_stale'])
    await Employee.collection.deleteOne({ _id: added, orgId: a._id })
    // The same command typed twice: a row the other run took a moment before is gone, and is not said to be kept.
    const take = Account.deleteMany.bind(Account) as any
    const twice = spyOn(Account, 'deleteMany').mockImplementation((async (...args: any[]) => { await Account.collection.deleteMany({ orgId: a._id }); return take(...args) }) as any)
    const done = await execute().finally(() => twice.mockRestore())
    expect([done.deleted.Account, done.kept]).toEqual([0, {}])
    expect(done).toMatchObject({ left: 0, homeChanged: false, audited: true })
    expect([done.keyHeld, done.settle, done.words]).toEqual([undefined, undefined, []])
    expect(await personalDataHeldIn(a._id)).toBeNull()
  }, 120_000)

  it('13. what a live shop writes by itself is counted and is no finding; a row of the shop gone or written is named by its model', async () => {
    await ready()
    const raw = async (m: any, doc: Record<string, unknown>) => (await m.collection.insertOne({ orgId: a._id, ...doc })).insertedId
    const [held, ran, due] = [await raw(FiscalPresence, { deviceNumber: 'T-1', heartbeatAt: new Date() }), await raw(RelayJob, { createdAt: new Date(Date.now() - 3 * 86_400_000) }), await raw(RelayJob, { createdAt: new Date() })]
    const [desk, till] = [await raw(Desktop, { name: 'К1', lastSeenAt: new Date(0) }), await raw(FiscalDevice, { deviceNumber: 'T-1', name: 'П1', status: 'online' })]
    const [gone, renamed] = [await raw(Product, { name: 'X', sku: 'x-1' }), await raw(FiscalDevice, { deviceNumber: 'T-2', name: 'П2', status: 'online' })]
    const during = (then: () => Promise<unknown>) => execute({ log: onceOn('proven', then) })
    const { untouched, left, words } = await during(async () => {
      await FiscalPresence.collection.deleteOne({ _id: held })
      await RelayJob.collection.deleteMany({ _id: { $in: [ran, due] } })
      await Desktop.collection.updateOne({ _id: desk }, { $set: { lastSeenAt: new Date(), 'lastPresence.connId': 'c', updatedAt: new Date() } })
      await FiscalDevice.collection.updateOne({ _id: till }, { $set: { status: 'offline', bridgeLostAt: new Date() } })
      await FiscalDevice.collection.updateOne({ _id: renamed }, { $set: { status: 'offline', name: 'П3' } })
      await Product.collection.deleteOne({ _id: gone })
    })
    // One of the two jobs was gone before its time: that is no expiry.
    expect({ ...untouched, rows: 0 }).toEqual({ rows: 0, live: { FiscalPresence: 1, RelayJob: 1, Desktop: 1, FiscalDevice: 1 }, missing: { RelayJob: 1, Product: 1 }, changed: { FiscalDevice: 1 } })
    expect([left, words]).toEqual([0, []])
    for (const [m, ids] of [[Desktop, [desk]], [FiscalDevice, [till, renamed]]] as const) await (m as any).collection.deleteMany({ _id: { $in: ids } })
  }, 120_000)
})
