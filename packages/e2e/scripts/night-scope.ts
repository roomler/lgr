/**
 * What a run of `e2e-nightly.yml` covers (#1121). The workflow runs it before anything is installed:
 *
 *   bun packages/e2e/scripts/night-scope.ts     prints the decision; on a runner, the step's output `suite`
 *
 * A night and a run started by hand cover everything: the suite, then the master and the node
 * projects. A pull request starts the workflow when it changes a file on the workflow's `paths`, and
 * most of those change only a master or a node spec. The suite proves nothing about such a change:
 * it loads those specs, but they skip there, since only `master-stack.ts` and `node-stack.ts` give
 * them a stack (`E2E_MASTER_URL`, `E2E_NODE_CLOUD_URL`). And it holds the one e2e runner for 40
 * minutes. So such a pull request runs the two projects alone (about 2 minutes), and a listing of the
 * suite, which fails the pull request if a spec no longer loads without its stack, as the night
 * loads it.
 *
 * Anything else runs the whole thing: a change to any other file on the paths, a pattern this does
 * not read the way GitHub does, changes it cannot read, or changes with nothing on the paths in them.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** The workflow whose runs this decides. Its `pull_request` paths are what starts a pull request's run. */
export const WORKFLOW = '.github/workflows/e2e-nightly.yml'

/**
 * The master and node projects' own files: only `master-stack.ts` and `node-stack.ts` run them. Each
 * is on the workflow's paths. A file both projects and the suite read (a reporter, the workflow) is
 * not one of these.
 */
export const PROJECT_FILES = [
  'packages/e2e/tests/master-*.spec.ts',
  'packages/e2e/tests/helpers/master.ts',
  'packages/e2e/scripts/master-stack.ts',
  'packages/e2e/tests/node-*.spec.ts',
  'packages/e2e/tests/helpers/node.ts',
  'packages/e2e/scripts/node-stack.ts',
]

/** The workflow's `pull_request` paths, as written. None when the file has no such list. */
export function triggersOf(workflowText: string): string[] {
  const doc = Bun.YAML.parse(workflowText.replace(/\r\n/g, '\n')) as { on?: { pull_request?: { paths?: unknown } } } | null
  const paths = doc?.on?.pull_request?.paths
  return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : []
}

/**
 * A pattern this reads as GitHub does: names, and `*` or `**`. Bun's glob matches those the same way
 * (`*` stops at a `/`). GitHub's `!`, `?`, `+` and `[…]` are not read here: a list that uses one
 * runs everything, until this learns it.
 */
const READABLE = /^[\w./-]*(\*{1,2}[\w./-]*)*$/
const matches = (pattern: string, file: string) => new Bun.Glob(pattern).match(file)

export type Scope = { suite: boolean; why: string; listed: string[] }

/** What a pull request's run covers, from the files it changes and the workflow's paths. */
export function scopeOf(changed: string[], triggers: string[]): Scope {
  if (triggers.length === 0) return { suite: true, why: `${WORKFLOW} lists no paths for a pull request`, listed: [] }
  const unread = triggers.filter(p => !READABLE.test(p))
  if (unread.length > 0) return { suite: true, why: `its paths use a pattern this does not read: ${unread.join(', ')}`, listed: [] }
  const listed = changed.filter(f => triggers.some(p => matches(p, f)))
  if (listed.length === 0) return { suite: true, why: 'none of its changed files is on the paths', listed }
  const other = listed.filter(f => !PROJECT_FILES.some(p => matches(p, f)))
  if (other.length > 0) return { suite: true, why: `it changes ${other.join(', ')}`, listed }
  return { suite: false, why: 'it changes only the master and node projects\' own files', listed }
}

/**
 * The files a pull request changes: the test merge commit GitHub checks out against its first
 * parent, the base branch. None when HEAD is not a merge (the checkout needs `fetch-depth: 2` for
 * the parents). `--no-renames` names both sides of a rename, as a deletion and an addition.
 */
export function changedFiles(cwd: string): string[] | undefined {
  const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (git('rev-parse', '--verify', '--quiet', 'HEAD^2').exitCode !== 0) return undefined
  const diff = git('diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD')
  if (diff.exitCode !== 0) return undefined
  return diff.stdout.toString().split(/\r?\n/).filter(Boolean)
}

/** The decision for this run: what started it, and for a pull request, what it changes. */
export function decide(event: string, root: string): Scope {
  if (event !== 'pull_request') return { suite: true, why: `a ${event || 'local'} run covers everything`, listed: [] }
  const changed = changedFiles(root)
  if (!changed) return { suite: true, why: 'its changed files could not be read (no merge commit with both parents)', listed: [] }
  return scopeOf(changed, triggersOf(readFileSync(join(root, WORKFLOW), 'utf8')))
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../../..')
  let scope: Scope
  try {
    scope = decide(process.env.GITHUB_EVENT_NAME ?? '', root)
  } catch (e) {
    scope = { suite: true, why: `the decision failed (${e instanceof Error ? e.message : e})`, listed: [] }
  }
  const line = scope.suite
    ? `The suite runs, then the master and node projects: ${scope.why}.`
    : `The suite is not run, only listed; the master and node projects run: ${scope.why}. The night runs everything.`
  console.log(line)
  for (const f of scope.listed) console.log(`  on the paths: ${f}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `suite=${scope.suite}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`)
}
