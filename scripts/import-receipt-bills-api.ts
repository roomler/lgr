/**
 * #1321: the purchases of the PAST as bills. A store's PlusMinus goods receipts (`stokrazp_<N>.json`, pulled by
 * `pull-plusminus-api`) of the months before the org came to LGR, each as a RECEIVED BILL from its supplier: its
 * articles, quantities and prices (the cost). It goes through the import's own analyse and commit, with
 * `options.history`, so:
 *
 *   - no stock moves (the stock levels already are what the store counted), and no product is repriced;
 *   - the bill is numbered `<bill prefix>H-<receipt number>` (BILLH-3000015104): the history series, which no live
 *     counter reads, never the bill series the staff use now;
 *   - a receipt that is no purchase stays out and is listed: a correction (`КОРЕКЦИЯ`), a move between the org's own
 *     stores (`--own-stores`), one with no partner, one that only restates prices, one with returns only.
 *
 * The supplier is matched by the ЕИК of its entry in PlusMinus's directory (`partners.json` in the folder, or
 * `--partners`): by name alone, a name two contacts share matches none. A supplier LGR does not know is created by the
 * commit (run `import-contacts-api.ts` on the folder first, so it is created with all it holds). A line's article is matched by its exact name; one that matches none stays a line
 * of text. A receipt states no VAT: the bill charges 20 %.
 *
 * Usage:
 *   bun run scripts/import-receipt-bills-api.ts --dir <dir> --org regal-pz --before 2026-07-21            # analyse only
 *   bun run scripts/import-receipt-bills-api.ts --dir <dir> --org regal-pz --before 2026-07-21 --execute  # write
 *
 * Options:
 *   --dir <dir>          (required) folder with stokrazp_<number>.json (WSL UNC ok)
 *   --org <slug>         org slug (required)
 *   --before <day>       (required) the org's first day in LGR: a receipt dated on or after it is refused
 *   --api <url>          API base (default: https://lgrai.app)
 *   --own-stores <re>    partners that are the org's own stores (default: РЕГАЛ, or a name starting СКЛАД)
 *   --only <nums>        comma-separated receipt numbers
 *   --partners <file>    PlusMinus's partner directory (default: <dir>/partners.json; without one, by name only)
 *   --execute            commit (the default only analyses)
 *
 * Credentials (env): LGR_TOKEN, or LGR_USERNAME + LGR_PASSWORD.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertTokenOrg } from './lib/token-org.js'
import { OWN_STORES, plusminusReceiptToBillExtraction, receiptNotAPurchase, type PartnerEntry } from '../packages/services/src/biz/doc-import/history.js'
import type { PlusMinusDocument } from '../packages/services/src/biz/doc-import/map-plusminus-invoice.js'

function parseArgs(argv: string[]) {
  const o: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) { o[a.slice(2)] = next; i++ } else { o[a.slice(2)] = true }
  }
  return o
}
const args = parseArgs(process.argv.slice(2))
const dir = args.dir as string
const orgSlug = args.org as string
const before = typeof args.before === 'string' ? args.before : ''
const api = ((args.api as string) || 'https://lgrai.app').replace(/\/$/, '')
const ownStores = typeof args['own-stores'] === 'string' ? new RegExp(args['own-stores'] as string, 'i') : OWN_STORES
const only = args.only ? new Set(String(args.only).split(',').map(s => s.trim())) : null
const execute = !!args.execute
const partnersFile = typeof args.partners === 'string' ? args.partners : join(dir || '.', 'partners.json')

if (!dir || !orgSlug) { console.error('Required: --dir <dir with stokrazp_*.json> --org <slug>. See the header.'); process.exit(2) }
if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) { console.error("Required: --before YYYY-MM-DD, the org's first day in LGR."); process.exit(2) }

let TOKEN = process.env.LGR_TOKEN || ''
let ORG_ID = ''

async function http(method: string, path: string, body?: any): Promise<any> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }
  let payload: any
  if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body) }
  const res = await fetch(`${api}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(120_000) })
  const json: any = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(json).slice(0, 300)}`)
  return json
}
const org = (path: string) => `/api/org/${ORG_ID}${path}`

async function login(): Promise<any> {
  if (TOKEN) {
    const me = await http('GET', '/api/auth/me')
    assertTokenOrg(me, orgSlug)
    ORG_ID = me.user?.orgId || me.orgId
    return me
  }
  const username = process.env.LGR_USERNAME
  const password = process.env.LGR_PASSWORD
  if (!username || !password) { console.error('Set LGR_TOKEN, or LGR_USERNAME + LGR_PASSWORD.'); process.exit(2) }
  const res = await http('POST', '/api/auth/login', { orgSlug, username, password })
  TOKEN = res.token
  ORG_ID = res.org?.id || res.user?.orgId
  return await http('GET', '/api/auth/me')
}

async function pollTask(taskId: string, maxMs = 10 * 60_000): Promise<any> {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    const t = await http('GET', org(`/doc-import/task/${taskId}`))
    if (t.status === 'completed') return t.result
    if (t.status === 'failed') throw new Error(`task ${taskId} failed: ${t.error}`)
    await Bun.sleep(700)
  }
  throw new Error(`task ${taskId} timed out`)
}

const dayOf = (v: unknown) => { const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(v ?? '')); return m ? `${m[1]}-${m[2]}-${m[3]}` : '' }

async function main() {
  const files = readdirSync(dir)
    .map(f => /^stokrazp_(\d+)\.json$/i.exec(f))
    .filter((m): m is RegExpExecArray => !!m && (!only || only.has(m[1])))
    .map(m => ({ num: m[1], doc: JSON.parse(readFileSync(join(dir, m[0]), 'utf8')) as PlusMinusDocument }))
    .sort((a, b) => a.num.localeCompare(b.num))
  console.log(`Receipts → bills of the past (#1321) | ${dir}`)
  console.log(`Org: ${orgSlug} | before ${before} | ${execute ? 'ANALYSE + COMMIT' : 'ANALYSE ONLY'} | receipts: ${files.length}`)

  const me = await login()
  const o = me.org || {}
  const addr = (o.addresses || [])[0] || {}
  const buyer = {
    name: o.name || orgSlug,
    eik: String(o.taxNumber || o.vatNumber || '').replace(/\D/g, ''),
    vatNumber: o.vatNumber as string | undefined,
    address: addr.street as string | undefined,
    city: addr.city as string | undefined,
  }
  if (!buyer.eik) { console.error("The org's own ЕИК is not in /auth/me: the direction cannot resolve to incoming."); process.exit(1) }

  const directory: Record<string, PartnerEntry> = existsSync(partnersFile) ? JSON.parse(readFileSync(partnersFile, 'utf8')) : {}
  console.log(`Partner directory: ${Object.keys(directory).length ? `${Object.keys(directory).length} entries` : 'none: suppliers are matched by name only'}`)

  const left: Record<string, string[]> = {}
  const rows: Array<{ num: string; mapped: any; net: number; supplier: string; problems: string[]; warnings: string[] }> = []
  for (const f of files) {
    const day = dayOf(f.doc.header?.docDate)
    const why = !day || day >= before ? `dated ${day || '?'}, not before ${before}` : receiptNotAPurchase(f.doc, ownStores)
    if (why) { (left[why] ??= []).push(f.num); continue }
    const extraction = plusminusReceiptToBillExtraction(f.doc, buyer, 20, directory[String(f.doc.header?.partner ?? '')])
    let doc: any
    try {
      const job = await http('POST', org('/doc-import/analyze'), {
        target: 'bill',
        items: [{ fileId: `plusminus:stokrazp:${f.num}`, filename: `stokrazp_${f.num}.json`, text: '', draft: { extraction, validation: { status: 'valid', checks: [] }, model: 'direct', engine: 'plusminus-api' } }],
        options: { createMissingContact: execute },
      })
      doc = (await pollTask(job.taskId))?.results?.[0]
    } catch (e: any) { rows.push({ num: f.num, mapped: null, net: 0, supplier: '', problems: [String(e?.message || e)], warnings: [] }); continue }
    const problems: string[] = []
    const warnings: string[] = doc?.diagnostics?.warnings || []
    if (!doc || doc.error) problems.push(doc?.error || 'analyse returned nothing')
    else {
      if (doc.direction !== 'incoming') problems.push(`direction=${doc.direction}`)
      if (doc.duplicate) problems.push(`already in LGR: ${doc.duplicate.number}`)
      if (String(doc.mapped?.reference) !== f.num) problems.push(`reference ${doc.mapped?.reference} is not ${f.num}`)
      const newSupplier = !doc.mapped?.contactId && !!doc.mapped?.newContact
      if (!doc.mapped?.contactId && !(execute ? newSupplier : !!doc.diagnostics?.contactSuggestion || newSupplier)) problems.push('no supplier: choose one in LGR')
    }
    const unmatched = (doc?.mapped?.lines || []).filter((l: any) => !l.productId).length
    if (unmatched) warnings.push(`${unmatched} line(s) match no article (they stay text)`)
    rows.push({ num: f.num, mapped: doc?.mapped, net: Number(doc?.mapped?.subtotal ?? 0), supplier: String(doc?.mapped?.contactName || extraction.supplier.name), problems, warnings })
  }

  console.log('\n─── Not purchases (left out) ───')
  for (const [why, nums] of Object.entries(left)) console.log(`  ${String(nums.length).padStart(4)}  ${why}${nums.length <= 12 ? `: ${nums.join(', ')}` : ''}`)
  console.log('\n─── Bills ───')
  for (const r of rows) console.log(`  ${r.problems.length ? '✗ ' : 'OK'} ${r.num} ${r.supplier.slice(0, 36).padEnd(38)} ${String((r.mapped?.lines || []).length).padStart(3)} lines  net ${r.net.toFixed(2)}${r.problems.length ? '   ⚠ ' + r.problems.join('; ') : ''}${r.warnings.length ? '   (' + r.warnings.join('; ') + ')' : ''}`)
  const eligible = rows.filter(r => !r.problems.length)
  const net = eligible.reduce((s, r) => s + r.net, 0)
  console.log(`Eligible: ${eligible.length}/${rows.length}, net ${net.toFixed(2)} | left out: ${Object.values(left).reduce((s, n) => s + n.length, 0)}`)
  if (!execute || !eligible.length) { if (!execute) console.log('\nAnalyse-only run. Read it, then the same line with --execute.'); return }

  const mvBefore = (await http('GET', org('/warehouse/movement?page=0&size=1'))).total ?? 0
  let ok = 0
  for (let i = 0; i < eligible.length; i += 50) {
    const batch = eligible.slice(i, i + 50)
    const job = await http('POST', org('/doc-import/commit'), {
      target: 'bill',
      items: batch.map(r => ({ fileId: `plusminus:stokrazp:${r.num}`, mapped: r.mapped, options: { convert: true, adjustStock: false, history: true } })),
    })
    const results: any[] = (await pollTask(job.taskId))?.results || []
    results.forEach((res, j) => {
      const done = res?.ok && res?.issuedNumber
      if (done) ok++
      console.log(`  ${done ? '✓' : '✗'} ${batch[j].num} → ${done ? res.issuedNumber : (res?.ok ? `${res.number}, still a DRAFT: ${res.error || ''}` : res?.error)}`)
    })
  }
  const mvAfter = (await http('GET', org('/warehouse/movement?page=0&size=1'))).total ?? 0
  console.log(`Received: ${ok}/${eligible.length} | stock movements ${mvBefore} → ${mvAfter} (must not move)`)
  if (mvAfter !== mvBefore) { console.log('⚠ STOCK MOVEMENTS CHANGED during the run: someone else booked, or a bill moved stock. Look before going on.'); process.exitCode = 1 }
  if (ok < eligible.length) process.exitCode = 1
}

await main()
