import { describe, it, expect } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AT_A_RESTART, BESIDE, CONTRACT, MIGRATIONS, RELEASED } from 'migrations/registry'

/**
 * B51 (`docs/architecture/updates-without-a-gap.md`, "The database across the handover"): every migration step is of
 * one of three kinds, each a list in `packages/migrations/src/registry.ts`, and a new step is put on one when it is
 * written:
 * - `CONTRACT`: it removes what the version before reads; held until the version is settled;
 * - `BESIDE`: marked as safe beside the version before; run by an API that stands by beside it, and once more, bounded
 *   by what was written since, as that API begins to serve;
 * - `AT_A_RESTART`: any other; never run in a handover: one that waits makes the update a restart at the quiet gate.
 *
 * A step on no list would be read as the third kind by the standby's run, but nobody would have decided it: so it
 * fails here, and so does one on two lists or a list that names a step the registry does not have.
 */

const LISTS = { CONTRACT, BESIDE, AT_A_RESTART } as const

/** What is wrong with the lists, against the steps released. Empty: each step is on exactly one. */
function kindProblems(released: string[], lists: Record<string, ReadonlySet<string>>): string[] {
  const problems: string[] = []
  for (const id of released) {
    const on = Object.entries(lists).filter(([, ids]) => ids.has(id)).map(([name]) => name)
    if (on.length === 0) problems.push(`${id} is on no list: put it on CONTRACT, BESIDE or AT_A_RESTART (registry.ts)`)
    if (on.length > 1) problems.push(`${id} is on ${on.join(' and ')}: a step is of one kind`)
  }
  const known = new Set(released)
  for (const [name, ids] of Object.entries(lists)) {
    for (const id of ids) if (!known.has(id)) problems.push(`${name} names ${id}, which is not a released step`)
  }
  return problems
}

/**
 * Whether a migration's file reads the bound of its run again from its context: `ctx.since` or `ctx.sinceFilter(…)`,
 * or either destructured from the context (`up({ db, since })`, `const { sinceFilter } = ctx`). Comments are left out
 * first, and the word alone is not enough: "since" in a description or a log line reads nothing.
 */
function readsSince(text: string): boolean {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
  if (/\bctx\??\.since(Filter)?\b/.test(code)) return true
  const names = String.raw`[^{}]*\bsince(?:Filter)?\b[^{}]*`
  return new RegExp(String.raw`\bup\s*\(\s*\{${names}\}`).test(code) ||
    new RegExp(String.raw`\{${names}\}\s*=\s*ctx\b`).test(code)
}

describe('B51: every migration step is of one kind', () => {
  it('each released step is on exactly one of CONTRACT, BESIDE and AT_A_RESTART, and no list names another', () => {
    expect(kindProblems(RELEASED.map(m => m.id), LISTS)).toEqual([])
  })

  it('the check fails a step on no list, one on two lists, and a list that names a step that is not there', () => {
    const ids = ['0001-a', '0002-b', '0003-c']
    expect(kindProblems(ids, { CONTRACT: new Set(['0001-a']), BESIDE: new Set(), AT_A_RESTART: new Set(['0002-b']) }))
      .toEqual(['0003-c is on no list: put it on CONTRACT, BESIDE or AT_A_RESTART (registry.ts)'])
    expect(kindProblems(ids, { CONTRACT: new Set(['0001-a']), BESIDE: new Set(['0002-b']), AT_A_RESTART: new Set(['0002-b', '0003-c']) }))
      .toEqual(['0002-b is on BESIDE and AT_A_RESTART: a step is of one kind'])
    expect(kindProblems(ids, { CONTRACT: new Set(['0001-a', '0009-gone']), BESIDE: new Set(), AT_A_RESTART: new Set(['0002-b', '0003-c']) }))
      .toEqual(['CONTRACT names 0009-gone, which is not a released step'])
  })

  it('the registry marks each step of BESIDE and of CONTRACT, and no other', () => {
    for (const m of MIGRATIONS) {
      expect({ id: m.id, beside: !!m.beside }).toEqual({ id: m.id, beside: BESIDE.has(m.id) })
      expect({ id: m.id, contract: !!m.contract }).toEqual({ id: m.id, contract: CONTRACT.has(m.id) })
    }
  })

  /**
   * A marked step's run again is bounded by what was written since its last run (`MigrationContext.since`): one that
   * never reads it would scan its whole collection in the handover's hold. Its file says so by reading `since`.
   */
  it('a step marked BESIDE reads ctx.since, which bounds its run again', () => {
    const dir = join(import.meta.dir, '../../../migrations/src/migrations')
    for (const id of BESIDE) {
      const file = join(dir, `${id}.ts`)
      expect({ id, file: existsSync(file) }).toEqual({ id, file: true })
      expect({ id, readsSince: readsSince(readFileSync(file, 'utf8')) }).toEqual({ id, readsSince: true })
    }
  })

  it('reading `since` is reading it from the context, never the word', () => {
    const step = (body: string) => `export const m: Migration = {\n  id: '0099-x', description: 'filled since the start',\n  ${body}\n}`
    expect(readsSince(step('async up(ctx) { await ctx.db.collection(C).updateMany({ ...(ctx.since ? { updatedAt: { $gte: ctx.since } } : {}) }, U) }'))).toBe(true)
    expect(readsSince(step('async up(ctx) { await ctx.db.collection(C).updateMany({ ...ctx.sinceFilter?.() }, U) }'))).toBe(true)
    expect(readsSince(step('async up({ db, since }) { await db.collection(C).updateMany(since ? { updatedAt: { $gte: since } } : {}, U) }'))).toBe(true)
    expect(readsSince(step('async up(ctx) { const { db, sinceFilter } = ctx; await db.collection(C).updateMany({ ...sinceFilter?.() }, U) }'))).toBe(true)
    // The word, in a description, a log line or a comment, reads nothing.
    expect(readsSince(step('async up(ctx) { ctx.log(\'nothing since\'); await ctx.db.collection(C).updateMany({}, U) }'))).toBe(false)
    expect(readsSince(step('async up(ctx) {\n    // bounded by ctx.since one day\n    /* { since } = ctx */ await ctx.db.collection(C).updateMany({}, U) }'))).toBe(false)
    expect(readsSince(step('async up(ctx) { const since = new Date(0); await ctx.db.collection(C).updateMany({ updatedAt: { $gte: since } }, U) }'))).toBe(false)
  })
})
