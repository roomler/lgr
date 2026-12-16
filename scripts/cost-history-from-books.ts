/**
 * #1321: cost an org's sales of the PAST (its history import) from its books, the accountant's cost of goods.
 * What it does and why: `services/biz/doc-import/history-books-cost.ts`.
 *
 *   bun run scripts/cost-history-from-books.ts --org <slug> --before <first day in LGR>             # report only
 *   bun run scripts/cost-history-from-books.ts --org <slug> --before <first day in LGR> --execute   # write
 *
 * Run it in the scripts pod (`deploy/lgr-ops`), after a history import and once the books hold its months. It writes
 * only each line's `unitCost`; run again, it writes the same.
 */
import { connectDB, disconnectDB, mongoose } from '../packages/db/src/connection.js'
import { assertScriptHome } from './lib/home-guard.js'
import { costHistoryFromBooks } from '../packages/services/src/biz/doc-import/history-books-cost.js'

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined }
const ORG = arg('org')
const BEFORE = arg('before') ?? ''
const EXECUTE = process.argv.includes('--execute')

async function main() {
  if (!ORG || !/^\d{4}-\d{2}-\d{2}$/.test(BEFORE)) {
    console.error('Usage: bun run scripts/cost-history-from-books.ts --org <slug> --before YYYY-MM-DD [--execute]')
    process.exit(2)
  }
  await connectDB({ readOnly: true })
  const org: any = await mongoose.connection.db!.collection('orgs').findOne({ slug: ORG })
  if (!org) throw new Error(`org "${ORG}" not found`)
  await assertScriptHome(org._id, ORG)
  // The org's first day in LGR, at its midnight (Sofia: UTC+2 in winter, +3 in summer; a day's documents are dated
  // at its local midnight, so the day before ends by 22:00Z at the latest).
  const before = new Date(`${BEFORE}T00:00:00+03:00`)
  console.log(`org ${ORG} (${org._id}) | documents before ${BEFORE} | ${EXECUTE ? 'EXECUTE' : 'REPORT ONLY'}`)
  const r = await costHistoryFromBooks(String(org._id), before, { execute: EXECUTE })
  const pct = (cost: number, net: number) => (net ? `${((1 - cost / net) * 100).toFixed(1)}%` : '-')
  for (const [m, x] of Object.entries(r.months).sort()) {
    console.log(`${m}: ${x.docs} docs (${x.byOwnEntry} by their own entry, ${x.byMonthRatio} at the month's ratio) | net ${x.net.toFixed(2)}`
      + ` | margin before ${pct(x.costBefore, x.net)}, after ${pct(x.costAfter, x.net)} | books ${x.booksRatio === null ? '-' : pct(x.booksRatio, 1)}`)
  }
  console.log(`${EXECUTE ? 'Written' : 'Would write'}: ${r.changedLines} line(s) of ${r.changedDocs} document(s)`)
  if (r.noCost.length) console.log(`No cost from the books for ${r.noCost.length}: ${r.noCost.slice(0, 20).join(', ')}`)
  await disconnectDB()
}

await main()
