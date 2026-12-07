/**
 * One-off: give an org's articles their codes from the previous system (`Product.code`), read from a PlusMinus stock
 * snapshot (`storeAvailability_*.json`, the `pull-plusminus-api` output: `{ "<object>": { "<GROUP>:<name>": {…} } }`).
 * Only the `СТОКИ:` entries carry a `code`.
 *
 * Each entry is matched to the org's article by NAME, as `compare-stock-api.ts` matches them (`lib/product-code-match.ts`
 * holds the rules): the folded name, then, for what is left on both sides, the looser key. LGR's name keeps PlusMinus's
 * leading article number, and nothing strips it. A name several articles carry that the spelling does not tell apart,
 * and an article several entries name, are ambiguous and never written.
 *
 * A code is written with the mirror the search reads (`codeLower`): a `bulkWrite` runs none of the mirrors' hooks, and
 * the model's own `bulkWrite` then refreshes the search field. Each write names the org, the article and the code it
 * read, so an article whose code somebody saved meanwhile keeps theirs, and a second run writes nothing. No audit-log
 * rows (the one-off price scripts write none either): `--out` is the record, with each article's code before and after.
 * Only active articles are matched unless `--include-inactive`.
 *
 * Usage (dry run unless --execute):
 *   bun run scripts/import-product-codes.ts --org <slug> --snapshot <storeAvailability_*.json>
 *   bun run scripts/import-product-codes.ts --org <slug> --snapshot <file> --out <report.json>
 *   bun run scripts/import-product-codes.ts --org <slug> --snapshot <file> --execute --out <report.json>
 *
 * Options:
 *   --org <slug>          (required) the org
 *   --snapshot <path>     (required) the snapshot JSON
 *   --execute             write (default: count only)
 *   --overwrite           replace a DIFFERENT code an article already holds (default: keep it, and count it)
 *   --include-inactive    match deactivated articles too (default: active ones only)
 *   --out <path>          a JSON report: the counts, what is (or would be) written, what is kept, the ambiguous and
 *                         unmatched entries
 *   --batch <n>           articles per bulkWrite (default 1000)
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { connectDB, disconnectDB } from '../packages/db/src/connection.js'
import { Org, Product } from '../packages/db/src/models/index.js'
import { assertScriptHome } from './lib/home-guard.js'
import { matchProductCodes, snapshotCodeEntries, type CodeMatchPlan, type CodeWrite } from './lib/product-code-match.js'

export interface ImportProductCodesOptions {
  /** Write. Without it the run only counts (a dry run). */
  execute?: boolean
  /** Replace a different code an article already holds. */
  overwrite?: boolean
  /** Match deactivated articles too. */
  includeInactive?: boolean
  /** Articles per `bulkWrite`. */
  batchSize?: number
}

export interface MatchedProduct {
  _id: unknown
  sku?: string
  name?: string
  code?: string | null
  isActive?: boolean
}

export interface ImportProductCodesResult {
  plan: CodeMatchPlan<MatchedProduct>
  /** The articles the snapshot was matched against. */
  products: number
  /** Deactivated articles left out of the match (0 with `includeInactive`). */
  inactiveLeftOut: number
  /** Articles written (with `execute`). Fewer than `plan.writes` means a code was saved meanwhile: run again. */
  written: number
}

/** The code's mirror, as `loweredFieldsPlugin` writes it. */
const lowered = (code: string) => code.toLocaleLowerCase('bg')

/** Match a parsed snapshot to the org's articles, and with `execute` write the codes. One org per run. */
export async function importProductCodes(orgId: string, snapshot: unknown, opts: ImportProductCodesOptions = {}): Promise<ImportProductCodesResult> {
  const batchSize = Math.max(1, opts.batchSize ?? 1000)
  const entries = snapshotCodeEntries(snapshot)
  const scope: Record<string, unknown> = { orgId, ...(opts.includeInactive ? {} : { isActive: { $ne: false } }) }
  const products = (await Product.find(scope as any, { sku: 1, name: 1, code: 1, isActive: 1 }).lean().exec()) as unknown as MatchedProduct[]
  const inactiveLeftOut = opts.includeInactive ? 0 : await Product.countDocuments({ orgId, isActive: false } as any).exec()
  const plan = matchProductCodes(entries, products, { overwrite: opts.overwrite === true })

  let written = 0
  if (opts.execute) {
    for (let i = 0; i < plan.writes.length; i += batchSize) {
      // The filter holds the article to the code that was read: one somebody saved meanwhile is theirs.
      const ops = plan.writes.slice(i, i + batchSize).map((w) => ({
        updateOne: {
          filter: { _id: w.product._id, orgId, code: w.from },
          update: { $set: { code: w.to, codeLower: lowered(w.to) } },
        },
      }))
      const r = await Product.bulkWrite(ops as any, { ordered: false })
      written += r.modifiedCount ?? 0
    }
  }
  return { plan, products: products.length, inactiveLeftOut, written }
}

/** What `--out` holds: the counts and the lists, by article id and SKU, with the names to review them by. */
export function importReport(res: ImportProductCodesResult, meta: Record<string, unknown>) {
  const article = (p: MatchedProduct) => ({ productId: String(p._id), sku: p.sku ?? '', name: p.name ?? '' })
  const change = (w: CodeWrite<MatchedProduct>) => ({ ...article(w.product), from: w.from, to: w.to })
  return {
    ...meta,
    products: res.products,
    inactiveLeftOut: res.inactiveLeftOut,
    counts: res.plan.counts,
    written: res.written,
    writes: res.plan.writes.map(change),
    kept: res.plan.kept.map(change),
    ambiguous: res.plan.ambiguous.map((a) => ({
      reason: a.reason,
      pass: a.pass,
      entries: a.entries.map((e) => ({ key: e.key, code: e.code })),
      products: a.products.map(article),
    })),
    unmatched: res.plan.unmatched.map((e) => ({ key: e.key, code: e.code })),
    refused: res.plan.refused.map((e) => ({ key: e.key, code: e.code, why: e.invalid })),
  }
}

const KNOWN = new Set(['org', 'snapshot', 'execute', 'overwrite', 'include-inactive', 'out', 'batch'])

function parseArgs(argv: string[]) {
  const o: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) { o[a.slice(2)] = next; i++ } else { o[a.slice(2)] = true }
  }
  return o
}

const line = (label: string, value: string | number) => console.log(`  ${label.padEnd(28)}: ${value}`)

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  const unknown = Object.keys(args).filter((k) => !KNOWN.has(k))
  if (unknown.length) { console.error(`Unknown option(s): ${unknown.map((k) => `--${k}`).join(', ')}. See the header for the options.`); return 2 }
  const orgSlug = typeof args.org === 'string' ? args.org : ''
  const snapshotPath = typeof args.snapshot === 'string' ? args.snapshot : ''
  if (!orgSlug || !snapshotPath) { console.error('Required: --org <slug> and --snapshot <storeAvailability_*.json>. See the header for the options.'); return 2 }
  if (args.out === true) { console.error('--out needs a path.'); return 2 }
  const outPath = typeof args.out === 'string' ? args.out : ''
  const execute = args.execute === true
  const overwrite = args.overwrite === true
  const includeInactive = args['include-inactive'] === true
  const batchSize = Math.max(1, Number(args.batch) || 1000)

  let snapshot: unknown
  try {
    snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  } catch (e: any) {
    console.error(`Cannot read the snapshot: ${e?.message ?? e}`)
    return 2
  }

  const started = Date.now()
  // Documents only: building indexes is the app's (scripts/lib/require-indexes.ts).
  await connectDB({ readOnly: true })
  let code = 0
  try {
    const org: any = await Org.findOne({ slug: orgSlug }).lean()
    if (!org) throw new Error(`org "${orgSlug}" not found`)
    await assertScriptHome(org._id, orgSlug)

    console.log(`Product codes | org ${orgSlug} | ${execute ? 'EXECUTE' : 'DRY RUN'}${overwrite ? ' | --overwrite' : ''} | snapshot ${basename(snapshotPath)}`)
    const res = await importProductCodes(String(org._id), snapshot, { execute, overwrite, includeInactive, batchSize })
    const c = res.plan.counts
    line('snapshot entries', `${c.entries}  (with a code: ${c.withCode})`)
    line('articles matched against', `${res.products}${includeInactive ? '' : `  (deactivated left out: ${res.inactiveLeftOut})`}`)
    line('matched', c.matched)
    line('  already equal', c.alreadyEqual)
    line('  would set', c.toSet)
    line('  would change', `${c.toChange}${overwrite ? '' : '  (kept: no --overwrite)'}`)
    line('ambiguous (never written)', c.ambiguous)
    line('unmatched', c.unmatched)
    if (c.refused) line('refused codes', `${c.refused}  (not text, too long, or two codes for one entry)`)
    if (execute) {
      const planned = res.plan.writes.length
      line('modified', `${res.written}${res.written === planned ? '' : `  ⚠ ${planned} planned: a code was saved meanwhile, run again`}`)
    }
    if (outPath) {
      const report = importReport(res, { org: orgSlug, snapshot: basename(snapshotPath), execute, overwrite, includeInactive, at: new Date().toISOString() })
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
      line('report', outPath)
    }
    if (!execute) console.log('Dry run: nothing was written. Add --execute to write.')
    console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)} s.`)
  } catch (e: any) {
    console.error(`Failed: ${e?.message ?? e}`)
    code = 1
  } finally {
    await disconnectDB()
  }
  return code
}

if (import.meta.main) process.exit(await main())
