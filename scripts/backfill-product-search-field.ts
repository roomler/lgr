/**
 * FR-30.11: fill `Product.searchLower` (the lowered mirrors joined, `db/plugins/search-field.ts`) where it is
 * missing or no longer what the mirrors say. The plugin keeps it on every write from now on; this is for the articles
 * written before it, and for any a raw driver write left behind. Until it has run, the search still finds them: an
 * article without the field is read by its mirrors.
 *
 * An optional or `fromStart` part added after its source already held values has no mirror on those articles (the tariff code,
 * searched since 2026-12-08: its codes were stored while it was display only). The field is computed from the
 * mirrors, so it does not look stale there. The run first gives each such article its part's mirror, from the source
 * (`OPTIONAL_SOURCES`), where the mirror is missing or differs, then fills the field. A dry run writes neither, so its
 * `stale` does not yet count the articles the mirrors would change: `mirrors` does.
 *
 * Idempotent: a second run writes nothing. The value is computed by the database from the stored mirrors, so run
 * `scripts/backfill-search-lowercase.ts` first where the five mirrors themselves may be missing.
 *
 * Usage:
 *   bun run scripts/backfill-product-search-field.ts                       # dry run: how many would be written
 *   bun run scripts/backfill-product-search-field.ts --execute             # write
 *   bun run scripts/backfill-product-search-field.ts --execute --org <slug>
 */
import { connectDB, disconnectDB, mongoose } from '../packages/db/src/connection.js'
import { keepHomeOrgs } from './lib/home-guard.js'
import { Org, Product } from '../packages/db/src/models/index.js'
import { refreshSearchField, staleSearchField, type SearchFieldConfig } from '../packages/db/src/plugins/search-field.js'

const args = process.argv.slice(2)
const execute = args.includes('--execute')
const orgSlug = args.includes('--org') ? args[args.indexOf('--org') + 1] : null

/** What `product.model.ts` declares as the joined field. */
export const PRODUCT_SEARCH_FIELD: SearchFieldConfig = {
  field: 'searchLower',
  // No category since 2026-12-08 (owner): typed text never finds an article by it (migration 0028).
  parts: ['nameLower', 'skuLower', 'barcodeLower', 'descriptionLower'],
  // The article's code (2026-12-07) and its tariff code (2026-12-08, matched from its start), each appended only when
  // the article has one: an article without them is not stale.
  optional: ['codeLower'],
  fromStart: ['tariffCodeLower'],
}

/** Each optional and `fromStart` part's mirror and its source, as `product.model.ts` maps them (`loweredFieldsPlugin`). */
export const OPTIONAL_SOURCES: Record<string, string> = { codeLower: 'code', tariffCodeLower: 'tariffCode' }

/** Articles per write. */
const BATCH = 1000

/** The mirror of a source, as the plugin writes it: trimmed (the schema trims both) and lowered for Cyrillic. */
const mirrorOf = (v: unknown): string | null => (typeof v === 'string' ? v.trim().toLocaleLowerCase('bg') : null)

/**
 * The org's optional-part mirrors that are missing or differ from their source, set (or, for a source that is gone,
 * removed); the count. Each write names the source's value as it was read, so an article saved meanwhile keeps what its
 * own write gave it. A raw write: the field is filled after it, from the mirrors, by `refreshSearchField`.
 */
async function fillOptionalMirrors(orgId: unknown, opts: { execute: boolean }): Promise<number> {
  const org = typeof orgId === 'string' ? new mongoose.Types.ObjectId(orgId) : orgId
  let count = 0
  for (const [mirror, source] of Object.entries(OPTIONAL_SOURCES)) {
    const rows = await Product.collection
      .find({ orgId: org, $or: [{ [source]: { $type: 'string' } }, { [mirror]: { $type: 'string' } }] } as any, { projection: { [source]: 1, [mirror]: 1 } })
      .toArray()
    const ops: any[] = []
    for (const r of rows as any[]) {
      const want = mirrorOf(r[source])
      const has = typeof r[mirror] === 'string' ? r[mirror] : null
      if (want === has) continue
      ops.push({
        updateOne: {
          filter: { _id: r._id, orgId: org, [source]: r[source] === undefined ? { $exists: false } : r[source] },
          update: want === null ? { $unset: { [mirror]: '' } } : { $set: { [mirror]: want } },
        },
      })
    }
    count += ops.length
    if (opts.execute) for (let i = 0; i < ops.length; i += BATCH) await Product.collection.bulkWrite(ops.slice(i, i + BATCH), { ordered: false })
  }
  return count
}

/** Per org, the mirrors filled, and the articles whose field is missing or stale; written with `execute`. Exported for the test. */
export async function backfillProductSearchField(orgIds: unknown[], opts: { execute: boolean }): Promise<{ mirrors: number; stale: number; written: number }> {
  let mirrors = 0
  let stale = 0
  let written = 0
  for (const orgId of orgIds) {
    mirrors += await fillOptionalMirrors(orgId, opts)
    stale += await Product.countDocuments(staleSearchField(PRODUCT_SEARCH_FIELD, { orgId }) as any).exec()
    if (opts.execute) written += await refreshSearchField(Product, PRODUCT_SEARCH_FIELD, { orgId })
  }
  return { mirrors, stale, written }
}

async function main() {
  // Documents only: building indexes is the app's (scripts/lib/require-indexes.ts).
  await connectDB({ readOnly: true })
  console.log(`Mode: ${execute ? 'EXECUTE' : 'DRY-RUN'}`)
  const orgs = await keepHomeOrgs(await Org.find(orgSlug ? { slug: orgSlug } : {}).lean() as any[], { named: !!orgSlug })
  console.log(`Orgs: ${orgs.length}`)
  let mirrors = 0
  let stale = 0
  let written = 0
  for (const org of orgs) {
    const r = await backfillProductSearchField([org._id], { execute })
    if (r.mirrors || r.stale || r.written) console.log(`  [${org.slug}] mirrors=${r.mirrors} stale=${r.stale}${execute ? ` written=${r.written}` : ''}`)
    mirrors += r.mirrors
    stale += r.stale
    written += r.written
  }
  console.log(`\nTotal: mirrors=${mirrors} stale=${stale}${execute ? ` written=${written}` : ''}`)
  if (!execute) console.log('DRY-RUN: nothing written. Re-run with --execute to apply.')
  await disconnectDB()
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
