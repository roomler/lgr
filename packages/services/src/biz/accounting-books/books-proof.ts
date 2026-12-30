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
import type { Model } from 'mongoose'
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

/**
 * The fields of an entry that are wording, by name: a CLOSED list, and any other field stops the run. Entries equal but
 * for these are counted and said, and stop nothing.
 *
 * `lines.unit` is the only field of an entry that is not its document's own: the import takes it from the analytic as it
 * stands that day, and a document whose file did not change is never written again. So the accountant changing a unit
 * leaves the old entries with the old word in one org and not in the other, no re-import mends it, and no amount or
 * quantity hangs on it. Everything else an entry holds is in the import's hash: a changed one is written again.
 */
export const WORDING: readonly string[] = ['lines.unit']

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
/** What an org holds of the books, part by part, and the hash of an entry without its wording (`WORDING`) under its own. */
export interface BooksContent {
  parts: Map<string, Part>
  plain: Map<string, string>
}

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

interface PartOf {
  part: string
  model: Model<any>
  /** The rows of the model that are proven. What of them is not, `books-out` refuses to take (`unproven_rows`). */
  filter: Record<string, unknown>
  bucketOf: (row: any) => string
  /** The rows of one bucket, where the database can tell them apart. */
  within?: (bucket: string) => Record<string, unknown>
  /** What one row of an org has in common with the same row of the other. Opened values only ever become a hash. */
  keyOf: (row: any, opened: any, names: Names) => string
}

const monthOf = (bucket: string) => {
  const [y, n] = bucket.slice(0, 7).split('-').map(Number)
  return { date: { $gte: new Date(Date.UTC(y, n - 1, 1)), $lt: new Date(Date.UTC(y, n, 1)) } }
}

/** Every part of the books, in the order they are read: a person before his contracts, and both before the months. */
export const PARTS: readonly PartOf[] = [
  { part: 'chart', model: Account, filter: {}, bucketOf: () => 'chart', keyOf: a => a.code },
  { part: 'analytics', model: AccountingAnalytic, filter: {}, bucketOf: a => a.root, within: root => ({ root }), keyOf: a => a.path },
  { part: 'entries', model: JournalEntry, filter: { sourceModule: BOOKS_IMPORT }, bucketOf: e => `${e.date.toISOString().slice(0, 7)}${e.type === 'opening' ? ' opening' : ''}`, within: monthOf, keyOf: e => e.importKey ?? `${e.type} ${e.date.toISOString()}` },
  { part: 'VAT returns', model: TaxReturn, filter: { kind: { $exists: true } }, bucketOf: r => r.periodCode ?? '', keyOf: r => `${r.kind} ${r.periodCode} ${r.supersedesId ? 'again' : ''}` },
  { part: 'VAT register rows', model: VatRegisterEntry, filter: { ledger: 'books' }, bucketOf: r => r.period, within: period => ({ period }), keyOf: r => `${r.period} ${r.side} ${r.rowNo}` },
  { part: 'fixed assets', model: FixedAsset, filter: {}, bucketOf: () => 'assets', keyOf: a => a.importKey ?? a.code },
  { part: 'bank accounts', model: BankAccount, filter: {}, bucketOf: () => 'accounts', keyOf: b => b.accountNumber },
  { part: 'payroll elements', model: PayrollElement, filter: {}, bucketOf: () => 'elements', keyOf: e => e.code },
  { part: 'employees', model: Employee, filter: {}, bucketOf: () => 'people', keyOf: (_, opened) => sha(String(opened.personal?.nationalId ?? '')) },
  { part: 'employment contracts', model: EmploymentContract, filter: {}, bucketOf: () => 'contracts', keyOf: (c, _, names) => `${names.get(String(c.employeeId))} ${c.date?.toISOString()}` },
  { part: 'payroll months', model: PayrollRun, filter: {}, bucketOf: r => r.periodCode ?? '', keyOf: r => `${r.periodCode} ${r.kind}` },
]

const ignoredIn = (model: Model<any>) => new Set([...EVERYWHERE, ...(IGNORED[model.modelName] ?? [])])

/** An entry without the fields of `WORDING`, or the entry itself when it has none of them. */
function withoutWording(entry: any): any {
  const fields = WORDING.map(f => f.slice('lines.'.length))
  if (!(entry.lines ?? []).some((l: any) => fields.some(f => l[f] !== undefined && l[f] !== null))) return entry
  return { ...entry, lines: entry.lines.map((l: any) => Object.fromEntries(Object.entries(l).filter(([k]) => !fields.includes(k)))) }
}

/**
 * The share `orgId` holds. `storeId` is the store it is the share of: its id and the holder's own are one name, since an
 * entry no series names carries the id of the org that holds it.
 */
export async function booksContentOf(orgId: string, storeId: string): Promise<BooksContent> {
  const names = await namesOf(orgId, storeId)
  const content: BooksContent = { parts: new Map(), plain: new Map() }
  // ⚠ An org with nothing sealed has no vault, and asking must not make it a key.
  const vault = await existingVault(orgId)
  for (const { part, model, filter, bucketOf } of PARTS) {
    const ignored = ignoredIn(model)
    const name = model.modelName
    const out: Part = new Map()
    for await (const row of model.find({ orgId, ...filter }).lean().cursor()) {
      const hash = sha(textOf(row, names, ignored) + (SEALED_PATHS[name] ? textOf(sealedOf(vault, name, row), names, new Set()) : ''))
      if (name === 'JournalEntry') {
        const plain = withoutWording(row)
        if (plain !== row) content.plain.set(hash, sha(textOf(plain, names, ignored)))
      }
      if (name === 'Employee') names.set(String(row._id), `person ${hash}`)
      if (name === 'EmploymentContract') names.set(String(row._id), `contract ${hash}`)
      put(out, bucketOf(row), hash)
    }
    content.parts.set(part, out)
  }
  return content
}

/** What a row has sealed, opened, under the field it is sealed in; each entry of a list with the person and the contract it is of. */
function sealedOf(vault: OrgVault | null, model: string, row: any): Record<string, unknown> {
  return Object.fromEntries((SEALED_PATHS[model] ?? []).map(at => {
    if ('path' in at) return [at.path, row[at.path] ? must(vault).open(model, String(row._id), at.path, row[at.path]) : null]
    return [at.list, (row[at.list] ?? []).map((entry: any) => {
      const { [at.value]: sealed, _id, ...rest } = entry
      return { ...rest, opened: sealed ? must(vault).open(model, String(row._id), at.pathOf(entry), sealed) : null }
    })]
  }))
}

const must = (vault: OrgVault | null): OrgVault => {
  if (!vault) throw new Error('an org holds sealed values and no key: nothing can be compared')
  return vault
}

/** One hash of everything an org holds of the books: what a run that stopped half way asks of the home again. */
export function digestOf(content: BooksContent): string {
  return sha(JSON.stringify([...content.parts].map(([part, buckets]) => [part, [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([bucket, rows]) => [bucket, [...rows].sort()])])))
}

export interface ProvenPart {
  part: string
  store: number
  home: number
  /** The buckets that are not the same in both, with how many rows only one of them has. */
  differs: { bucket: string; onlyStore: number; onlyHome: number }[]
  /** Of the entries: how many are the same but for the wording (`WORDING`). They are in no `differs`. */
  wording?: number
}

const counted = (hashes: readonly string[]) => {
  const out = new Map<string, number>()
  for (const h of hashes) out.set(h, (out.get(h) ?? 0) + 1)
  return out
}

/** What is left of each list once every one that has its equal in the other is taken out. */
function apart(a: readonly string[], b: readonly string[]): [string[], string[]] {
  const left = counted(b)
  const onlyA = a.filter(h => {
    const n = left.get(h) ?? 0
    if (n) left.set(h, n - 1)
    return !n
  })
  return [onlyA, [...left].flatMap(([h, n]) => Array.from({ length: n }, () => h))]
}

export function compareBooks(store: BooksContent, home: BooksContent): ProvenPart[] {
  const total = (part: Part | undefined) => [...(part?.values() ?? [])].reduce((n, rows) => n + rows.length, 0)
  return [...store.parts.keys()].map(part => {
    const [a, b] = [store.parts.get(part)!, home.parts.get(part) ?? new Map<string, string[]>()]
    const differs: ProvenPart['differs'] = []
    let wording = 0
    for (const bucket of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const whole = apart(a.get(bucket) ?? [], b.get(bucket) ?? [])
      // Compared whole first, and only what is left again without its wording.
      const [onlyStore, onlyHome] = part === 'entries' ? apart(whole[0].map(h => store.plain.get(h) ?? h), whole[1].map(h => home.plain.get(h) ?? h)) : whole
      wording += whole[0].length - onlyStore.length
      if (onlyStore.length || onlyHome.length) differs.push({ bucket, onlyStore: onlyStore.length, onlyHome: onlyHome.length })
    }
    return { part, store: total(a), home: total(b), differs, ...(wording ? { wording } : {}) }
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
 * Why the rows of a part are not the same: the FIELDS that differ, by name, and in how many rows both orgs hold under one
 * key. Never a value, sealed or not. Read only once the proof has failed. A person and a contract are named here by who
 * and when, not by all they hold, so a contract that differs is told as the contract's own field, and a payroll month it
 * alone makes differ has no field of its own (an empty answer).
 */
export async function fieldsThatDiffer(storeId: string, homeId: string, parts: readonly ProvenPart[]): Promise<Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, number>> = {}
  const orgs = await Promise.all([storeId, homeId].map(async orgId => ({ orgId, names: await namesOf(orgId, storeId), vault: await existingVault(orgId) })))
  for (const { part, model, filter, bucketOf, within, keyOf } of PARTS) {
    const names = model === Employee || model === EmploymentContract
    const ignored = ignoredIn(model)
    // A bucket at a time, so that a whole register is never in memory; and only where both have a row the other lacks.
    const buckets = (parts.find(p => p.part === part)?.differs ?? []).filter(d => d.onlyStore && d.onlyHome).map(d => d.bucket)
    const read = async (org: (typeof orgs)[number], bucket?: string) => {
      const rows = new Map<string, Map<string, string>>()
      for await (const row of model.find({ orgId: org.orgId, ...filter, ...(bucket !== undefined && within ? within(bucket) : {}) }).lean().cursor()) {
        const opened = sealedOf(org.vault, model.modelName, row)
        const key = keyOf(row, opened, org.names)
        if (names) org.names.set(String(row._id), key)
        if (bucket !== undefined && bucketOf(row) === bucket) rows.set(key, fieldsOf({ ...plainOf(row, org.names, ignored), ...plainOf(opened, org.names, new Set()) }))
      }
      return rows
    }
    if (names) for (const org of orgs) await read(org)
    if (!buckets.length) continue
    const fields: Record<string, number> = {}
    for (const bucket of buckets) {
      const [a, b] = [await read(orgs[0], bucket), await read(orgs[1], bucket)]
      for (const [key, mine] of a) {
        const other = b.get(key)
        if (other) for (const k of new Set([...mine.keys(), ...other.keys()])) if (mine.get(k) !== other.get(k)) fields[k] = (fields[k] ?? 0) + 1
      }
    }
    out[part] = fields
  }
  return out
}

/** Each field of a row by its name, a list's by the name they share, three names deep: enough to know what to look at. */
function fieldsOf(row: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>()
  const add = (name: string, value: unknown) => out.set(name, `${out.get(name) ?? ''}${JSON.stringify(value)};`)
  const walk = (name: string, value: unknown, deep: number) => {
    if (Array.isArray(value)) {
      add(`${name} (how many)`, value.length)
      for (const v of value) walk(name, v, deep)
    } else if (value && typeof value === 'object' && deep < 3) for (const [k, v] of Object.entries(value)) walk(`${name}.${k}`, v, deep + 1)
    else add(name, value)
  }
  for (const [k, v] of Object.entries(row)) walk(k, v, 1)
  return out
}
