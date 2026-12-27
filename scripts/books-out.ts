#!/usr/bin/env bun
/**
 * #1718: takes a company's books and payroll out of one store of a split, once a home that is no store holds the same,
 * so that the store can move to its own server. Every guard, and what stays: `books-out.service.ts`. Sys-admin only, on
 * global. The steps around it: `docs/guides/books-split-rollout.md` §8.
 *
 *   bun scripts/books-out.ts bundle --org <store> --id <store id> --recipient <lgrseal1:…> --identity <key file> [--out <path>]
 *       a FULL backup bundle of the store, verified, sealed, and opened again with the key before it says so. Never
 *       written over an older one. Prints its path and its size.
 *
 *   bun scripts/books-out.ts out --org <store> --id <store id> --home <new home> [--bundle <path> --identity <key file>] [--execute]
 *       without --execute: what would go, by model; whether the new home holds the same, by content; and everything
 *       that stands in the way. Writes nothing.
 *       with --execute: the same again, then deletes by id. Needs the bundle, and that nothing stands in the way. A run
 *       that was cut short is run again with the same bundle, and goes on.
 *
 * Run it while nothing imports into either org. The payroll is opened in memory to be compared, so PERSONAL_DATA_KEK
 * must be the app's. Prints counts, months and model names only.
 *
 * Exit: 0 done, or a dry run with nothing in the way; 1 refused or failed; 2 an org is homed on another node; 3 rows are left.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { connectDB, disconnectDB } from '../packages/db/src/connection.js'
import { assertScriptHome } from './lib/home-guard.js'
import { MAY_DIFFER } from '../packages/services/src/biz/accounting-books/books-proof.js'
import { BooksOutError, NOT_REBUILT, booksOut, defaultBundlePath, sealedStoreBundle } from '../packages/services/src/biz/accounting-books/books-out.service.js'

const argv = process.argv.slice(2)
const command = argv[0]
const KNOWN = ['org', 'id', 'home', 'bundle', 'identity', 'recipient', 'out', 'execute']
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
const required = (name: string, hint: string) => value(name) ?? fail(`--${name} ${hint}`)

async function main(): Promise<number> {
  if (command !== 'bundle' && command !== 'out') fail('usage: bun scripts/books-out.ts bundle|out --org <store> --id <store id> … (see the header)')
  for (const a of argv.slice(1)) if (a.startsWith('--') && !KNOWN.includes(a.slice(2))) fail(`Unknown option: ${a}`)
  const slug = required('org', '<slug of the store>')
  const id = required('id', '<its id>')
  if (!/^[0-9a-f]{24}$/.test(id)) fail('--id: not an org id')
  const identityFile = value('identity')
  const identity = identityFile ? (await readFile(identityFile, 'utf8')).trim() : undefined
  // Documents only: building indexes is the app's (scripts/lib/require-indexes.ts).
  await connectDB({ readOnly: true })
  await assertScriptHome(id, slug)

  if (command === 'bundle') {
    const path = resolve(value('out') ?? defaultBundlePath(id, slug))
    await mkdir(dirname(path), { recursive: true })
    const made = await sealedStoreBundle(id, slug, required('recipient', '<the public key to seal to>'), identity ?? fail('--identity <file of the private key>: the bundle is opened again before it counts'), path)
    console.log(`bundle: ${path}\ndocuments: ${made.documentCount}; ${made.bytes} bytes sealed\nsealed, opened again and verified`)
    return 0
  }

  const execute = argv.includes('--execute')
  const report = await booksOut({ storeSlug: slug, storeId: id, homeSlug: required('home', '<slug of the new home>'), bundlePath: value('bundle'), identity, execute, log: line => console.error(line) })
  console.log(`${report.store.slug} (${report.store.id}), kept by ${report.home.slug}${execute ? '' : '   DRY RUN: nothing was written or deleted'}`)
  for (const [name, n] of Object.entries(report.rows)) console.log(`  ${name}: ${n}${execute ? `, deleted ${report.deleted[name] ?? 0}` : ''}${NOT_REBUILT[name] ? `   not in the new home: ${NOT_REBUILT[name]}` : ''}`)
  if (report.shadow.entries || report.shadow.vatRows) console.log(`  of them ${report.shadow.entries} entries and ${report.shadow.vatRows} register rows not in the new home: ${NOT_REBUILT.shadow}`)
  if (report.resumes) console.log(`a run of ${report.resumes.startedAt} stopped part way: it listed ${report.resumes.listed} rows, ${report.resumes.left} were left`)
  if (report.proof) {
    for (const p of report.proof.parts) console.log(`  ${p.part}: ${p.store} here, ${p.home} there: ${p.differs.length ? `DIFFERS in ${p.differs.length}` : 'the same'}${p.differs.length && MAY_DIFFER.includes(p.part) ? ' (stops nothing: what an entry books on is proven with the entry)' : ''}`)
    if (report.proof.fields) console.log(`  entries that both hold and that differ, by field: ${Object.entries(report.proof.fields).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`)
    const { trialBalance: t, declarations: d } = report.proof
    console.log(`  trial balance ${t.years.join(', ') || 'of no year'}: ${t.differs.length ? 'DIFFERS' : 'the same'}\n  declarations of ${d.months} payroll months: ${d.differs.length ? 'DIFFER' : 'the same'}`)
  }
  if (report.backup) console.log(`the new home's backup: ${report.backup.date}, finished ${report.backup.completedAt}`)
  if (!execute) {
    for (const r of report.refusals) console.log(`IN THE WAY ${r.code}: ${r.detail}`)
    console.log(report.refusals.length ? 'An execute would refuse.' : 'Nothing stands in the way.')
    return report.refusals.length ? 1 : 0
  }
  const { rows, missing, changed } = report.untouched!
  console.log(`everything else of the store: ${rows} rows before, ${missing} of them missing now${changed.length ? `, written meanwhile in ${changed.join(', ')}` : ', none changed'}`)
  console.log(`left of the books: ${report.left}`)
  if (report.audited === false) console.log('⚠ the audit entry was NOT written: run the same command again')
  return report.left || missing ? 3 : report.audited === false ? 1 : 0
}

main()
  .then(async code => {
    await disconnectDB()
    process.exit(code)
  })
  .catch(async e => {
    console.error(e instanceof BooksOutError ? `Refused (${e.code}), nothing was deleted:\n${e.message}` : `unexpected: ${e instanceof Error ? e.stack ?? e.message : String(e)}\nRun it again with the same bundle: it says what is left.`)
    await disconnectDB().catch(() => undefined)
    process.exit(e instanceof BooksOutError && e.code === 'home_elsewhere' ? 2 : 1)
  })
