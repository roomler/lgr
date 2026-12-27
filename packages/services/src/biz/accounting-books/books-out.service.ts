/**
 * #1718: taking a company's books and payroll out of ONE store of a split, once a home that is no store holds the same,
 * so that the store can move to a server of its own (FR-25 §3.11, FR-20). Its command: `scripts/books-out.ts`.
 *
 * ⚠ It deletes a company's ledger and a payroll that is kept for 50 years, so it is built to refuse. It writes only when,
 * in the same run:
 * - the store is a share of a split, and the new home is linked beside it as the one that keeps this store's share;
 * - nothing in the books of the store was made by a person (`personMade`), and nothing outside them points at them;
 * - the new home holds the same by content (`books-proof.ts`): each entry of each month, the openings, the VAT months,
 *   the assets, the bank accounts, each person, contract and payroll month; the same trial balance; the same declarations;
 * - a sealed full bundle of the store opens, verifies, and holds every row that goes, as it is now;
 * - the new home has a finished backup of its own, started after the last row of its books was written.
 *
 * It deletes by the ids it listed, and writes that list beside the bundle before the first of them goes. A run cut
 * short is run again with the same bundle: it asks that the home still holds exactly what was proven, and that what is
 * left is of the list and unchanged, and goes on. The analytic tree goes last, so a store left half done still answers
 * that it holds books (`books-held.ts`), and can neither be linked as a shop alone nor move.
 *
 * What it leaves: the shop's documents, its contacts (the ones the import made too), the calendar of fiscal years, and
 * the audit trail, whole. Each of those rows is read before and after.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Model } from 'mongoose'
import { nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { assertHomeIsHere, HomeElsewhereError } from 'db/home/home'
import { BOOKS_IMPORT, BackupRun, Org } from 'db/models'
import { recordAuditEntry, systemActor } from '../audit-log.service.js'
import { bundledRow, buildBundle, bundleDir, verifyBundle } from '../backup/backup-bundle.service.js'
import { sealBundle, unsealBundle } from '../backup/backup-crypto.js'
import { bundleContents, digest } from '../org-drop/org-drop.service.js'
import { BOOKS_NEVER_CLONED } from '../org-clone/policy.js'
import { clearVaultCache } from '../personal-data/personal-data.service.js'
import { KEY_MODEL } from '../personal-data/sealed-paths.js'
import { MAY_DIFFER, compareBooks, compareDeclarations, compareTrialBalances, booksContentOf, digestOf, fieldsThatDiffer, type ProvenPart } from './books-proof.js'
import { isImportedAsset } from './fixed-asset-register.js'
import { SALES_POSTING_RULES } from './posting-rule-seed.js'
import { postingRulesOf } from './posting-rule.service.js'
import { ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX, analyticRootDef, nameOfPath } from './registry.js'

export class BooksOutError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'BooksOutError'
  }
}

/** Rows of a carried model that are the books' too: the counters of the imported and the shadow entries' numbers. */
const ALSO_THE_BOOKS: Readonly<Record<string, Record<string, unknown>>> = {
  [KEY_MODEL]: {},
  Sequence: { prefix: { $in: [ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX] } },
}

/** Every model a store's books and payroll are in, in the order they go. ⚠ The key after what it opens, the tree last. */
const LAST = [KEY_MODEL, 'Sequence', 'Account', 'AccountingAnalytic']
export const BOOKS_OUT_MODELS: readonly string[] = [
  ...Object.keys(BOOKS_NEVER_CLONED).filter(m => !LAST.includes(m)).sort((a, b) => Number(a !== 'JournalEntry') - Number(b !== 'JournalEntry')),
  ...LAST,
]
const filterOf = (model: string) => ALSO_THE_BOOKS[model] ?? {}

/** What goes with no copy of it in the new home, and how it comes back. */
export const NOT_REBUILT: Readonly<Record<string, string>> = {
  shadow: 'LGR\'s own trial postings, and their register rows (posted again by a shadow run)',
  ProductGroupMap: 'the learned accounting groups of its products (learned again)',
  PostingRule: 'the seeded posting rules (seeded again)',
  Sequence: 'the counters of the entries\' numbers',
}

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v))
const eikOf = (org: any) => String(org.taxNumber ?? '').replace(/^BG/i, '').trim()

export interface BooksOutRequest {
  storeSlug: string
  storeId: string
  homeSlug: string
  /** The sealed bundle `sealedStoreBundle` wrote, and the private half that opens it. Needed to execute. */
  bundlePath?: string
  identity?: string
}

export interface BooksOutPlan {
  store: { id: string; slug: string }
  home: { id: string; slug: string }
  /** Rows that go, by model. */
  rows: Record<string, number>
  shadow: { entries: number; vatRows: number }
  /** What stands in the way, all of it: empty, and only then, an execute writes. */
  refusals: { code: string; detail: string }[]
  proof?: { parts: ProvenPart[]; trialBalance: { years: number[]; differs: string[] }; declarations: { months: number; differs: string[] }; /** When entries differ: which fields, in how many. */ fields?: Record<string, number> }
  /** A run that stopped part way: what it had listed, and how much of it is left. */
  resumes?: { startedAt: string; listed: number; left: number }
  backup?: { date: string; completedAt: string }
}

export interface BooksOutReport extends BooksOutPlan {
  execute: boolean
  deleted: Record<string, number>
  left: number
  /** The store's other rows: how many were there before, and of them how many are gone, or were written meanwhile. */
  untouched?: { rows: number; missing: number; changed: string[] }
  audited?: boolean
}

interface Manifest {
  format: 'lgr-books-out/1'
  storeId: string
  homeId: string
  bundleSha256: string
  homeDigest: string
  startedAt: string
  finishedAt?: string
  ids: Record<string, string[]>
}

export const manifestPath = (bundlePath: string) => `${bundlePath}.books-out.json`

// ── The sealed bundle ───────────────────────────────────────────────────────────────────────────

/** A full bundle of the store, verified, sealed to `recipient`, opened again with `identity`, and only then kept. */
export async function sealedStoreBundle(storeId: string, storeSlug: string, recipient: string, identity: string, outPath: string): Promise<{ documentCount: number; bytes: number }> {
  await storeHere(storeId, storeSlug)
  const built = await buildBundle(storeId, { kind: 'full', date: new Date().toISOString().slice(0, 10), subdir: 'books-out', filenameSuffix: `books-out-${Date.now()}` })
  try {
    const verified = await verifyBundle(built.absolutePath, built.sha256)
    if (!verified.ok) throw new BooksOutError('bundle_unverified', `the bundle did not verify: ${verified.problems.slice(0, 2).join('; ')}`)
    const sealed = sealBundle(await readFile(built.absolutePath), recipient)
    await writeFile(outPath, sealed, { mode: 0o600, flag: 'wx' })
    await withOpened(outPath, identity, async clear => {
      const again = await verifyBundle(clear, built.sha256)
      if (!again.ok) throw new BooksOutError('bundle_unverified', 'the sealed bundle, opened again, is not the one that was built')
    })
    return { documentCount: verified.documentCount, bytes: sealed.length }
  } finally {
    await rm(built.absolutePath, { force: true })
  }
}

/** The sealed file in the clear for as long as `use` runs, in a folder of its own that goes with it. */
async function withOpened<T>(sealedPath: string, identity: string, use: (clearPath: string) => Promise<T>): Promise<T> {
  let plain: Buffer
  try {
    plain = unsealBundle(await readFile(sealedPath), identity)
  } catch (e) {
    throw new BooksOutError('bundle_does_not_open', `the sealed bundle does not open: ${e instanceof Error ? e.message : String(e)}`)
  }
  const dir = await mkdtemp(join(tmpdir(), 'lgr-books-out-'))
  try {
    const clear = join(dir, 'bundle.ndjson.zst')
    await writeFile(clear, plain, { mode: 0o600 })
    return await use(clear)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── The two orgs ────────────────────────────────────────────────────────────────────────────────

async function storeHere(id: string, slug: string): Promise<any> {
  if (nodeRole() !== 'global') throw new BooksOutError('not_global', 'a company\'s books live on lgrai.app: run this there')
  if (!/^[0-9a-f]{24}$/.test(id)) throw new BooksOutError('bad_id', 'not an org id')
  const org: any = await Org.findById(id).lean()
  if (!org) throw new BooksOutError('org_missing', `no org ${id}`)
  if (org.slug !== slug) throw new BooksOutError('slug_mismatch', `org ${id} is ${org.slug}, not ${slug}`)
  await here(org)
  return org
}

async function here(org: any): Promise<void> {
  try {
    await assertHomeIsHere(String(org._id), { fresh: true })
  } catch (e) {
    if (e instanceof HomeElsewhereError) throw new BooksOutError('home_elsewhere', `${org.slug}: ${e.message}`)
    throw e
  }
}

async function twoOrgs(request: BooksOutRequest): Promise<{ store: any; home: any }> {
  const store = await storeHere(request.storeId, request.storeSlug)
  const home: any = await Org.findOne({ slug: request.homeSlug }).lean()
  if (!home) throw new BooksOutError('org_missing', `no org ${request.homeSlug}`)
  if (String(home._id) === String(store._id)) throw new BooksOutError('same_org', 'the new home is the store itself')
  await here(home)
  if (!eikOf(store) || eikOf(store) !== eikOf(home)) throw new BooksOutError('tax_number_differs', `${home.slug} is another company's`)
  const held = store.settings?.accounting?.books
  if (held?.mode !== 'books' || !held.split?.homeOrgId) throw new BooksOutError('not_in_a_split', `${store.slug} keeps no share of split books: there is nothing to take out of it`)
  const books = home.settings?.accounting?.books
  const branch = (books?.branches ?? []).find((b: any) => String(b.orgId) === String(store._id))
  if (books?.mode !== 'books' || String(books.split?.homeOrgId ?? '') !== String(home._id) || !branch?.shareAtHome) {
    throw new BooksOutError('home_not_linked', `${home.slug} is not the home that keeps ${store.slug}'s share: link it first (scripts/link-books.ts --home-no-store --at-home … --home-only)`)
  }
  if (store.settings?.accounting?.autoPostInvoiceEntries || store.settings?.accounting?.autoPostPaymentEntries) {
    throw new BooksOutError('posts_by_itself', `${store.slug} posts its own documents into its ledger: switch that off first`)
  }
  return { store, home }
}

// ── What a person made, and what points at the books ────────────────────────────────────────────

const model = (name: string): Model<any> => mongoose.models[name]

/** What of the store's books no import can bring back, in words, with how many. ⚠ Any of it stops the run. */
async function personMade(storeId: string): Promise<string[]> {
  const out: string[] = []
  const none = async (what: string, name: string, filter: Record<string, unknown> = {}) => {
    const n = await model(name).countDocuments({ orgId: storeId, ...filter })
    if (n) out.push(`${what}: ${n}`)
  }
  await none('entries written by hand or posted from a document', 'JournalEntry', { sourceModule: { $ne: BOOKS_IMPORT }, ledger: { $ne: 'shadow' } })
  await none('entries with a file attached', 'JournalEntry', { 'attachments.0': { $exists: true } })
  await none('entries held back', 'JournalEntry', { heldBack: { $exists: true, $ne: null } })
  await none('accounting groups of products decided by the accountant', 'ProductGroupMap', { $or: [{ source: 'accountant' }, { reviewedAt: { $exists: true, $ne: null } }] })
  await none('costs of goods groups set by the accountant', 'GroupCostOverride')
  await none('bank reconciliations', 'BankReconciliation')
  await none('journals', 'Journal')
  await none('VAT returns made or filed in LGR', 'TaxReturn', { $or: [{ kind: { $exists: false } }, { source: { $ne: 'imported' } }] })
  await none('employment contracts written in LGR', 'EmploymentContract', { source: { $ne: 'import' } })
  await none('payroll months calculated in LGR', 'PayrollRun', { $or: [{ source: { $ne: 'imported' } }, { status: { $ne: 'imported' } }] })
  await none('absences', 'AbsenceEntry')
  await none('leave balances', 'LeaveBalance')
  await none('payslips', 'Payslip')
  await none('timesheets', 'Timesheet')

  const assets = (await model('FixedAsset').find({ orgId: storeId }, { sourceModule: 1, importKey: 1 }).lean()).filter((a: any) => !isImportedAsset(a)).length
  if (assets) out.push(`fixed assets entered by hand: ${assets}`)
  const seeded = new Map(SALES_POSTING_RULES.map(r => [r.code, JSON.stringify(sorted(r))]))
  const rules = (await postingRulesOf(storeId)).filter(r => seeded.get(r.code) !== JSON.stringify(sorted(r))).length
  if (rules) out.push(`posting rules changed by the accountant: ${rules}`)
  const ibans = new Set((await model('AccountingAnalytic').find({ orgId: storeId }, { path: 1, root: 1 }).lean()).filter((a: any) => analyticRootDef(a.root)?.kind === 'bank_account').map((a: any) => nameOfPath(a.path)))
  const banks = (await model('BankAccount').find({ orgId: storeId }, { accountNumber: 1 }).lean()).filter((b: any) => !ibans.has(b.accountNumber)).length
  if (banks) out.push(`bank accounts entered by hand: ${banks}`)
  return out
}

/** Keys in order, ids and the like as text, nothing for what is unset: a stored rule reads as its seed does. */
const sorted = (v: any): any => {
  if (Array.isArray(v)) return v.map(sorted)
  if (!v || typeof v !== 'object') return v
  return Object.fromEntries(Object.keys(v).filter(k => k !== '_id' && v[k] !== undefined && v[k] !== null).sort().map(k => [k, sorted(v[k])]))
}

/** Every path of a schema, through its lists, that names a document of one of the books' models. */
function pathsToBooks(schema: any, before = ''): string[] {
  const out: string[] = []
  schema.eachPath((path: string, type: any) => {
    const ref = type.options?.ref ?? type.caster?.options?.ref ?? type.embeddedSchemaType?.options?.ref
    if (typeof ref === 'string' && BOOKS_OUT_MODELS.includes(ref) && ref !== 'Sequence') out.push(before + path)
    if (type.schema) out.push(...pathsToBooks(type.schema, `${before}${path}.`))
  })
  return out
}

/** What of the store, outside its books, points at a row that goes. A shop's document must never name a row that is gone. */
async function pointedAt(storeId: string, going: ReadonlySet<string>): Promise<string[]> {
  const out: string[] = []
  for (const [name, m] of Object.entries(mongoose.models)) {
    if (BOOKS_NEVER_CLONED[name]) continue
    const scope = name === 'Org' ? { _id: oid(storeId) } : m.schema.path('orgId') ? { orgId: oid(storeId) } : null
    if (!scope) continue
    for (const path of pathsToBooks(m.schema)) {
      const named = (await m.distinct(path, scope)).filter((v: unknown) => v && going.has(String(v))).length
      if (named) out.push(`${name}.${path}: ${named}`)
    }
  }
  return out
}

// ── The plan ────────────────────────────────────────────────────────────────────────────────────

async function idsOf(storeId: string): Promise<Record<string, string[]>> {
  const ids: Record<string, string[]> = {}
  for (const name of BOOKS_OUT_MODELS) {
    ids[name] = (await model(name).find({ orgId: storeId, ...filterOf(name) }, { _id: 1 }).lean()).map((r: any) => String(r._id))
  }
  return ids
}

/** Whether the new home has a backup that finished, and that began once the last row of its books was written. */
async function homeBackup(homeId: string): Promise<{ backup?: BooksOutPlan['backup']; refusal?: string }> {
  let last = 0
  for (const name of BOOKS_OUT_MODELS) {
    const row: any = await model(name).findOne({ orgId: homeId, ...filterOf(name) }, { updatedAt: 1 }).sort({ updatedAt: -1 }).lean()
    if (row?.updatedAt) last = Math.max(last, new Date(row.updatedAt).getTime())
  }
  const run: any = await BackupRun.findOne({ orgId: homeId, kind: 'full', status: 'completed', artifactPruned: { $ne: true } }).sort({ startedAt: -1 }).lean()
  if (!run?.completedAt || !run.sha256) return { refusal: 'it has no finished backup of its own' }
  if (new Date(run.startedAt).getTime() <= last) return { refusal: `its last finished backup (${run.date}) began before the last row of its books was written` }
  return { backup: { date: run.date, completedAt: new Date(run.completedAt).toISOString() } }
}

async function heldManifest(bundlePath: string | undefined): Promise<Manifest | null> {
  if (!bundlePath) return null
  const text = await readFile(manifestPath(bundlePath), 'utf8').catch((e: any) => {
    if (e?.code === 'ENOENT') return null
    throw e
  })
  return text ? JSON.parse(text) : null
}

interface Planned {
  plan: BooksOutPlan
  ids: Record<string, string[]>
  homeDigest: string
  bundleSha256?: string
  manifest: Manifest | null
}

/** Every guard, read-only, and everything that stands in the way at once. */
async function planned(request: BooksOutRequest): Promise<Planned> {
  const { store, home } = await twoOrgs(request)
  const [storeId, homeId] = [String(store._id), String(home._id)]
  const refusals: BooksOutPlan['refusals'] = []
  const refuse = (code: string, detail: string) => refusals.push({ code, detail })

  const ids = await idsOf(storeId)
  const rows = Object.fromEntries(Object.entries(ids).map(([name, list]) => [name, list.length]).filter(([, n]) => n))
  const total = Object.values(ids).reduce((n, list) => n + list.length, 0)
  const plan: BooksOutPlan = {
    store: { id: storeId, slug: store.slug }, home: { id: homeId, slug: home.slug }, rows, refusals,
    shadow: {
      entries: await model('JournalEntry').countDocuments({ orgId: storeId, ledger: 'shadow' }),
      vatRows: await model('VatRegisterEntry').countDocuments({ orgId: storeId, ledger: 'shadow' }),
    },
  }

  const homeContent = await booksContentOf(homeId, storeId)
  const homeDigest = digestOf(homeContent)
  const manifest = await heldManifest(request.bundlePath)
  if (manifest) {
    if (manifest.format !== 'lgr-books-out/1' || manifest.storeId !== storeId || manifest.homeId !== homeId) throw new BooksOutError('other_run', 'the list beside this bundle is of another run: name the bundle and the orgs it was started with')
    plan.resumes = { startedAt: manifest.startedAt, listed: Object.values(manifest.ids).reduce((n, list) => n + list.length, 0), left: total }
    // The store has less than the home by now: what was proven is that the home holds what it held then, and still does.
    if (homeDigest !== manifest.homeDigest) refuse('home_changed', `${home.slug} does not hold what it held when the run began: import the same files into it again, then go on`)
    const added = Object.entries(ids).filter(([name, list]) => { const listed = new Set(manifest.ids[name] ?? []); return list.some(id => !listed.has(id)) }).map(([name]) => name)
    if (added.length) refuse('rows_added', `${store.slug} got rows since the run began that nothing has proven (${added.join(', ')})`)
  } else {
    const [parts, balances, declarations] = [compareBooks(await booksContentOf(storeId, storeId), homeContent), await compareTrialBalances(storeId, homeId), await compareDeclarations(storeId, homeId)]
    plan.proof = { parts, trialBalance: balances, declarations }
    if (!total) refuse('nothing_to_take', `${store.slug} holds no books`)
    for (const p of parts) if (p.differs.length && !MAY_DIFFER.includes(p.part)) refuse('not_the_same', `${p.part}: ${p.differs.slice(0, 12).map(d => `${d.bucket} (${d.onlyStore} only in ${store.slug}, ${d.onlyHome} only in ${home.slug})`).join(', ')}${p.differs.length > 12 ? ` and ${p.differs.length - 12} more` : ''}`)
    const entries = parts.find(p => p.part === 'entries')!.differs
    if (entries.length) plan.proof.fields = await fieldsThatDiffer(storeId, homeId, entries.map(d => d.bucket))
    if (balances.differs.length) refuse('trial_balance_differs', balances.differs.join(', '))
    if (declarations.differs.length) refuse('declarations_differ', declarations.differs.join(', '))
    for (const made of await personMade(storeId)) refuse('made_by_a_person', made)
  }
  for (const pointer of await pointedAt(storeId, new Set(Object.values(ids).flat()))) refuse('pointed_at', pointer)

  const { backup, refusal } = await homeBackup(homeId)
  if (backup) plan.backup = backup
  else refuse('home_has_no_backup', `${home.slug}: ${refusal}`)

  let bundleSha256: string | undefined
  if (!request.bundlePath || !request.identity) refuse('no_bundle', `no sealed bundle of ${store.slug} was named with the key that opens it`)
  else {
    bundleSha256 = digest((await readFile(request.bundlePath)).toString('base64'))
    if (manifest && manifest.bundleSha256 !== bundleSha256) throw new BooksOutError('other_run', 'the bundle is not the one the run began with')
    await withOpened(request.bundlePath, request.identity, clear => provenByBundle(clear, storeId, ids, refuse))
  }
  return { plan, ids, homeDigest, bundleSha256, manifest }
}

/** Every row that goes is in the bundle, as it is now, read raw. */
async function provenByBundle(clear: string, storeId: string, ids: Record<string, string[]>, refuse: (code: string, detail: string) => void): Promise<void> {
  const verified = await verifyBundle(clear)
  if (!verified.ok || !verified.manifest) return refuse('bundle_unverified', verified.problems.slice(0, 2).join('; '))
  if (verified.manifest.orgId !== storeId) return refuse('bundle_of_another_org', `the bundle is of ${verified.manifest.orgSlug}`)
  if (verified.manifest.kind !== 'full') return refuse('bundle_not_full', `the bundle is a ${verified.manifest.kind} one`)
  const held = await bundleContents(clear)
  for (const [name, list] of Object.entries(ids)) {
    if (!list.length) continue
    const collection = model(name).collection
    const bundled = held.get(collection.name)
    let stale = 0
    for await (const doc of collection.find({ orgId: oid(storeId), ...filterOf(name) })) {
      if (bundled?.get(JSON.stringify(doc._id)) !== digest(JSON.stringify(bundledRow(name, doc)))) stale++
    }
    if (stale) refuse('bundle_stale', `${name}: ${stale} row(s) that the bundle does not hold as they are now: take a new one`)
  }
}

export async function planBooksOut(request: BooksOutRequest): Promise<BooksOutPlan> {
  return (await planned(request)).plan
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────────

/** The store's rows outside its books, each by a hash of its content. */
async function othersOf(storeId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const [name, m] of Object.entries(mongoose.models)) {
    if (!m.schema.path('orgId') || BOOKS_NEVER_CLONED[name] || name === KEY_MODEL) continue
    const skip = ALSO_THE_BOOKS[name]
    for await (const doc of m.collection.find({ orgId: oid(storeId), ...(skip ? { $nor: [skip] } : {}) })) out.set(`${name} ${doc._id}`, digest(JSON.stringify(doc)))
  }
  return out
}

/** Takes the books out. `log` is told each model as it goes. Throws, having written nothing, when anything stands in the way. */
export async function booksOut(request: BooksOutRequest & { execute: boolean; log?: (line: string) => void | Promise<void> }): Promise<BooksOutReport> {
  const { plan, ids, homeDigest, bundleSha256, manifest } = await planned(request)
  if (!request.execute) return { ...plan, execute: false, deleted: {}, left: Object.values(ids).flat().length }
  if (plan.refusals.length) throw new BooksOutError(plan.refusals[0].code, plan.refusals.map(r => `${r.code}: ${r.detail}`).join('\n'))

  const storeId = plan.store.id
  const before = await othersOf(storeId)
  const list: Manifest = manifest ?? { format: 'lgr-books-out/1', storeId, homeId: plan.home.id, bundleSha256: bundleSha256!, homeDigest, startedAt: new Date().toISOString(), ids }
  if (!manifest) await writeFile(manifestPath(request.bundlePath!), JSON.stringify(list), { mode: 0o600, flag: 'wx' })

  const deleted: Record<string, number> = {}
  for (const name of BOOKS_OUT_MODELS) {
    if (!ids[name].length) continue
    let count = 0
    for (let i = 0; i < ids[name].length; i += 1000) {
      count += (await model(name).deleteMany({ orgId: storeId, _id: { $in: ids[name].slice(i, i + 1000) } })).deletedCount
    }
    deleted[name] = count
    await request.log?.(`${name}: ${count} deleted`)
  }
  clearVaultCache(storeId)

  const left = Object.values(await idsOf(storeId)).flat().length
  const after = await othersOf(storeId)
  const missing = [...before.keys()].filter(key => !after.has(key)).length
  const changed = [...new Set([...before].filter(([key, hash]) => after.has(key) && after.get(key) !== hash).map(([key]) => key.split(' ')[0]))].sort()
  const report: BooksOutReport = { ...plan, execute: true, deleted, left, untouched: { rows: before.size, missing, changed } }
  if (left || list.finishedAt) return report

  // ⚠ Counts by model only: never a name, a document or an amount.
  const entry = await recordAuditEntry({
    orgId: storeId, actor: systemActor('books-out'), via: 'scripts/books-out.ts', action: 'delete', module: 'accounting', entityType: 'accounting_import', entityId: storeId,
    entityName: `the company's books and payroll taken out: ${plan.home.slug} keeps them`,
    changes: Object.entries(list.ids).filter(([, l]) => l.length).map(([field, l]) => ({ field, oldValue: l.length, newValue: 0 })),
  })
  report.audited = !!entry
  if (entry) await writeFile(manifestPath(request.bundlePath!), JSON.stringify({ ...list, finishedAt: new Date().toISOString() }), { mode: 0o600 })
  return report
}

/** Where a store's sealed bundle goes when no path is given. */
export const defaultBundlePath = (storeId: string, slug: string) => join(bundleDir(storeId), 'books-out', `${slug}-${new Date().toISOString().slice(0, 10)}.sealed`)
