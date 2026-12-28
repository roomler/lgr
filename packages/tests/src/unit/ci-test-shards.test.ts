import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isTestFile, misplaced, NEW_WEIGHT, nextTimes, type Times } from '../../../../scripts/ci-test-shards'

/**
 * The suite runs in shards, each of which cuts the list of test files for itself (#1722). So a file
 * can be in no shard with every shard green: when two shards cut by different times, or when the
 * matrix loses one. The `test` job counts them, and these hold the count, and Bun's cut under it.
 */

const ROOT = resolve(import.meta.dir, '../../../..')
const SCRIPT = join(ROOT, 'scripts/ci-test-shards.ts')

describe('what the shards ran, against the files there are', () => {
  const tree = ['a.test.ts', 'b.test.ts', 'c.test.ts']

  it('each file once: nothing to say', () => {
    expect(misplaced(tree, [{ 'a.test.ts': 1 }, { 'b.test.ts': 1, 'c.test.ts': 0 }])).toEqual({ inNoShard: [], inSeveral: [], unknown: [] })
  })

  it('names a file in no shard, one in two, and one the checkout does not have', () => {
    expect(misplaced(tree, [{ 'a.test.ts': 1 }, { 'a.test.ts': 1, 'c.test.ts': 1, 'z.test.ts': 1 }]))
      .toEqual({ inNoShard: ['b.test.ts'], inSeveral: ['a.test.ts'], unknown: ['z.test.ts'] })
  })

  it('knows a test file as Bun does', () => {
    expect(['x.test.ts', 'x.flow.test.ts', 'x.spec.tsx', 'x_test.js', 'x.test.mjs'].every(isTestFile)).toBe(true)
    expect(['test.ts', 'latest.ts', 'x.test.ts.snap', 'x.test.json', 'setup.ts'].some(isTestFile)).toBe(false)
  })
})

describe('the times the next runs split by', () => {
  it('a new file starts at what it took, a removed one goes, the others move by the weight', () => {
    expect(nextTimes({ old: 1000, gone: 5000 }, [{ old: 2000 }, { fresh: 700 }])).toEqual({ fresh: 700, old: 1000 + NEW_WEIGHT * 1000 })
  })

  it('a slow runner does not make its files long: one run at +25 % moves them by under 7 %', () => {
    expect(nextTimes({ f: 10_000 }, [{ f: 12_500 }]).f).toBeLessThan(10_700)
  })
})

describe('Bun\'s own cut, and the check run as CI runs it', () => {
  let dir = ''
  const files = Array.from({ length: 9 }, (_, i) => `packages/tests/f${i + 1}.test.ts`)
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const run = (...cmd: string[]) => {
    const r = Bun.spawnSync(cmd, { cwd: dir, env: { ...process.env, GITHUB_ACTIONS: undefined } })
    return { code: r.exitCode, out: `${r.stdout}${r.stderr}` }
  }
  const times = (path: string): Times => JSON.parse(readFileSync(join(dir, path), 'utf8')).files
  /** What shard `i` of `n` runs, splitting by `by`. */
  const shard = (i: number, n: number, by: string) => {
    const to = `shards/test-timings-${i}/shard.json`
    mkdirSync(dirname(join(dir, to)), { recursive: true })
    rmSync(join(dir, to), { force: true })
    const r = run(process.execPath, 'test', 'packages/tests', `--shard=${i}/${n}`, `--timings=${to}`, `--timings=${by}`, '--update-timings')
    expect({ code: r.code, out: r.code === 0 ? '' : r.out }).toEqual({ code: 0, out: '' })
    return Object.keys(times(to)).sort()
  }
  const check = () => run(process.execPath, SCRIPT, 'shards', 'last.json')

  // f1 takes as long as the others together; f5 and f9 are new, and a file that is gone was the longest.
  const known = { 'packages/tests/gone.test.ts': 900_000, ...Object.fromEntries(files.map((f, i) => [f, i === 0 ? 80_000 : 10_000])) }
  delete (known as Times)[files[4]]
  delete (known as Times)[files[8]]

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgr-ci-shards-'))
    put('package.json', '{"name":"shards"}')
    for (const f of files) put(f, 'import { it } from "bun:test"\nit("runs", () => {})\n')
    run('git', 'init', '-q')
    run('git', 'add', 'packages')
    put('last.json', JSON.stringify({ version: 1, files: known }))
    // The times of another run: everything in the last file, so the borders are elsewhere.
    put('other.json', JSON.stringify({ version: 1, files: Object.fromEntries(files.map((f, i) => [f, i === 8 ? 500_000 : 1000])) }))
  })
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

  it('by the same times every file is in exactly one shard, a new one too, and the long one is not among many', () => {
    const cut = [1, 2, 3].map(i => shard(i, 3, 'last.json'))
    expect(cut.flat().sort()).toEqual([...files].sort())
    expect(cut.find(s => s.includes(files[0]))!.length).toBeLessThan(4)

    const r = check()
    expect(r.out).toContain('9 test files, each in exactly one of 3 shards')
    expect(r.code).toBe(0)
    const next = times('last.json')
    expect(Object.keys(next).sort()).toEqual([...files].sort())
    expect(next[files[0]]).toBeGreaterThan(50_000)
  }, 60_000)

  it('a shard that cut by other times: the check fails, and names what is wrong', () => {
    put('last.json', JSON.stringify({ version: 1, files: known }))
    const before = readFileSync(join(dir, 'last.json'), 'utf8')
    shard(1, 3, 'last.json')
    shard(2, 3, 'other.json')
    shard(3, 3, 'last.json')
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('::error title=Test files in')
    expect(readFileSync(join(dir, 'last.json'), 'utf8')).toBe(before)
  }, 60_000)

  it('a shard whose list did not arrive: the check fails', () => {
    for (const i of [1, 2, 3]) shard(i, 3, 'last.json')
    rmSync(join(dir, 'shards/test-timings-2'), { recursive: true })
    const r = check()
    expect(r.code).toBe(1)
    expect(r.out).toContain('::error title=Test files in no shard')
    expect(existsSync(join(dir, 'last.json'))).toBe(true)
  }, 60_000)
})

describe('the workflow', () => {
  const text = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n')
  const job = (name: string) => text.slice(text.indexOf(`\n  ${name}:\n`)).split(/\n(?=  [a-z][a-z0-9-]*:\n)/)[1]

  it('the shards and the check read the times through the one action that pins them to the run', () => {
    for (const name of ['test-shard', 'test']) expect({ name, uses: job(name).includes('uses: ./.github/actions/test-times') }).toEqual({ name, uses: true })
    expect(text).not.toContain('restore-keys: test-timings-')
    const action = readFileSync(join(ROOT, '.github/actions/test-times/action.yml'), 'utf8')
    // The run's creation, which a second attempt does not move (`run_started_at` it does).
    expect(action).toContain('ask "runs/$GITHUB_RUN_ID" | jq -r \'.created_at\'')
    expect(action).toContain('select(.created_at[0:19] < $run[0:19])')
  })

  it('the check runs after the lists arrive and before the times are kept, and nothing lets it pass', () => {
    const steps = job('test')
    const at = ['pattern: test-timings-*', 'run: bun scripts/ci-test-shards.ts .test-timings/shards .test-timings/last.json', 'actions/cache/save@'].map(s => steps.indexOf(s))
    expect(at.every(i => i > 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    // The marker's upload comes after them, and is the one step that may fail (ci-suite-proven.test.ts).
    expect(steps.split('continue-on-error').length - 1).toBe(1)
    expect(steps.indexOf('continue-on-error')).toBeGreaterThan(at[2])
  })

  it('a shard that hangs still ends at 20 minutes', () => {
    expect(job('test-shard')).toContain('\n    timeout-minutes: 20\n')
  })
})
