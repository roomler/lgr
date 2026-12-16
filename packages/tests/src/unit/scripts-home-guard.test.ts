import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Scripts refuse to write for an org homed elsewhere (FR-20.4, plan step P0b-6).
 *
 * The rule is about the DATABASE, not about spotting every kind of write: a script that opens the
 * database in-process (and so writes through models, raw collections or services) checks the home
 * first, through `scripts/lib/home-guard.ts` or `db/home/home` directly. A script that talks to the
 * API over HTTP is already behind the route gate and is not scanned. A script that only reads is
 * listed below with its reason. A field check that runs only inside a throwaway test cloud, and there
 * writes for an org homed on its master only what the cloud itself writes for such an org, is listed
 * with its reason and its fence: it must call the fence before it opens the database.
 */

const SCRIPTS = join(import.meta.dir, '..', '..', '..', '..', 'scripts')

/** Opens the database itself. */
const OPENS_DB = /connectDB\(|mongoose\.connect\(|MongoClient|from '(?:\.\.\/)*(?:packages\/db\/src\/|db\/)connection|require\('\.\/src\/models'\)/

/** Checks the home: the shared helper, or the home module itself (scripts that run from a pod path). */
const GUARDED = /assertScriptHome\(|keepHomeOrgs\(|tenantHomeScope\(|assertAllOrgsHome\(|assertHomeIsHere\(|isHomeHere\(/

const READ_ONLY: Record<string, string> = {
  'preview-daily-digest.ts': 'renders a digest to an HTML file: no send, no claim',
  'data-scan.ts': 'reads every collection for production orgs\' ids and slugs (FR-20.113): writes nothing',
  'gen-replication-meta.ts': 'loads the models to read their replicate() decisions (FR-20.62): connects to nothing',
  'cash-register-preflight.ts': 'reports what FR-21\'s copy (0008) would meet, and its parity over the copies (FR-21.21): writes nothing',
  'cash-register-field-check.ts': 'FR-21 §8.4\'s check around a release: counts, SUPTO 18.1–18.5, the digest and the journal, written nowhere',
  'count-issue-leftovers.ts': 'FR-29.12: counts documents issued with a draft movement and drafts with a booked one, through the native driver: writes nothing',
  'report-unposted.ts': 'FR-29.18: lists the issued documents, payments, movements and till sessions with no journal entry, through the native driver: writes nothing',
  'compare-sales-register.ts': 'FR-25 R3\'s gate: a books org\'s filed sales rows against the rows derived from its branches\' documents, counts only: writes nothing',
  'compare-books-shadow.ts': 'FR-25 R3, slice 5: a store\'s months, the books against the shadow ledger, counts only: writes nothing',
  'pair-purchases.ts': 'FR-25 R4, slice 1: a filed month\'s purchase register against LGR\'s bills, counts only, no --execute: writes nothing',
  'pair-purchase-receipts.ts': 'FR-25 R4, slice 2: a filed month\'s purchase register against the stores\' goods receipts, counts only, no --execute: writes nothing',
  'index-usage.ts':'FR-30.5: reads `$indexStats` and the index sizes, counters only: writes nothing',
}

/**
 * Runs only in a throwaway test cloud, which its fence (a call that refuses anywhere else) checks before the database is
 * opened. A home check would stop it: the orgs it asks about are homed on their masters by design.
 */
const THROWAWAY_CLOUD_ONLY: Record<string, { fence: string; why: string }> = {
  'tenant-node-client.ts': {
    fence: 'fenceRefusal',
    why: 'FR-20 criterion 38 (#1262): writes a person and the join on org b\'s own node invitation through acceptNodeInvite, as the cloud does for an org homed on its master, and no membership; refused unless a test build names its run\'s test keys in the global role, on its own loopback address',
  },
}

/** Where the first call of `name` is (not its declaration, not a comment line), or -1. */
function firstCall(src: string, name: string): number {
  for (const m of src.matchAll(new RegExp(`\\b${name}\\(`, 'g'))) {
    const line = src.slice(src.lastIndexOf('\n', m.index!) + 1, m.index!)
    const trimmed = line.trimStart()
    if (/\bfunction\s+$/.test(line) || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    return m.index!
  }
  return -1
}

/** Why a throwaway-cloud script does not fence itself before it opens the database, or null. */
function fenceProblem(src: string, fence: string): string | null {
  const fenced = firstCall(src, fence)
  const opened = firstCall(src, 'connectDB')
  if (fenced < 0) return `never calls ${fence}`
  if (opened >= 0 && opened < fenced) return `opens the database before it calls ${fence}`
  return null
}

const sources = () =>
  readdirSync(SCRIPTS, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.ts'))
    .map(e => ({ name: e.name, src: readFileSync(join(SCRIPTS, e.name), 'utf8') }))

describe('scripts check the home before they write', () => {
  it('the scan sees the scripts directory', () => {
    // Guards against a wrong path making the real check vacuous.
    expect(sources().filter(s => OPENS_DB.test(s.src)).length).toBeGreaterThan(20)
  })

  it('every script that opens the database is guarded or listed as read-only', () => {
    const unguarded = sources()
      .filter(s => OPENS_DB.test(s.src) && !GUARDED.test(s.src) && !READ_ONLY[s.name] && !THROWAWAY_CLOUD_ONLY[s.name])
      .map(s => s.name)
    expect(unguarded).toEqual([])
  })

  it('a throwaway-cloud script exists, opens the database, and calls its fence before it does', () => {
    const byName = new Map(sources().map(s => [s.name, s.src]))
    for (const [name, { fence, why }] of Object.entries(THROWAWAY_CLOUD_ONLY)) {
      expect({ name, exists: byName.has(name) }).toEqual({ name, exists: true })
      const src = byName.get(name)!
      expect({ name, opens: OPENS_DB.test(src), problem: fenceProblem(src, fence) }).toEqual({ name, opens: true, problem: null })
      expect(why.length).toBeGreaterThan(40)
    }
  })

  it('the fence check flags a script that opens the database first, or never fences (positive control)', () => {
    const fence = 'export function fenceRefusal(base: string) { return null }\n'
    expect(fenceProblem(`${fence}const f = fenceRefusal(base)\nif (f) stop(f)\nawait connectDB({ readOnly: true })`, 'fenceRefusal')).toBeNull()
    expect(fenceProblem(`${fence}await connectDB({ readOnly: true })\nconst f = fenceRefusal(base)`, 'fenceRefusal')).toBe('opens the database before it calls fenceRefusal')
    expect(fenceProblem(`${fence}// fenceRefusal(base) first\nawait connectDB({ readOnly: true })`, 'fenceRefusal')).toBe('never calls fenceRefusal')
  })

  it('a read-only exemption is still a script that exists and opens the database', () => {
    const byName = new Map(sources().map(s => [s.name, s.src]))
    for (const name of Object.keys(READ_ONLY)) {
      expect(byName.has(name)).toBe(true)
      expect(OPENS_DB.test(byName.get(name)!)).toBe(true)
    }
  })

  it('the detector flags an unguarded writer and accepts a guarded one (positive control)', () => {
    const writer = "import { connectDB } from '../packages/db/src/connection.js'\nawait connectDB()\nawait Product.updateMany({}, { $set: { x: 1 } })"
    expect(OPENS_DB.test(writer) && !GUARDED.test(writer)).toBe(true)
    const guarded = writer + '\nawait assertScriptHome(org._id)'
    expect(GUARDED.test(guarded)).toBe(true)
    expect(OPENS_DB.test("const { DocFile } = require('./src/models')")).toBe(true)
  })

  it('no script reads the `organizations` collection, which does not exist (the Org model is `orgs`)', () => {
    const bad = sources().filter(s => /collection\(\s*['"]organizations['"]/.test(s.src)).map(s => s.name)
    expect(bad).toEqual([])
  })
})
