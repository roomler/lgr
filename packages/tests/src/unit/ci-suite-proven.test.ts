import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { oneImage } from '../../../../scripts/ci-test-shards'

/**
 * Master's run after a merge does not run the shards again when the pull request's run passed on the
 * very same tree (#1733). What that stands on, each held here by running the workflow's own scripts:
 * the same tree on the same runner image; a run of this repository, finished and green at its first
 * attempt; every shard passed and every test file in exactly one. In every doubt everything runs.
 */

const ROOT = resolve(import.meta.dir, '../../../..')
interface Step { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string>; 'continue-on-error'?: boolean }
interface Job { name: string; if?: string; needs?: string | string[]; outputs?: Record<string, string>; steps: Step[]; 'continue-on-error'?: boolean }
const yaml = <T>(path: string) => Bun.YAML.parse(readFileSync(join(ROOT, path), 'utf8')) as T
const { jobs } = yaml<{ jobs: Record<string, Job> }>('.github/workflows/ci.yml')
const LOOKUP = yaml<{ runs: { steps: Step[] } }>('.github/actions/same-tree/action.yml').runs.steps[0].run!
const EMPTY = "needs.suite-proven.outputs.run == ''"

// Git's bash on Windows, never WSL's. A developer's Windows has no jq as a rule; CI must have both.
const gitBash = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
const bash = process.platform === 'win32' ? (existsSync(gitBash) ? gitBash : null) : Bun.which('bash')
const runnable = !!bash && !!Bun.which('jq') && !!Bun.which('curl')

it('CI has what the scripts below are run with', () => {
  if (process.env.CI) expect(runnable).toBe(true)
})

async function sh(script: string, cwd: string, env: Record<string, string>) {
  const { ImageOS: _os, ImageVersion: _version, ...own } = process.env
  // jq ends its lines with CRLF on Windows, unless told not to.
  const jq = process.platform === 'win32' ? 'jq() { command jq -b "$@"; }\n' : ''
  const p = Bun.spawn([bash!, '-c', jq + script], { cwd, env: { ...own, ...env }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out + err }
}

describe.skipIf(!runnable)('which run a tree may stand on, asked of the action\'s own script', () => {
  const REPO = 4242
  let dir = ''
  let server: ReturnType<typeof Bun.serve>
  let artifacts: { name: string; created_at: string; expired: boolean; workflow_run: { id: number; head_repository_id: number } }[] = []
  let runs: Record<string, unknown> = {}
  let down: 'nothing' | 'artifacts' | 'runs' = 'nothing'

  const git = (...args: string[]) => {
    const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=', ...args], { cwd: join(dir, 'repo') })
    if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`)
  }
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, 'repo', f), text)
    git('add', '-A')
    git('commit', '-qm', 'x', '--allow-empty')
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lgr-ci-proven-'))
    mkdirSync(join(dir, 'repo'))
    git('init', '-q')
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        const at = url.pathname.replace('/repos/o/r/actions/', '')
        if (at === 'artifacts') {
          if (down === 'artifacts') return new Response('', { status: 404 })
          return Response.json({ artifacts: artifacts.filter(a => a.name === url.searchParams.get('name')) })
        }
        const run = runs[at.replace('runs/', '')]
        return run && down !== 'runs' ? Response.json(run) : new Response('', { status: 404 })
      },
    })
  })
  afterAll(() => {
    server?.stop(true)
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  /** The action's step, as Actions runs it for master's first run of a commit; `env` is what differs. */
  async function look(env: Record<string, string> = {}) {
    const output = join(dir, 'output')
    writeFileSync(output, '')
    const slashes = (p: string) => p.replaceAll('\\', '/')
    const r = await sh(LOOKUP, join(dir, 'repo'), {
      GH_TOKEN: 'none', LANE: 'suite', SWITCH: '', WHOLE_RUN: 'true', REPO_ID: String(REPO), MAY_SKIP: 'true',
      RUNNER_TEMP: slashes(dir), GITHUB_OUTPUT: slashes(output), GITHUB_STEP_SUMMARY: slashes(join(dir, 'summary')),
      GITHUB_API_URL: `http://127.0.0.1:${server.port}`, GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY: 'o/r',
      GITHUB_RUN_ID: '900', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/master',
      ImageOS: 'ubuntu24', ImageVersion: '20261129.29.1', ...env,
    })
    expect({ code: r.code, out: r.code === 0 ? '' : r.out }).toEqual({ code: 0, out: '' })
    const said = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    return { skip: said.skip, proof: said.proof, marker: said.marker, out: r.out }
  }
  const green = () => ({ status: 'completed', conclusion: 'success', run_attempt: 1, path: '.github/workflows/ci.yml', head_repository: { id: REPO } })
  /** The pull request's run 700 passed this tree whole and left its marker; then the one thing that differs. */
  async function proven() {
    commit({ '.bun-version': '1.4.4', 'a.ts': 'a' })
    down = 'nothing'
    artifacts = []
    const { marker } = await look()
    artifacts = [{ name: marker, created_at: '2026-12-28T10:00:00Z', expired: false, workflow_run: { id: 700, head_repository_id: REPO } }]
    runs = { 700: green() }
  }

  it('the same tree, passed whole: stands on that run, and says which', async () => {
    await proven()
    const r = await look()
    expect([r.skip, r.proof]).toEqual(['true', '700'])
    expect(r.out).toContain('https://github.example/o/r/actions/runs/700')
    // The same tree under another commit, which is what a squash merge makes.
    commit({})
    expect((await look()).proof).toBe('700')
  }, 60_000)

  const doubts: [string, () => void | Record<string, string>][] = [
    ['no marker', () => { artifacts = [] }],
    ['another tree: master moved meanwhile', () => commit({ 'a.ts': 'b' })],
    ['another tree: the pinned Bun changed', () => commit({ '.bun-version': '1.4.5' })],
    ['another runner image', () => ({ ImageVersion: '20261220.31.1' })],
    // Even where a marker of an unnamed image exists: two of those need not be the same image.
    ['a runner that names no image', () => {
      artifacts[0].name = artifacts[0].name.replace('20261129.29.1', 'unknown')
      return { ImageVersion: '' }
    }],
    ['a marker that expired', () => { artifacts[0].expired = true }],
    ['a marker a fork\'s run left', () => { artifacts[0].workflow_run.head_repository_id = 13 }],
    ['a run of a fork', () => { runs = { 700: { ...green(), head_repository: { id: 13 } } } }],
    ['a run whose failed part was run again', () => { runs = { 700: { ...green(), run_attempt: 2 } } }],
    ['a run that failed after it left the marker', () => { runs = { 700: { ...green(), conclusion: 'failure' } } }],
    ['a run that was cancelled', () => { runs = { 700: { ...green(), conclusion: 'cancelled' } } }],
    ['a run that is not finished', () => { runs = { 700: { ...green(), status: 'in_progress' } } }],
    ['a run of another workflow', () => { runs = { 700: { ...green(), path: '.github/workflows/e2e-smoke.yml' } } }],
    ['this very run', () => ({ GITHUB_RUN_ID: '700' })],
    ['the markers cannot be listed', () => { down = 'artifacts' }],
    ['the run cannot be read', () => { down = 'runs' }],
    ['a pull request, a tag or a second attempt of master\'s run', () => ({ MAY_SKIP: 'false' })],
    ['the switch is off', () => ({ SWITCH: 'off' })],
  ]
  for (const [doubt, differ] of doubts) {
    it(`everything runs: ${doubt}`, async () => {
      await proven()
      const r = await look(differ() ?? {})
      expect([r.skip, r.proof]).toEqual(['false', ''])
    }, 60_000)
  }

  it('the marker of a single job asks for none of this, as before', async () => {
    await proven()
    const { marker } = await look({ WHOLE_RUN: 'false', LANE: 'build', ImageVersion: '' })
    expect(marker).toMatch(/^ci-passed-build-[0-9a-f]{40}$/)
    artifacts[0].name = marker
    runs = {}
    expect((await look({ WHOLE_RUN: 'false', LANE: 'build', ImageVersion: '' })).skip).toBe('true')
  }, 60_000)
})

describe('the check the release gate and the merge scripts read', () => {
  const [verdict, ...rest] = jobs.test.steps
  const job = async (SHARDS: string, PROOF: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'lgr-ci-verdict-'))
    try {
      return await sh(verdict.run!, dir, { SHARDS, PROOF, GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY: 'o/r', GITHUB_STEP_SUMMARY: 'summary' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it.skipIf(!bash)('is green when every shard passed, or when none ran and a run is named, which it says', async () => {
    expect((await job('success', '')).code).toBe(0)
    const stands = await job('skipped', '700')
    expect(stands.code).toBe(0)
    expect(stands.out).toMatch(/^::notice title=[^,:]+::.*in run 700 \(https:\/\/github\.example\/o\/r\/actions\/runs\/700\)/m)
  }, 60_000)

  it.skipIf(!bash)('is red in every other case', async () => {
    for (const [shards, proof] of [['failure', ''], ['cancelled', ''], ['skipped', ''], ['', ''], ['success', '700'], ['failure', '700'], ['cancelled', '700']]) {
      expect({ shards, proof, green: (await job(shards, proof)).code === 0 }).toEqual({ shards, proof, green: false })
    }
  }, 60_000)

  it('reads both from the jobs themselves', () => {
    expect(verdict.env).toEqual({ SHARDS: '${{ needs.test-shard.result }}', PROOF: '${{ needs.suite-proven.outputs.run }}' })
    expect(verdict.if).toBeUndefined()
    expect(jobs.test.needs).toEqual(['suite-proven', 'test-shard'])
    expect(jobs.test.name).toBe('test (ubuntu, all shards)')
  })

  it('does nothing more when it stands on another run', () => {
    expect(rest.filter(s => !s.if?.startsWith(EMPTY)).map(s => s.name ?? s.uses)).toEqual([])
    expect(rest.filter(s => /\|\||\b(always|failure|cancelled)\(\)/.test(s.if ?? '')).map(s => s.name ?? s.uses)).toEqual([])
  })
})

describe('the marker of the whole suite', () => {
  const steps = jobs.test.steps
  const last = steps.at(-1)!
  const marked = (job: string) => jobs[job].steps.filter(s => s.with?.name === '${{ steps.same.outputs.marker }}')

  it('is left last, after the shards and the count, on a first attempt and one image', () => {
    expect(marked('test')).toEqual([last])
    expect(last.if).toBe(`${EMPTY} && github.run_attempt == 1 && steps.files.outputs.one-image == 'true'`)
    const count = steps.findIndex(s => s.id === 'files')
    expect(steps[count].run).toBe('bun scripts/ci-test-shards.ts .test-timings/shards .test-timings/last.json')
    expect(count).toBeGreaterThan(0)
    // Its upload may fail, and nothing before it may: a failure there must leave no marker.
    expect(steps.filter(s => s['continue-on-error'])).toEqual([last])
  })

  it('is named by the same action, for the same lane, as the one that is looked for', () => {
    const ask = (job: string) => jobs[job].steps.find(s => s.id === 'same')!
    expect(ask('suite-proven').with).toEqual({ lane: 'suite', 'whole-run': 'true', switch: '${{ vars.LGR_CI_SAME_TREE }}' })
    expect(ask('test').with).toEqual({ lane: 'suite', 'whole-run': 'true', switch: 'off' })
    expect(jobs['suite-proven'].outputs).toEqual({ run: '${{ steps.same.outputs.proof }}' })
  })

  it('no shard of several leaves one: green, it speaks for its own files alone', () => {
    expect(marked('test-shard').map(s => s.if)).toEqual(["steps.same.outputs.skip != 'true' && strategy.job-total == 1"])
    expect(jobs['test-shard'].steps.find(s => s.id === 'same')!.with!.lane).toBe('test')
  })

  it('needs every shard, and the job that counts them, on one image that is known', () => {
    const image = 'ubuntu24-20261129.29.1'
    expect(oneImage([image, image], image)).toBe(true)
    expect(oneImage([image, 'ubuntu24-20261220.31.1'], image)).toBe(false)
    expect(oneImage([image, 'unknown'], image)).toBe(false)
    expect(oneImage([image, image], 'ubuntu24-20261220.31.1')).toBe(false)
    expect(oneImage(['ubuntu24-unknown'], 'ubuntu24-unknown')).toBe(false)
    expect(oneImage([], image)).toBe(false)
  })

  it('each shard writes down the image it ran on, beside its list of files', () => {
    const shard = jobs['test-shard'].steps
    expect(shard.find(s => s.name === 'Test')!.run).toContain('echo "${ImageOS:-unknown}-${ImageVersion:-unknown}" > .test-timings/image.txt\n')
    expect(shard.find(s => s.with?.name?.startsWith('test-timings-'))!.with!.path.trim().split('\n')).toEqual(['.test-timings/shard.json', '.test-timings/image.txt'])
  })
})

describe('when the shards run', () => {
  const HOSTED = '"ubuntu-24.04"'
  const MARS = '["self-hosted","lgr-linux"]'
  /** What GitHub makes of a job's `if:`, for the few functions these three use. */
  function holds(job: string, is: { event: string; ref: string; attempt?: number; runner?: string; fork?: boolean; proven?: string }) {
    const js = jobs[job].if!.replace(/^\$\{\{|\}\}$/g, '')
      .replaceAll('needs.suite-proven.outputs.run', JSON.stringify(is.proven ?? ''))
      .replaceAll('github.event.pull_request.head.repo.fork', String(!!is.fork))
      .replaceAll('github.event_name', JSON.stringify(is.event))
      .replaceAll('github.run_attempt', String(is.attempt ?? 1))
      .replaceAll('github.ref', JSON.stringify(is.ref))
      .replaceAll('vars.LGR_LINUX_RUNNER', JSON.stringify(is.runner ?? HOSTED))
    expect(js).not.toMatch(/\b(github|vars|needs)\./)
    return new Function('contains', 'cancelled', `return (${js})`)((a: string, b: string) => a.includes(b), () => false) as boolean
  }
  const master = { event: 'push', ref: 'refs/heads/master' }

  it('only master\'s first run asks, and only where there are several shards', () => {
    expect(holds('suite-proven', master)).toBe(true)
    expect(holds('suite-proven', { ...master, attempt: 2 })).toBe(false)
    expect(holds('suite-proven', { ...master, runner: MARS })).toBe(false)
    expect(holds('suite-proven', { event: 'pull_request', ref: 'refs/pull/1/merge' })).toBe(false)
    expect(holds('suite-proven', { event: 'pull_request', ref: 'refs/pull/1/merge', fork: true })).toBe(false)
    expect(holds('suite-proven', { event: 'push', ref: 'refs/tags/desktop-v1.0.0' })).toBe(false)
    expect(holds('suite-proven', { event: 'workflow_dispatch', ref: 'refs/heads/master' })).toBe(false)
  })

  it('they run unless a run is named, also when the question was not asked or its job failed', () => {
    expect(holds('test-shard', { ...master, proven: '700' })).toBe(false)
    for (const is of [master, { ...master, attempt: 2 }, { ...master, runner: MARS }, { event: 'pull_request', ref: 'refs/pull/1/merge', fork: true }]) {
      expect({ is, runs: holds('test-shard', is) }).toEqual({ is, runs: true })
    }
    // Without `!cancelled()` a skipped or failed `suite-proven` would skip them, on every pull request.
    expect(jobs['test-shard'].if).toContain('!cancelled()')
    expect(jobs['test-shard'].needs).toBe('suite-proven')
    expect(jobs['suite-proven']['continue-on-error']).toBe(true)
  })

  it('the check reports either way', () => {
    expect(holds('test', master)).toBe(true)
    expect(holds('test', { ...master, proven: '700' })).toBe(true)
  })
})
