#!/usr/bin/env bun
/**
 * #1365: book an issued document's stock again as its lines say, for documents edited before an edit did so itself.
 * The same service an edit runs (`services/biz/document/document-stock.ts`), with the document as it stands both before
 * and after: each movement the document booked itself is booked again in place under its own number, a warehouse it names
 * no more gets its movement reverted, a new one gets a movement booked.
 *
 *   bun scripts/follow-document-stock.ts --org <slug> --numbers INV-1,BILL-2,…
 *       the dry run: per document, what would change, article by article (its code, the quantity before and after).
 *   bun scripts/follow-document-stock.ts --org <slug> --numbers … --execute
 *       writes. Each movement's audit row names the person whose edit of the document it carries out: the last one who
 *       updated the document (its audit log), else who made it.
 *
 * A document whose stock does not follow (a draft, a voided one, one made from notes or a till sale, one of the
 * PlusMinus import, one that booked nothing) is named and left alone. Idempotent: a second run changes nothing. Writes
 * only on the org's home (FR-20, P0b-6); connects without building indexes (#546).
 */
import { connectDB, disconnectDB } from '../packages/db/src/connection.js'
import { AuditLog, Invoice, Org, Product } from '../packages/db/src/models/index.js'
import { initServiceContext, getRepos } from '../packages/services/src/context.js'
import { followDocumentStock, stockFollowSteps } from '../packages/services/src/biz/document/document-stock.js'
import { assertScriptHome } from './lib/home-guard.js'

const SCRIPT = 'scripts/follow-document-stock.ts'
const FLAGS = new Set(['org', 'numbers', 'execute'])

const argv = process.argv.slice(2)
const args: Record<string, string | boolean> = {}
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue
  const next = argv[i + 1]
  if (next && !next.startsWith('--')) { args[argv[i].slice(2)] = next; i++ } else args[argv[i].slice(2)] = true
}
const slug = typeof args.org === 'string' ? args.org : ''
const numbers = typeof args.numbers === 'string' ? args.numbers.split(',').map(n => n.trim()).filter(Boolean) : []
const execute = args.execute === true
const unknown = Object.keys(args).filter(k => !FLAGS.has(k))
if (!slug || !numbers.length || unknown.length || typeof args.execute === 'string') {
  console.error(`Usage: bun ${SCRIPT} --org <slug> --numbers <n1,n2,…> [--execute]${unknown.length ? ` (unknown: --${unknown.join(', --')})` : ''}`)
  process.exit(2)
}

await connectDB({ readOnly: true })
let failed = false
try {
  const org = await Org.findOne({ slug }, { _id: 1 }).lean().exec()
  if (!org) throw new Error(`No org ${slug}`)
  const orgId = String(org._id)
  if (execute) await assertScriptHome(orgId, slug)
  const { createMongoRepositories } = await import('../packages/dal-mongo/src/index.js')
  initServiceContext(await createMongoRepositories({ backend: 'mongo' }))
  const r = getRepos()

  for (const number of numbers) {
    const found = await Invoice.findOne({ orgId, invoiceNumber: number }, { _id: 1, createdBy: 1 }).lean().exec()
    if (!found) {
      console.log(`${number}: not found`)
      failed = true
      continue
    }
    const doc = await r.invoices.findOne({ id: String(found._id), orgId })
    if (!doc) continue
    const steps = await stockFollowSteps(orgId, doc, doc)
    if (!steps) {
      console.log(`${number}: its stock does not follow its lines (${doc.status}); left alone`)
      continue
    }
    if (!Array.isArray(steps)) {
      console.log(`${number}: its lines would not book (${steps.refusal.code}): ${steps.refusal.message}`)
      failed = true
      continue
    }
    if (!steps.length) {
      console.log(`${number}: its stock already says what it says`)
      continue
    }
    const ids = [...new Set(steps.flatMap(s => [...Object.keys(s.was), ...Object.keys(s.now)]))]
    const sku = new Map((await Product.find({ orgId, _id: { $in: ids } }, { sku: 1 }).lean().exec()).map(p => [String(p._id), String(p.sku ?? p._id)]))
    for (const s of steps) {
      const articles = [...new Set([...Object.keys(s.was), ...Object.keys(s.now)])]
        .filter(id => (s.was[id] ?? 0) !== (s.now[id] ?? 0))
        .map(id => `${sku.get(id) ?? id} ${s.was[id] ?? 0} → ${s.now[id] ?? 0}`)
      console.log(`${number}: ${s.action} ${s.movementNumber ?? '(new movement)'}: ${articles.join('; ')}`)
    }
    if (!execute) continue
    const lastEdit = await AuditLog.findOne({ orgId, entityType: 'invoice', entityId: { $in: [found._id, String(found._id)] }, action: 'update' }, { userId: 1 }).sort({ _id: -1 }).lean().exec()
    const userId = String(lastEdit?.userId ?? found.createdBy)
    const done = await followDocumentStock(orgId, doc, doc, userId)
    console.log(`${number}: written: ${JSON.stringify(done)}`)
  }
  if (!execute) console.log('Dry run: nothing written. Add --execute to write.')
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  failed = true
} finally {
  await disconnectDB()
}
process.exit(failed ? 1 : 0)
