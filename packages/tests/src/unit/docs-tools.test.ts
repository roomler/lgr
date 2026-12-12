import { describe, it, expect } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * The two tools a session asks instead of reading a long page whole (`docs/tools/`), named in `CLAUDE.md`:
 * `docs-find.cjs` finds the section that answers a question, `code-graph.cjs` says who imports what.
 *
 * Both are plain scripts with nothing to install. They run here under Bun, as CI has no Node.
 */
const ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const tool = (name: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [join(ROOT, 'docs', 'tools', name), '--root', ROOT, ...args], { cwd: ROOT, encoding: 'utf8' })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}
const cases = (file: string) =>
  readFileSync(join(ROOT, 'docs', 'tools', file), 'utf8')
    .split(/\r?\n/)
    .filter(l => l.trim() && !l.startsWith('#'))

describe('docs-find: the section that answers a question', () => {
  it('passes its own checks', () => {
    const r = tool('docs-find.cjs', '--selftest')
    expect(r.out).toContain('docs-find selftest: ok')
    expect(r.code).toBe(0)
  })

  // A case names the doc and the heading that answer its question. When a heading is renamed or a section moves, the
  // bench prints `GONE` with the line and leaves the case out of its count. One renamed heading must not stop a pull
  // request that never heard of these files, so the limit is a fifth of a file: past it the files have rotted, and
  // `bun docs/tools/docs-find.cjs --bench docs/tools/<file>` lists the lines to correct.
  for (const file of ['docs-find-cases.tsv', 'docs-find-heldout.tsv']) {
    it(`most questions of ${file} still name a heading that exists, and every line is well formed`, () => {
      const r = tool('docs-find.cjs', '--bench', join('docs', 'tools', file))
      const lines = r.out.split('\n')
      expect(lines.filter(l => l.startsWith('BAD'))).toEqual([])
      expect(lines.filter(l => l.startsWith('GONE')).length).toBeLessThanOrEqual(cases(file).length / 5)
    })
  }

  it('finds most answers among its first five', () => {
    // The held-out questions avoid the words of the headings that answer them, so the search finds about six in ten
    // among its first five (36 of 60 when the file was written). The floor is far under that: it catches a search that
    // broke, and no single question.
    const r = tool('docs-find.cjs', '--bench', join('docs', 'tools', 'docs-find-heldout.tsv'))
    const m = /^all\s+(\d+) questions\s+first\s+(\d+)\s+in 3\s+(\d+)\s+in 5\s+(\d+)/m.exec(r.out)
    expect(m).not.toBeNull()
    const [, n, , , in5] = m!.map(Number)
    expect(n).toBeGreaterThan(0)
    expect(in5 / n).toBeGreaterThanOrEqual(0.45)
  })

  it('no question is in both files', () => {
    const key = (l: string) => l.split('\t')[1]
    const tuned = new Set(cases('docs-find-cases.tsv').map(key))
    expect(cases('docs-find-heldout.tsv').map(key).filter(q => tuned.has(q))).toEqual([])
  })

  it('names the rule files that bind a file', () => {
    const r = tool('docs-find.cjs', '--rules', 'packages/api/src/controllers/auth.controller.ts')
    expect(r.out).toContain('.claude/rules/platform.md')
    expect(r.out).toContain('.claude/rules/platform/tenancy.md')
  })
})

describe('code-graph: who imports what', () => {
  it('reads every workspace package and what it declares', () => {
    const r = tool('code-graph.cjs', '--packages')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^api {2}\(packages\/api, \d+ files\)\n {2}declares: .*\bservices\b/m)
    expect(r.out).toMatch(/^config {2}\(packages\/config, \d+ files\)\n {2}declares: no workspace package/m)
  })

  it('follows an import through a package\'s exports to the file', () => {
    // `services/context` is `packages/services/src/context.ts` by the `exports` of that package.
    const r = tool('code-graph.cjs', '--users', 'packages/services/src/context.ts')
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^Imported by, outside packages\/services\/src\/context\.ts: \d{2,} files/m)
    expect(r.out).toContain('packages/api/src/')
  })

  it('says so when a path names nothing', () => {
    const r = tool('code-graph.cjs', '--users', 'packages/no-such-package')
    expect(r.code).toBe(2)
    expect(r.out).toContain('no tracked file is packages/no-such-package')
  })

  it('names the code an area\'s rule files bind', () => {
    const r = tool('code-graph.cjs', '--area', 'fiscal')
    expect(r.code).toBe(0)
    expect(r.out).toContain('.claude/rules/fiscal.md')
    expect(r.out).toContain('what was built: docs/history/fiscal.md')
  })

  it('the pages it wrote are in the tree, and CLAUDE.md names the one a session opens', () => {
    for (const f of ['code-graph.md', 'code-graph.svg', 'docs-graph.md']) expect(existsSync(join(ROOT, 'docs', 'agents', f))).toBe(true)
    expect(readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8')).toContain('docs/agents/code-graph.md')
  })
})
