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
 * - the new home has a finished backup of its own, started after the last row of its books was written;
 * - the bundle and the list of what goes were copied off this machine: the checksums of the COPIES are given back.
 *
 * It deletes by the ids it listed (`list`, written beside the bundle), and each row only as the bundle holds it: both
 * orgs are read once more right before the first row goes, and a row written since stays and is named. A run cut short is
 * run again with the same bundle and the same list: it asks that the home still holds exactly what was proven, and that
 * what is left is of the list and unchanged, and goes on. The analytic tree goes last, so a store left half done still
 * answers that it holds books (`books-held.ts`), and can neither be linked as a shop alone nor move. The payroll's key
 * goes only once no row of the payroll is left: a person it opens who stays would open for nobody, the way back included.
 *
 * It runs in a pod with 2 GiB that has the uploads read-only: everything it writes is in the folder of the bundle
 * (`workFolder`), and the store is never whole in memory.
 *
 * What it leaves: the shop's documents, its contacts (the ones the import made too), the calendar of fiscal years, and
 * the audit trail, whole. Each of those rows is read before and after.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Model } from 'mongoose'
import { nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { assertHomeIsHere, HomeElsewhereError } from 'db/home/home'
import { AuditLog, BOOKS_IMPORT, BackupRun, Org } from 'db/models'
import { recordAuditEntry, systemActor } from '../audit-log.service.js'
import { assertInsideBundleDir, bundleDir, bundledRow, buildBundle, verifyBundleInParts } from '../backup/backup-bundle.service.js'
import { sealBundle, unsealBundle } from '../backup/backup-crypto.js'
import { digest, idOfLine } from '../org-drop/org-drop.service.js'
import { BOOKS_NEVER_CLONED } from '../org-clone/policy.js'
import { clearVaultCache } from '../personal-data/personal-data.service.js'
import { KEY_MODEL, PERSONAL_DATA_MODELS } from '../personal-data/sealed-paths.js'
import { MAY_DIFFER, PARTS, compareBooks, compareDeclarations, compareTrialBalances, booksContentOf, digestOf, fieldsThatDiffer, type ProvenPart } from './books-proof.js'
import { isImportedAsset } from './fixed-asset-register.js'
import { LIVE_ROWS, runsOutAt, withoutBeat } from './live-rows.js'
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

/** The sha256 of each file as it was READ BACK from its copy off this machine, never as it stands here. */
export interface CopiedOff { bundle: string; list: string }

export interface BooksOutPlan {
  store: { id: string; slug: string }
  home: { id: string; slug: string }
  /** Rows that go, by model. */
  rows: Record<string, number>
  shadow: { entries: number; vatRows: number }
  /** What stands in the way, all of it: empty, and only then, an execute writes. */
  refusals: { code: string; detail: string }[]
  proof?: { parts: ProvenPart[]; trialBalance: { years: number[]; differs: string[] }; declarations: { months: number; differs: string[] }; /** Where a part differs: which fields, in how many rows both hold. */ fields?: Record<string, Record<string, number>> }
  /** A run that stopped part way: what it had listed, and how much of it is left. */
  resumes?: { listedAt: string; listed: number; left: number }
  backup?: { date: string; completedAt: string }
}

export interface BooksOutReport extends BooksOutPlan {
  execute: boolean
  deleted: Record<string, number>
  left: number
  /** What is left, by model. */
  leftRows?: Record<string, number>
  /** Written by this run: the two files to copy off the machine, by path and sha256. */
  listed?: { bundle: { path: string; sha256: string }; list: { path: string; sha256: string } }
  /** Rows that were written after they were proven, while the run deleted: they stay, by model. */
  kept?: Record<string, number>
  /** Rows of the payroll that were still there when its key was next: the run stopped, and the key stays. By model. */
  keyHeld?: Record<string, number>
  /** The rows a person has to settle before the run can end, by model and id: written or added since they were proven. */
  settle?: Record<string, string[]>
  /** What stopped it and what to do now, a line each: models, counts and ids only. */
  words?: string[]
  /** The new home no longer holds what was proven, read again once the last row was gone. */
  homeChanged?: boolean
  /** The store's other rows: how many there were before, and by model those gone, those written meanwhile, and those a live shop writes by itself (`LIVE_ROWS`), which are no finding. */
  untouched?: { rows: number; missing: Record<string, number>; changed: Record<string, number>; live: Record<string, number> }
  audited?: boolean
}

/** What goes, by id, and what was proven of the new home. Written once, before the first row goes, and never after. */
interface Manifest {
  format: 'lgr-books-out/2'
  storeId: string
  homeId: string
  bundleSha256: string
  homeDigest: string
  listedAt: string
  ids: Record<string, string[]>
}

export const manifestPath = (bundlePath: string) => `${bundlePath}.books-out.json`

// ── The work folder and the sealed bundle ───────────────────────────────────────────────────────

/** Of the bytes themselves, as `sha256sum` prints it for a copy. */
const fileSha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

/** Where a store's sealed bundle goes when no path is given: a folder of this command alone, and never a name twice. */
export const defaultBundlePath = (slug: string) => join(tmpdir(), 'lgr-books-out', `${slug}-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}.sealed`)

/**
 * The folder of the bundle, made and WRITTEN to before anything else is done: the uploads of the pod this runs in are
 * read-only, and a run that finds that out later has spent the evening. For this user alone: a bundle is in the clear in it for a minute.
 */
export async function workFolder(bundlePath: string): Promise<string> {
  const dir = dirname(bundlePath)
  const probe = join(dir, `.lgr-books-out-${process.pid}-${Date.now()}`)
  const text = randomBytes(32).toString('hex')
  try {
    if (await mkdir(dir, { recursive: true, mode: 0o700 })) await chmod(dir, 0o700)
    await writeFile(probe, text, { flag: 'wx', mode: 0o600 })
    if (await readFile(probe, 'utf8') !== text) throw new Error('what was written does not read back')
    await rm(probe)
  } catch (e) {
    const why = e instanceof Error ? (e as NodeJS.ErrnoException).code ?? e.message : String(e)
    throw new BooksOutError('work_folder', `nothing can be written in ${dir} (${why}): name a bundle in a folder that can be`)
  }
  return dir
}

/** A full bundle of the store, verified, sealed to `recipient`, opened again with `identity`, and only then kept. */
export async function sealedStoreBundle(storeId: string, storeSlug: string, recipient: string, identity: string, outPath: string): Promise<{ documentCount: number; bytes: number; sha256: string }> {
  const workDir = await workFolder(outPath)
  await storeHere(storeId, storeSlug)
  const built = await buildBundle(storeId, { kind: 'full', date: new Date().toISOString().slice(0, 10), workDir, filenameSuffix: `books-out-${Date.now()}` })
  try {
    const clear = await readFile(built.absolutePath)
    if (fileSha(clear) !== built.sha256) throw new BooksOutError('bundle_unverified', 'the bundle does not read back as it was written')
    const sealed = sealBundle(clear, recipient)
    await writeFile(outPath, sealed, { mode: 0o600, flag: 'wx' })
    const verified = await verifyBundleInParts(await opened(outPath, identity))
    if (!verified.ok || verified.documentCount !== built.manifest.documentCount) {
      throw new BooksOutError('bundle_unverified', `the sealed bundle, opened again, is not the one that was built: ${verified.problems.slice(0, 2).join('; ')}`)
    }
    return { documentCount: verified.documentCount, bytes: sealed.length, sha256: fileSha(sealed) }
  } finally {
    await rm(built.absolutePath, { force: true })
  }
}

/** The sealed file in the clear, in memory only, and still compressed. The seal holds its sha256: a byte changed does not open. */
async function opened(sealedPath: string, identity: string): Promise<Buffer> {
  try {
    return unsealBundle(await readFile(sealedPath), identity)
  } catch (e) {
    throw new BooksOutError('bundle_does_not_open', `the sealed bundle does not open: ${e instanceof Error ? e.message : String(e)}`)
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
    ids[name] = (await model(name).find({ orgId: storeId, ...filterOf(name) }, { _id: 1 }).lean()).map((r: any) => String(r._id)).sort()
  }
  return ids
}

/** The sha256 of a file read in parts, or null when there is none. */
async function streamSha(path: string): Promise<string | null> {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  return hash.digest('hex')
}

/** Whether the new home has a backup that finished, that began once the last row of its books was written, and whose file is the recorded one. */
async function homeBackup(homeId: string): Promise<{ backup?: BooksOutPlan['backup']; refusal?: string }> {
  let last = 0
  for (const name of BOOKS_OUT_MODELS) {
    const row: any = await model(name).findOne({ orgId: homeId, ...filterOf(name) }, { updatedAt: 1 }).sort({ updatedAt: -1 }).lean()
    if (row?.updatedAt) last = Math.max(last, new Date(row.updatedAt).getTime())
  }
  const run: any = await BackupRun.findOne({ orgId: homeId, kind: 'full', status: 'completed', artifactPruned: { $ne: true } }).sort({ startedAt: -1 }).lean()
  if (!run?.completedAt || !run.sha256) return { refusal: 'it has no finished backup of its own' }
  if (new Date(run.startedAt).getTime() <= last) return { refusal: `its last finished backup (${run.date}) began before the last row of its books was written` }
  // ⚠ The record alone is no backup. The file is read again, as the bytes stand on the disk now.
  const path = join(bundleDir(homeId), String(run.filename))
  assertInsideBundleDir(homeId, path)
  const sha = await streamSha(path)
  if (sha !== run.sha256) return { refusal: `its last finished backup (${run.date}) is not to be relied on, its file is ${sha === null ? 'not there' : 'not the one it recorded'}: make a new one` }
  return { backup: { date: run.date, completedAt: new Date(run.completedAt).toISOString() } }
}

interface Listed { manifest: Manifest; sha256: string }

async function heldList(bundlePath: string | undefined): Promise<Listed | null> {
  if (!bundlePath) return null
  const text = await readFile(manifestPath(bundlePath), 'utf8').catch((e: any) => {
    if (e?.code === 'ENOENT') return null
    throw e
  })
  if (text === null) return null
  let manifest: Manifest | undefined
  try { manifest = JSON.parse(text) } catch { /* said below */ }
  if (!manifest?.ids || manifest.format !== 'lgr-books-out/2') throw new BooksOutError('list_unreadable', `the list beside the bundle (${manifestPath(bundlePath)}) is cut or of another release: put back the copy that was taken off this machine`)
  return { manifest, sha256: fileSha(text) }
}

/** The rows of the books' models in the bundle, each by its id and the digest of its line. */
type Bundled = Map<string, Map<string, string>>

interface Planned {
  plan: BooksOutPlan
  ids: Record<string, string[]>
  homeDigest: string
  bundleSha256?: string
  bundled?: Bundled
  list: Listed | null
  /** Rows of the list are gone already: a run that was cut, which goes on. */
  begun: boolean
}

/** Rows by model and id, for a person: an id says nothing of what a row holds. */
const byId = (rows: Record<string, string[]>) => Object.entries(rows).map(([name, ids]) => `${name} ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''}`).join('; ')

/**
 * What ends a run that has begun and met a row nobody proved. ⚠ Never a new bundle: it would be of a store half empty, and
 * nothing in it would be the same as the home. ⚠ Nor a write in the home before the end: it must hold what was proven.
 */
const wayOn = (store: string, home: string) => `the run has begun, so never a new bundle. Write down what the row says, take it out of ${store} by its id, and run the same command again with the same bundle and list. Only once that has ended, write it into ${home}. Or take the way back (docs/guides/books-split-rollout.md §8)`

/** Every guard, read-only, and everything that stands in the way at once. */
async function planned(request: BooksOutRequest): Promise<Planned> {
  // Before anything else: the list goes beside the bundle.
  if (request.bundlePath) await workFolder(request.bundlePath)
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
  const list = await heldList(request.bundlePath)
  if (list && (list.manifest.storeId !== storeId || list.manifest.homeId !== homeId)) throw new BooksOutError('other_run', 'the list beside this bundle is of another run: name the bundle and the orgs it was started with')
  const listed = Object.values(list?.manifest.ids ?? {}).flat()
  const now = new Set(Object.values(ids).flat())
  const begun = listed.some(id => !now.has(id))
  if (list && begun) {
    plan.resumes = { listedAt: list.manifest.listedAt, listed: listed.length, left: total }
    // The store has less than the home by now: what was proven is that the home holds what it held then, and still does.
    if (homeDigest !== list.manifest.homeDigest) refuse('home_changed', `${home.slug} does not hold what it held when the run began: import the same files into it again and make its backup, then go on with the same bundle and list`)
    const added = Object.entries(ids).filter(([name, of]) => { const was = new Set(list.manifest.ids[name] ?? []); return of.some(id => !was.has(id)) }).map(([name]) => name)
    if (added.length) refuse('rows_added', `${store.slug} got rows since the run began that nothing has proven (${added.join(', ')}): ${wayOn(store.slug, home.slug)}`)
  } else {
    const [parts, balances, declarations] = [compareBooks(await booksContentOf(storeId, storeId), homeContent), await compareTrialBalances(storeId, homeId), await compareDeclarations(storeId, homeId)]
    plan.proof = { parts, trialBalance: balances, declarations }
    if (!total) refuse('nothing_to_take', `${store.slug} holds no books`)
    if (parts.some(p => p.differs.length)) plan.proof.fields = await fieldsThatDiffer(storeId, homeId, parts)
    for (const p of parts) if (p.differs.length && !MAY_DIFFER.includes(p.part)) refuse('not_the_same', `${p.part}: ${p.differs.slice(0, 12).map(d => `${d.bucket} (${d.onlyStore} only in ${store.slug}, ${d.onlyHome} only in ${home.slug})`).join(', ')}${p.differs.length > 12 ? ` and ${p.differs.length - 12} more` : ''}`)
    if (balances.differs.length) refuse('trial_balance_differs', balances.differs.join(', '))
    if (declarations.differs.length) refuse('declarations_differ', declarations.differs.join(', '))
    for (const made of await personMade(storeId)) refuse('made_by_a_person', made)
    for (const row of unproven(ids, parts, plan.shadow)) refuse('unproven_rows', row)
  }
  for (const pointer of await pointedAt(storeId, now)) refuse('pointed_at', pointer)

  const { backup, refusal } = await homeBackup(homeId)
  if (backup) plan.backup = backup
  else refuse('home_has_no_backup', `${home.slug}: ${refusal}`)

  let bundleSha256: string | undefined
  let bundled: Bundled | undefined
  if (!request.bundlePath || !request.identity) refuse('no_bundle', `no sealed bundle of ${store.slug} was named with the key that opens it`)
  else {
    bundleSha256 = fileSha(await readFile(request.bundlePath))
    if (list && list.manifest.bundleSha256 !== bundleSha256) throw new BooksOutError('other_run', 'the bundle is not the one the run began with')
    bundled = await booksInBundle(await opened(request.bundlePath, request.identity), storeId, refuse)
    if (bundled) for (const [name, n] of Object.entries(await notAsBundled(storeId, ids, bundled))) refuse('bundle_stale', `${name}: ${n.length} row(s) that the bundle does not hold as they are now${begun ? ` (${byId({ [name]: n })}): ${wayOn(store.slug, home.slug)}` : ': take a new one'}`)
  }
  return { plan, ids, homeDigest, bundleSha256, bundled, list, begun }
}

/** Models with nothing to compare in the new home: `NOT_REBUILT` says what they are, and the key is each org's own. */
const NEVER_PROVEN = [KEY_MODEL, 'ProductGroupMap', 'PostingRule', 'Sequence']

/** The rows that would go and that no part of the proof has read: a row of a ledger nobody named, or of a model. */
function unproven(ids: Record<string, string[]>, parts: readonly ProvenPart[], shadow: BooksOutPlan['shadow']): string[] {
  const read: Record<string, number> = { JournalEntry: shadow.entries, VatRegisterEntry: shadow.vatRows }
  for (const { part, model: m } of PARTS) read[m.modelName] = (read[m.modelName] ?? 0) + parts.find(p => p.part === part)!.store
  return Object.entries(ids).filter(([name, list]) => !NEVER_PROVEN.includes(name) && list.length !== (read[name] ?? 0)).map(([name, list]) => `${name}: ${list.length} would go and ${read[name] ?? 0} were compared or known as trial postings`)
}

/** The bundle's rows of the books, once it is whole, full and this store's. */
async function booksInBundle(clear: Buffer, storeId: string, refuse: (code: string, detail: string) => void): Promise<Bundled | undefined> {
  const bundled: Bundled = new Map(BOOKS_OUT_MODELS.map(name => [name, new Map()]))
  const verified = await verifyBundleInParts(clear, (name, line) => { bundled.get(name)?.set(idOfLine(line), digest(line)) })
  if (!verified.ok || !verified.manifest) return void refuse('bundle_unverified', verified.problems.slice(0, 2).join('; '))
  if (verified.manifest.orgId !== storeId) return void refuse('bundle_of_another_org', `the bundle is of ${verified.manifest.orgSlug}`)
  if (verified.manifest.kind !== 'full') return void refuse('bundle_not_full', `the bundle is a ${verified.manifest.kind} one`)
  return bundled
}

const asBundled = (name: string, doc: any, bundled: Bundled) => bundled.get(name)?.get(JSON.stringify(doc._id)) === digest(JSON.stringify(bundledRow(name, doc)))

/** The rows of each model that are not in the bundle as they are now, by id, read raw. */
async function notAsBundled(storeId: string, ids: Record<string, string[]>, bundled: Bundled): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const [name, list] of Object.entries(ids)) {
    if (!list.length) continue
    for await (const doc of model(name).collection.find({ orgId: oid(storeId), ...filterOf(name) })) if (!asBundled(name, doc, bundled)) (out[name] ??= []).push(String(doc._id))
  }
  return out
}

export async function planBooksOut(request: BooksOutRequest): Promise<BooksOutPlan> {
  return (await planned(request)).plan
}

/** The rows of the payroll the store still holds, but for the key that opens them, by model. */
async function payrollLeft(storeId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const name of PERSONAL_DATA_MODELS) {
    const n = name === KEY_MODEL ? 0 : await model(name).countDocuments({ orgId: storeId })
    if (n) out[name] = n
  }
  return out
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────────

/** A row outside the books: a hash of its content, of that without its beat, and when the database lets it go (`live-rows.ts`). */
interface Other { hash: string; still?: string; goesAt?: number }

/** The store's rows outside its books. */
async function othersOf(storeId: string): Promise<Map<string, Other>> {
  const out = new Map<string, Other>()
  for (const [name, m] of Object.entries(mongoose.models)) {
    if (!m.schema.path('orgId') || BOOKS_NEVER_CLONED[name] || name === KEY_MODEL) continue
    const skip = ALSO_THE_BOOKS[name]
    for await (const doc of m.collection.find({ orgId: oid(storeId), ...(skip ? { $nor: [skip] } : {}) })) {
      const [rest, goesAt] = [withoutBeat(name, doc), runsOutAt(name, doc)]
      out.set(`${name} ${doc._id}`, { hash: digest(JSON.stringify(doc)), ...(rest ? { still: digest(JSON.stringify(rest)) } : {}), ...(goesAt === null ? {} : { goesAt }) })
    }
  }
  return out
}

/** What became of the store's other rows: nothing for one that is as it was. */
function sinceThen(before: ReadonlyMap<string, Other>, after: ReadonlyMap<string, Other>): NonNullable<BooksOutReport['untouched']> {
  const out = { rows: before.size, missing: {} as Record<string, number>, changed: {} as Record<string, number>, live: {} as Record<string, number> }
  for (const [key, was] of before) {
    const now = after.get(key)
    if (now?.hash === was.hash) continue
    const name = key.split(' ')[0]
    const itself = LIVE_ROWS[name] === 'comes_and_goes' || (now ? was.still !== undefined && now.still === was.still : was.goesAt !== undefined && was.goesAt <= Date.now())
    const into = itself ? out.live : now ? out.changed : out.missing
    into[name] = (into[name] ?? 0) + 1
  }
  return out
}

/** Counts by model, for a person. */
export const byModel = (rows: Record<string, number>) => Object.entries(rows).map(([name, n]) => `${name} ${n}`).join(', ')
const lengths = (rows: Record<string, string[]>): Record<string, number> => Object.fromEntries(Object.entries(rows).map(([name, list]) => [name, list.length]).filter(([, n]) => n))

/**
 * Takes the books out. `list` writes only the list of what goes, beside the bundle, once nothing stands in the way; an
 * execute asks for the checksums of the copies of both. `log` is told each step. Throws, having deleted nothing, when
 * anything stands in the way.
 */
export async function booksOut(request: BooksOutRequest & { execute: boolean; list?: boolean; copied?: CopiedOff; log?: (line: string) => void | Promise<void> }): Promise<BooksOutReport> {
  const { plan, ids, homeDigest, bundleSha256, bundled, list, begun } = await planned(request)
  const total = Object.values(ids).flat().length
  // Asked for the list while something stands in the way: the dry run, which says all of it.
  if (!request.execute && (!request.list || plan.refusals.length)) return { ...plan, execute: false, deleted: {}, left: total }
  if (plan.refusals.length) throw new BooksOutError(plan.refusals[0].code, plan.refusals.map(r => `${r.code}: ${r.detail}`).join('\n'))

  const storeId = plan.store.id
  const [bundlePath, listPath] = [request.bundlePath!, manifestPath(request.bundlePath!)]
  if (!request.execute) {
    // ⚠ Once a row is gone, the list is the only word of what there was: never written again.
    if (begun) throw new BooksOutError('already_begun', 'a run with this list has begun: go on with it')
    const text = JSON.stringify({ format: 'lgr-books-out/2', storeId, homeId: plan.home.id, bundleSha256: bundleSha256!, homeDigest, listedAt: new Date().toISOString(), ids } satisfies Manifest)
    await writeFile(listPath, text, { mode: 0o600 })
    return { ...plan, execute: false, deleted: {}, left: total, listed: { bundle: { path: bundlePath, sha256: bundleSha256! }, list: { path: listPath, sha256: fileSha(await readFile(listPath)) } } }
  }

  if (!list) throw new BooksOutError('no_list', 'there is no list of what goes beside the bundle: write it with --list, and copy both off this machine')
  if (request.copied?.bundle !== bundleSha256 || request.copied?.list !== list.sha256) {
    throw new BooksOutError('not_copied', 'the checksums given are not those of the bundle and its list: copy both off this machine, and give the checksums of the copies')
  }
  const { manifest } = list
  if (!begun && (manifest.homeDigest !== homeDigest || JSON.stringify(manifest.ids) !== JSON.stringify(ids))) {
    throw new BooksOutError('list_stale', 'the books are not what the list was written of: write it again with --list, and copy it off again')
  }

  const before = await othersOf(storeId)
  await request.log?.('proven: both are read once more before the first row goes')
  const written = await notAsBundled(storeId, ids, bundled!)
  const late = lengths(written)
  const nowIds = await idsOf(storeId)
  for (const name of BOOKS_OUT_MODELS) if (!late[name] && nowIds[name].length !== ids[name].length) late[name] = Math.abs(nowIds[name].length - ids[name].length)
  if (Object.keys(late).length) throw new BooksOutError('store_changed', `${plan.store.slug} was written while it was being compared (${byModel(late)}): ${begun ? `${byId(written)}: ${wayOn(plan.store.slug, plan.home.slug)}` : 'take a new bundle once nothing writes'}`)
  if (digestOf(await booksContentOf(plan.home.id, storeId)) !== homeDigest) throw new BooksOutError('home_changed', `${plan.home.slug} changed while it was being compared: nothing may write in it. Compare again`)

  const deleted: Record<string, number> = {}
  const kept: Record<string, string[]> = {}
  let keyHeld: Record<string, number> | undefined
  for (const name of BOOKS_OUT_MODELS) {
    if (!ids[name].length) continue
    if (name === KEY_MODEL) {
      // ⚠ Asked now, of the database, and never of what this run has kept: a person may have been added since.
      const sealed = await payrollLeft(storeId)
      if (Object.keys(sealed).length) {
        keyHeld = sealed
        await request.log?.(`${KEY_MODEL}: NOT taken, ${byModel(sealed)} of the payroll left: stopped here`)
        break
      }
    }
    let count = 0
    for (let i = 0; i < ids[name].length; i += 1000) {
      // Each row only as the bundle holds it: read again, and gone only in the version that was read.
      const batch = await model(name).collection.find({ orgId: oid(storeId), _id: { $in: ids[name].slice(i, i + 1000).map(oid) } }).toArray()
      const same = batch.filter(doc => asBundled(name, doc, bundled!))
      const versions = [...new Map(same.map(doc => [String(doc.updatedAt?.getTime?.()), doc.updatedAt ?? null])).values()]
      const gone = same.length ? (await model(name).deleteMany({ orgId: storeId, _id: { $in: same.map(doc => doc._id) }, updatedAt: { $in: versions } })).deletedCount : 0
      count += gone
      // Read again: a row that another run of this command took meanwhile was not kept.
      if (batch.length - gone) for (const row of await model(name).collection.find({ orgId: oid(storeId), _id: { $in: batch.map(doc => doc._id) } }, { projection: { _id: 1 } }).toArray()) (kept[name] ??= []).push(String(row._id))
    }
    deleted[name] = count
    await request.log?.(`${name}: ${count} deleted${kept[name] ? `, ${kept[name].length} KEPT: written since they were proven` : ''}`)
  }
  clearVaultCache(storeId)

  const leftIds = await idsOf(storeId)
  const left = Object.values(leftIds).flat().length
  const settle: Record<string, string[]> = {}
  for (const [name, now] of Object.entries(leftIds)) {
    const was = new Set(manifest.ids[name] ?? [])
    const rows = now.filter(id => !was.has(id) || kept[name]?.includes(id))
    if (rows.length) settle[name] = rows
  }
  const homeChanged = digestOf(await booksContentOf(plan.home.id, storeId)) !== homeDigest
  const report: BooksOutReport = {
    ...plan, execute: true, deleted, left, leftRows: lengths(leftIds), kept: lengths(kept), homeChanged, untouched: sinceThen(before, await othersOf(storeId)),
    ...(keyHeld ? { keyHeld } : {}), ...(Object.keys(settle).length ? { settle } : {}), words: [],
  }
  if (keyHeld) report.words!.push(`the key of the payroll was NOT taken, and the run stopped before it: ${byModel(keyHeld)} of the payroll left, which nothing else opens`)
  if (report.settle) report.words!.push(`written or added after they were proven, and KEPT: ${byId(settle)}`, wayOn(plan.store.slug, plan.home.slug))
  else if (left) report.words!.push('nothing that is left was written since it was proven: run the same command again with the same bundle and list')
  if (left) return report

  // One entry of a run, however often it is run: the trail itself says whether it is there.
  const fields = { module: 'accounting', entityType: 'accounting_import', action: 'delete' } as const
  if (await AuditLog.exists({ orgId: storeId, ...fields, timestamp: { $gte: new Date(manifest.listedAt) } })) return report
  // ⚠ Counts by model only: never a name, a document or an amount.
  const entry = await recordAuditEntry({
    orgId: storeId, actor: systemActor('books-out'), via: 'scripts/books-out.ts', ...fields, entityId: storeId,
    entityName: `the company's books and payroll taken out: ${plan.home.slug} keeps them`,
    changes: Object.entries(manifest.ids).filter(([, l]) => l.length).map(([field, l]) => ({ field, oldValue: l.length, newValue: 0 })),
  })
  report.audited = !!entry
  return report
}
