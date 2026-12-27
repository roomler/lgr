/**
 * #1718: whether two orgs hold the same share of a company's books and payroll, by content and not by count: the proof
 * `books-out` asks for before it takes them out of a store. Reads only.
 *
 * Each row is read whole and compared as text. An id is written as what it stands for (an account's code, an analytic's
 * path, a person by a hash of what is sealed about them), and an id with no such name stays itself, so a row that points
 * at something of one org alone (an attachment, a user) is never the same in both. Only what a second import cannot
 * repeat is left out (`IGNORED`), so a field added later is compared until someone says otherwise.
 *
 * ⚠ What it answers is counts, months and roots. Sealed values are opened in memory, hashed, and never leave this file.
 */
import { createHash } from 'node:crypto'
import {
  Account, AccountingAnalytic, BOOKS_IMPORT, BankAccount, Employee, EmploymentContract, FixedAsset, JournalEntry, PayrollElement, PayrollRun, TaxReturn,
  VatRegisterEntry,
} from 'db/models'
import { SEALED_PATHS } from '../personal-data/sealed-paths.js'
import { existingVault, type OrgVault } from '../personal-data/personal-data.service.js'
import { emitImportedDeclaration } from '../payroll/bg/import.service.js'
import { analyticTrialBalance, trialBalance } from './books-ledger.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Parts that may differ and stop nothing, and are said: the chart and the analytic tree of a store imported for months
 * keep what the accountant has since taken out of hers, and a fresh import never had it. Whatever an entry books on is
 * proven with the entry, which names it by its code and its path.
 */
export const MAY_DIFFER: readonly string[] = ['chart', 'analytics']

/** What two imports of one file write differently, in every model and in one. */
const EVERYWHERE = ['_id', '__v', 'orgId', 'createdAt', 'updatedAt']
const IGNORED: Readonly<Record<string, readonly string[]>> = {
  // Its number is a counter's, its period and its maker the org's own; its hash carries the org's ids. A Contact is the
  // org's own card of the partner: the analytic on the line is the partner.
  JournalEntry: ['entryNumber', 'fiscalPeriodId', 'createdBy', 'postedBy', 'postedAt', 'importBatchId', 'importHash', 'contactId'],
  // Rebuilt from the entries (`finish`): the trial balance says whether they agree.
  Account: ['balance'],
  AccountingAnalytic: ['contactId'],
  BankAccount: ['balance'],
  // The sealed text, its masks and its lookup are the org's key's; the number is a counter's.
  Employee: ['personal', 'nationalIdMask', 'nationalIdHmac', 'employeeNumber'],
  EmploymentContract: ['pay'],
  PayrollRun: ['createdBy', 'sealedItems', 'filed'],
}

type Names = ReadonlyMap<string, string>

/** A value as text: keys in order, dates as ISO, an id as what it stands for. */
const textOf = (value: unknown, names: Names, ignored: ReadonlySet<string>): string => JSON.stringify(plainOf(value, names, ignored))

function plainOf(value: unknown, names: Names, ignored: ReadonlySet<string>): any {
  const plain = (v: any): unknown => {
    if (v === null || v === undefined) return null
    if (v instanceof Date) return v.toISOString()
    if (v?._bsontype === 'ObjectId') return names.get(String(v)) ?? String(v)
    if (Array.isArray(v)) return v.map(plain)
    if (typeof v !== 'object') return v
    return Object.fromEntries(Object.keys(v).filter(k => !ignored.has(k) && v[k] !== undefined && v[k] !== null).sort().map(k => [k, plain(v[k])]))
  }
  return plain(value)
}

/** One part of the books: for each bucket (a month, a root), the hash of each row. */
type Part = Map<string, string[]>
/** What an org holds of the books, part by part. */
export type BooksContent = Map<string, Part>

const put = (part: Part, bucket: string, hash: string) => {
  const held = part.get(bucket)
  if (held) held.push(hash)
  else part.set(bucket, [hash])
}

/** What an entry can point at, by what it stands for. */
async function namesOf(orgId: string, storeId: string): Promise<Map<string, string>> {
  const names = new Map<string, string>([[orgId, 'own'], [storeId, 'own']])
  for (const a of await Account.find({ orgId }, { code: 1 }).lean<any[]>()) names.set(String(a._id), `account ${a.code}`)
  for (const a of await AccountingAnalytic.find({ orgId }, { path: 1 }).lean<any[]>()) names.set(String(a._id), `analytic ${a.path}`)
  for (const b of await BankAccount.find({ orgId }, { accountNumber: 1 }).lean<any[]>()) names.set(String(b._id), `bank account ${b.accountNumber}`)
  for (const f of await FixedAsset.find({ orgId }, { importKey: 1 }).lean<any[]>()) if (f.importKey) names.set(String(f._id), `asset ${f.importKey}`)
  return names
}

/**
 * The share `orgId` holds. `storeId` is the store it is the share of: its id and the holder's own are one name, since an
 * entry no series names carries the id of the org that holds it.
 */
export async function booksContentOf(orgId: string, storeId: string): Promise<BooksContent> {
  const names = await namesOf(orgId, storeId)
  const content: BooksContent = new Map()
  const read = async (part: string, model: any, name: string, filter: Record<string, unknown>, bucketOf: (row: any) => string, more?: (row: any) => unknown) => {
    const ignored = new Set([...EVERYWHERE, ...(IGNORED[name] ?? [])])
    const out: Part = new Map()
    for await (const row of model.find({ orgId, ...filter }).lean().cursor()) {
      const hash = sha(textOf(row, names, ignored) + (more ? textOf(more(row), names, new Set()) : ''))
      if (name === 'Employee') names.set(String(row._id), `person ${hash}`)
      if (name === 'EmploymentContract') names.set(String(row._id), `contract ${hash}`)
      put(out, bucketOf(row), hash)
    }
    content.set(part, out)
  }

  await read('chart', Account, 'Account', {}, () => 'chart')
  await read('analytics', AccountingAnalytic, 'AccountingAnalytic', {}, a => a.root)
  await read('entries', JournalEntry, 'JournalEntry', { sourceModule: BOOKS_IMPORT }, e => `${e.date.toISOString().slice(0, 7)}${e.type === 'opening' ? ' opening' : ''}`)
  await read('VAT returns', TaxReturn, 'TaxReturn', { kind: { $exists: true } }, r => r.periodCode ?? '')
  await read('VAT register rows', VatRegisterEntry, 'VatRegisterEntry', { ledger: 'books' }, r => r.period)
  await read('fixed assets', FixedAsset, 'FixedAsset', {}, () => 'assets')
  await read('bank accounts', BankAccount, 'BankAccount', {}, () => 'accounts')

  // ⚠ An org with nothing sealed has no vault, and asking must not make it a key.
  const vault = await existingVault(orgId)
  const opened = (name: string) => (row: any) => sealedOf(vault, name, row)
  await read('payroll elements', PayrollElement, 'PayrollElement', {}, () => 'elements')
  await read('employees', Employee, 'Employee', {}, () => 'people', opened('Employee'))
  await read('employment contracts', EmploymentContract, 'EmploymentContract', {}, () => 'contracts', opened('EmploymentContract'))
  await read('payroll months', PayrollRun, 'PayrollRun', {}, r => r.periodCode ?? '', opened('PayrollRun'))
  return content
}

/** What a row has sealed, opened, each entry of a list with the person and the contract it is of. */
function sealedOf(vault: OrgVault | null, model: string, row: any): unknown {
  return SEALED_PATHS[model].map(at => {
    if ('path' in at) return row[at.path] ? must(vault).open(model, String(row._id), at.path, row[at.path]) : null
    return (row[at.list] ?? []).map((entry: any) => {
      const { [at.value]: sealed, _id, ...rest } = entry
      return { ...rest, opened: sealed ? must(vault).open(model, String(row._id), at.pathOf(entry), sealed) : null }
    })
  })
}

const must = (vault: OrgVault | null): OrgVault => {
  if (!vault) throw new Error('an org holds sealed values and no key: nothing can be compared')
  return vault
}

/** One hash of everything an org holds of the books: what a run that stopped half way asks of the home again. */
export function digestOf(content: BooksContent): string {
  return sha(JSON.stringify([...content].map(([part, buckets]) => [part, [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([bucket, rows]) => [bucket, [...rows].sort()])])))
}

export interface ProvenPart {
  part: string
  store: number
  home: number
  /** The buckets that are not the same in both, with how many rows only one of them has. */
  differs: { bucket: string; onlyStore: number; onlyHome: number }[]
}

export function compareBooks(store: BooksContent, home: BooksContent): ProvenPart[] {
  const total = (part: Part | undefined) => [...(part?.values() ?? [])].reduce((n, rows) => n + rows.length, 0)
  return [...store.keys()].map(part => {
    const [a, b] = [store.get(part)!, home.get(part) ?? new Map<string, string[]>()]
    const differs: ProvenPart['differs'] = []
    for (const bucket of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const left = new Map<string, number>()
      for (const h of b.get(bucket) ?? []) left.set(h, (left.get(h) ?? 0) + 1)
      let onlyStore = 0
      for (const h of a.get(bucket) ?? []) {
        const n = left.get(h) ?? 0
        if (n) left.set(h, n - 1)
        else onlyStore++
      }
      const onlyHome = [...left.values()].reduce((x, y) => x + y, 0)
      if (onlyStore || onlyHome) differs.push({ bucket, onlyStore, onlyHome })
    }
    return { part, store: total(a), home: total(b), differs }
  })
}

/** Sums of the same amounts in another order differ far below a cent. */
const CLOSE = 0.001

/** The trial balance of each year either org holds, by account and by analytic: the years, and those that differ. */
export async function compareTrialBalances(storeId: string, homeId: string): Promise<{ years: number[]; differs: string[] }> {
  const years = new Set<number>()
  for (const orgId of [storeId, homeId]) {
    for (const sort of [1, -1] as const) {
      const e = await JournalEntry.findOne({ orgId, sourceModule: BOOKS_IMPORT }, { date: 1 }).sort({ date: sort }).lean<{ date: Date }>()
      if (e) years.add(e.date.getUTCFullYear())
    }
  }
  const all = years.size ? Array.from({ length: Math.max(...years) - Math.min(...years) + 1 }, (_, i) => Math.min(...years) + i) : []
  const differs: string[] = []
  for (const year of all) {
    const period = { from: `${year}-01-01`, to: `${year}-12-31` }
    for (const [what, balance] of [['by account', trialBalance], ['by analytic', analyticTrialBalance]] as const) {
      const [a, b] = await Promise.all([storeId, homeId].map(async id => flat((await balance(id, period)).rows)))
      const same = a.size === b.size && [...a].every(([key, v]) => b.has(key) && Math.abs(v - b.get(key)!) < CLOSE)
      if (!same) differs.push(`${year} ${what}`)
    }
  }
  return { years: all, differs }
}

/** Each figure of each row, under the row's texts (its code, its path): no id of either org is among them. */
function flat(rows: readonly any[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const row of rows) {
    const key = Object.keys(row).sort().filter(k => typeof row[k] === 'string' && !/id$/i.test(k)).map(k => `${k}=${row[k]}`).join('|')
    for (const [k, v] of Object.entries(row)) if (typeof v === 'number') out.set(`${key}|${k}`, v)
  }
  return out
}

/** Any developer number will do: both sides are written with the same. */
const DEVELOPER = '000000000'

/** The payroll's own proof (FR-25 §5.1): each month emits the declarations it was imported from, the same in both orgs. */
export async function compareDeclarations(storeId: string, homeId: string): Promise<{ months: number; differs: string[] }> {
  const runsOf = async (orgId: string) => new Map((await PayrollRun.find({ orgId, source: 'imported' }).lean<any[]>()).map(r => [`${r.periodCode} ${r.kind}`, r]))
  const [store, home] = [await runsOf(storeId), await runsOf(homeId)]
  const differs: string[] = []
  for (const [month, run] of store) {
    const other = home.get(month)
    const emitted = async (orgId: string, r: any) => {
      const files = [await emitImportedDeclaration(orgId, r, 'empl', DEVELOPER)]
      if (r.filed) files.push(await emitImportedDeclaration(orgId, r, 'nra', DEVELOPER))
      return files.map(f => sha(Buffer.from(f).toString('base64'))).join()
    }
    if (!other || await emitted(storeId, run) !== await emitted(homeId, other)) differs.push(month)
  }
  for (const month of home.keys()) if (!store.has(month)) differs.push(month)
  return { months: store.size, differs }
}

/**
 * Why entries of `months` are not the same: the FIELDS that differ, by name, and in how many entries both orgs hold under
 * one key. Never a value. Read only once the proof has failed, to tell an old import's wording from a changed amount.
 */
export async function fieldsThatDiffer(storeId: string, homeId: string, months: readonly string[]): Promise<Record<string, number>> {
  const ignored = new Set([...EVERYWHERE, ...IGNORED.JournalEntry])
  const range = months.map(m => { const [y, n] = m.slice(0, 7).split('-').map(Number); return { date: { $gte: new Date(Date.UTC(y, n - 1, 1)), $lt: new Date(Date.UTC(y, n, 1)) } } })
  const out: Record<string, number> = {}
  if (!range.length) return out
  const read = async (orgId: string) => {
    const names = await namesOf(orgId, storeId)
    const rows = new Map<string, Record<string, string>>()
    for await (const e of JournalEntry.find({ orgId, sourceModule: BOOKS_IMPORT, $or: range } as any).lean<any>().cursor()) {
      const { lines = [], ...head } = plainOf(e, names, ignored)
      const fields: Record<string, string> = { 'lines (how many)': String(lines.length) }
      for (const [k, v] of Object.entries(head)) fields[k] = JSON.stringify(v)
      lines.forEach((l: any) => { for (const [k, v] of Object.entries(l)) fields[`lines.${k}`] = `${fields[`lines.${k}`] ?? ''}${JSON.stringify(v)};` })
      rows.set(`${e.date.toISOString()}|${e.type}|${e.importKey ?? ''}`, fields)
    }
    return rows
  }
  const [a, b] = [await read(storeId), await read(homeId)]
  for (const [key, fields] of a) {
    const other = b.get(key)
    if (!other) continue
    for (const k of new Set([...Object.keys(fields), ...Object.keys(other)])) if (fields[k] !== other[k]) out[k] = (out[k] ?? 0) + 1
  }
  return out
}
