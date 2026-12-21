import { describe, it, expect } from 'bun:test'
import { join } from 'node:path'

/**
 * #1443: `unit/replication-meta.test.ts` failed when it ran after `integration/waiting-index.flow.test.ts` in one
 * process: that file's probe models stayed in Mongoose's registry, and the generation, which then read the whole
 * registry, refused them as models that did not decide. Now each probe leaves the registry with its test, and the
 * generation reads only the models `db/models` exports (`declaredModels`). This runs them in one `bun test` process,
 * in that order, as a shard or a parallel worker may: `unit/server-error.test.ts` compiles a probe model too.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const FILES = [
  'packages/tests/src/integration/waiting-index.flow.test.ts',
  'packages/tests/src/unit/server-error.test.ts',
  'packages/tests/src/unit/replication-meta.test.ts',
]

describe('replication-meta after the files that compile probe models (#1443)', () => {
  it('passes in the same process, after them', async () => {
    // This process's environment (`.env.test`, and the shared replica set where there is one: the child keeps a
    // database of its own, by its pid), without what makes a Bun test process a worker of another.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BUN_TEST'))) as Record<string, string>
    const child = Bun.spawn([process.execPath, 'test', '--timeout', '120000', ...FILES], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const said = `${out}\n${err}`
    expect({ code, failed: said.split('\n').filter(l => /^\(fail\)|^error:/.test(l.trim())) }).toEqual({ code: 0, failed: [] })
    // Every file ran (a pass is not a run of nothing), and nothing failed.
    expect(said).toContain(`across ${FILES.length} files`)
    expect(said).toMatch(/^ 0 fail$/m)
  }, 120_000)
})
