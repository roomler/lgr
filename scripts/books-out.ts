#!/usr/bin/env bun
/**
 * #1718: takes a company's books and payroll out of one store of a split, once a home that is no store holds the same,
 * so that the store can move to its own server. Every guard, and what stays: `books-out.service.ts`. Sys-admin only, on
 * global. The steps around it: `docs/guides/books-split-rollout.md` §8.
 *
 *   bun scripts/books-out.ts bundle --org <store> --id <store id> --recipient <lgrseal1:…> --identity <key file> [--out <path>]
 *       a FULL backup bundle of the store, sealed, opened again with the key and verified before it says so. Never
 *       written over an older one. Prints its path, its size and the first 8 characters of its sha256.
 *       Its folder is this command's WORK FOLDER, and everything it writes is in it: written to and read back before
 *       anything else is done. Without --out it is a folder of its own under the system's temporary one: the uploads are
 *       read-only in the ops pod.
 *
 *   bun scripts/books-out.ts out --org <store> --id <store id> --home <new home> [--bundle <path> --identity <key file>]
 *       a dry run: what would go, by model; whether the new home holds the same, by content; and everything that stands
 *       in the way. Writes nothing in the database.
 *   … --list
 *       the same, and when nothing stands in the way, the list of what goes, by id, beside the bundle. COPY BOTH OFF THIS
 *       MACHINE: a pod's folder goes with the pod, and a run that was cut cannot go on without them. Prints the first 8
 *       characters of the sha256 of each, to compare a copy by: the whole of it is only in the file that was copied.
 *   … --execute --copied-bundle <sha256 of the copy> --copied-list <sha256 of the copy>
 *       everything asked again, then deletes by the ids of the list. A run that was cut short is run again with the same
 *       bundle, list and checksums, and goes on. The payroll's key goes only once no row of the payroll is left. Once the
 *       first row is gone, never a new bundle: what stopped the run says what to do.
 *
 * Run it while nothing imports into either org. The payroll is opened in memory to be compared, so PERSONAL_DATA_KEK
 * must be the app's. Prints counts, months and model names only.
 *
 * Exit: 0 done, or a dry run with nothing in the way; 1 refused or failed; 2 an org is homed on another node; 3 rows are left, or the new home changed meanwhile.
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { connectDB, disconnectDB } from '../packages/db/src/connection.js'
import { createMongoRepositories } from '../packages/dal-mongo/src/index.js'
import { initServiceContext } from '../packages/services/src/context.js'
import { assertScriptHome } from './lib/home-guard.js'
import { MAY_DIFFER, WORDING } from '../packages/services/src/biz/accounting-books/books-proof.js'
import { BooksOutError, NOT_REBUILT, booksOut, byModel, defaultBundlePath, sealedStoreBundle, workFolder } from '../packages/services/src/biz/accounting-books/books-out.service.js'

const argv = process.argv.slice(2)
const command = argv[0]
const KNOWN = ['org', 'id', 'home', 'bundle', 'identity', 'recipient', 'out', 'list', 'execute', 'copied-bundle', 'copied-list']
function fail(message: string): never {
  console.error(message)
  process.exit(1)
}
function value(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  const v = i === -1 ? undefined : argv[i + 1]
  if (i !== -1 && (!v || v.startsWith('--'))) fail(`--${name} needs a value`)
  return v
}
/** Enough to compare a copy by, never enough to give back: that one is taken from the copy. */
const first8 = (sha256: string) => `${sha256.slice(0, 8)}… (the first 8 of 64: take the whole of it from the copy)`
const required = (name: string, hint: string) => value(name) ?? fail(`--${name} ${hint}`)

async function main(): Promise<number> {
  if (command !== 'bundle' && command !== 'out') fail('usage: bun scripts/books-out.ts bundle|out --org <store> --id <store id> … (see the header)')
  for (const a of argv.slice(1)) if (a.startsWith('--') && !KNOWN.includes(a.slice(2))) fail(`Unknown option: ${a}`)
  const slug = required('org', '<slug of the store>')
  const id = required('id', '<its id>')
  if (!/^[0-9a-f]{24}$/.test(id)) fail('--id: not an org id')
  const execute = argv.includes('--execute')
  const list = argv.includes('--list')
  if (execute && list) fail('--list writes the list, --execute goes by it: one at a time')
  const copied = { bundle: value('copied-bundle') ?? '', list: value('copied-list') ?? '' }
  const bundlePath = command === 'bundle' ? resolve(value('out') ?? defaultBundlePath(slug)) : value('bundle') && resolve(value('bundle')!)
  if ((execute || list) && !bundlePath) fail('--bundle <the path the bundle command printed>')
  // First of all: a folder that cannot be written is said now, and not once the evening is half over.
  if (bundlePath) await workFolder(bundlePath)
  const identityFile = value('identity')
  const identity = identityFile ? (await readFile(identityFile, 'utf8')).trim() : undefined
  // Documents only: building indexes is the app's (scripts/lib/require-indexes.ts).
  await connectDB({ readOnly: true })
  // The trial balance reads the openings through the repositories.
  initServiceContext(await createMongoRepositories({ backend: 'mongo' }))
  await assertScriptHome(id, slug)

  if (command === 'bundle') {
    const made = await sealedStoreBundle(id, slug, required('recipient', '<the public key to seal to>'), identity ?? fail('--identity <file of the private key>: the bundle is opened again before it counts'), bundlePath!)
    console.log(`bundle: ${bundlePath}\nsha256: ${first8(made.sha256)}\ndocuments: ${made.documentCount}; ${made.bytes} bytes sealed\nsealed, opened again and verified`)
    return 0
  }

  const report = await booksOut({ storeSlug: slug, storeId: id, homeSlug: required('home', '<slug of the new home>'), bundlePath, identity, execute, list, copied, log: line => console.error(line) })
  console.log(`${report.store.slug} (${report.store.id}), kept by ${report.home.slug}${execute ? '' : '   DRY RUN: nothing was deleted'}`)
  for (const [name, n] of Object.entries(report.rows)) console.log(`  ${name}: ${n}${execute ? `, deleted ${report.deleted[name] ?? 0}` : ''}${NOT_REBUILT[name] ? `   not in the new home: ${NOT_REBUILT[name]}` : ''}`)
  if (report.shadow.entries || report.shadow.vatRows) console.log(`  of them ${report.shadow.entries} entries and ${report.shadow.vatRows} register rows not in the new home: ${NOT_REBUILT.shadow}`)
  if (report.resumes) console.log(`a run with the list of ${report.resumes.listedAt} stopped part way: it listed ${report.resumes.listed} rows, ${report.resumes.left} were left`)
  if (report.proof) {
    for (const p of report.proof.parts) console.log(`  ${p.part}: ${p.store} here, ${p.home} there: ${p.differs.length ? `DIFFERS in ${p.differs.length}` : 'the same'}${p.differs.length && MAY_DIFFER.includes(p.part) ? ' (stops nothing: what an entry books on is proven with the entry)' : ''}`)
    for (const p of report.proof.parts) if (p.wording) console.log(`  ${p.wording} ${p.part} differ only in a unit's wording (${WORDING.join(', ')}): counted, stops nothing`)
    for (const [part, fields] of Object.entries(report.proof.fields ?? {})) console.log(`  ${part} that both hold and that differ, by field: ${Object.entries(fields).map(([k, n]) => `${k} ${n}`).join(', ') || 'none of their own (what they name differs)'}`)
    const { trialBalance: t, declarations: d } = report.proof
    console.log(`  trial balance ${t.years.join(', ') || 'of no year'}: ${t.differs.length ? 'DIFFERS' : 'the same'}\n  declarations of ${d.months} payroll months: ${d.differs.length ? 'DIFFER' : 'the same'}`)
  }
  if (report.backup) console.log(`the new home's backup: ${report.backup.date}, finished ${report.backup.completedAt}`)
  if (!execute) {
    for (const r of report.refusals) console.log(`IN THE WAY ${r.code}: ${r.detail}`)
    console.log(report.refusals.length ? 'An execute would refuse.' : 'Nothing stands in the way.')
    if (report.listed) {
      for (const [what, { path, sha256 }] of Object.entries(report.listed)) console.log(`${what}: ${path}\n  sha256 ${first8(sha256)}`)
      console.log('Copy both off this machine now, and give the checksums of the copies to --execute.')
    }
    return report.refusals.length ? 1 : 0
  }
  const { rows, missing, changed, live } = report.untouched!
  const gone = Object.values(missing).reduce((n, x) => n + x, 0)
  console.log(`everything else of the store: ${rows} rows before, ${gone} of them missing now${gone ? ` (${byModel(missing)})` : ''}${byModel(changed) ? `, written meanwhile: ${byModel(changed)}` : ', none changed'}`)
  if (byModel(live)) console.log(`  written by the live shop itself (${byModel(live)}): counted, no finding`)
  console.log(`left of the books: ${report.left}${report.left ? ` (${byModel(report.leftRows!)})` : ''}`)
  for (const line of report.words!) console.log(`⚠ ${line}`)
  if (report.homeChanged) console.log(`⚠ ${report.home.slug} no longer holds what was proven, read again after the last row was gone: import the same files into it again, make its backup, and run this again`)
  if (report.audited === false) console.log('⚠ the audit entry was NOT written: run the same command again')
  return report.left || gone || report.homeChanged ? 3 : report.audited === false ? 1 : 0
}

main()
  .then(async code => {
    await disconnectDB()
    process.exit(code)
  })
  .catch(async e => {
    console.error(e instanceof BooksOutError ? `Refused (${e.code}), this run deleted nothing:\n${e.message}` : `unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}\nRun it again as a dry run with the same bundle: it says what is left.`)
    await disconnectDB().catch(() => undefined)
    process.exit(e instanceof BooksOutError && e.code === 'home_elsewhere' ? 2 : 1)
  })
