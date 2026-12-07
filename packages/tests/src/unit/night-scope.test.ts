import { describe, it, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PROJECT_FILES, WORKFLOW, changedFiles, decide, scopeOf, triggersOf } from '../../../e2e/scripts/night-scope'

/**
 * A pull request's run of the night's e2e covers what the pull request changes (#1121). Most of them
 * change only a master or a node spec, which the suite proves nothing about: its run of those specs
 * skips them, since only the projects' stacks set `E2E_MASTER_URL` and `E2E_NODE_CLOUD_URL`. Such a
 * pull request runs the two projects (about 2 minutes) and lists the suite. Anything else runs the
 * whole thing, as a night does, and so does anything `night-scope.ts` cannot read.
 */

const ROOT = resolve(import.meta.dir, '../../../..')
/** A file as LF text, whatever the checkout's line endings. */
const text = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')
const workflow = text(WORKFLOW)
const triggers = triggersOf(workflow)
/** A file a path pattern stands for. */
const sample = (pattern: string) => pattern.replace(/\*\*/g, 'a/b').replace(/\*/g, 'x')

describe('the paths that start a pull request\'s run', () => {
  it('are read from the workflow itself', () => {
    expect(triggers).toContain(WORKFLOW)
    expect(triggers).toContain('packages/e2e/scripts/nightly.ts')
    expect(triggers).toContain('packages/e2e/scripts/night-scope.ts')
  })

  it('name every project file, so that a change to one is proven on its pull request (the master\'s helper too, as the node\'s)', () => {
    for (const p of PROJECT_FILES) expect(triggers).toContain(p)
  })

  it('the project files are these, each read by the projects alone (a file the suite reads joins them only if it stops)', () => {
    expect(PROJECT_FILES).toEqual([
      'packages/e2e/tests/master-*.spec.ts',
      'packages/e2e/tests/helpers/master.ts',
      'packages/e2e/scripts/master-stack.ts',
      'packages/e2e/tests/node-*.spec.ts',
      'packages/e2e/tests/helpers/node.ts',
      'packages/e2e/scripts/node-stack.ts',
    ])
  })
})

describe('a pull request', () => {
  const server = ['packages/services/src/biz/node/oplog-retention.ts', 'packages/api/src/unified.ts']

  it('that changes only a master spec runs the projects alone (#1090)', () => {
    expect(scopeOf(['packages/e2e/tests/master-people.spec.ts'], triggers)).toEqual({
      suite: false,
      why: 'it changes only the master and node projects\' own files',
      listed: ['packages/e2e/tests/master-people.spec.ts'],
    })
  })

  it('with server code beside its master spec, too: files off the paths decide nothing (#1068)', () => {
    const s = scopeOf([...server, 'packages/e2e/tests/master-status.spec.ts'], triggers)
    expect(s.suite).toBe(false)
    expect(s.listed).toEqual(['packages/e2e/tests/master-status.spec.ts'])
  })

  it('that changes the node project\'s files, or the master\'s helper and stack, runs the projects alone', () => {
    const node = ['packages/e2e/scripts/node-stack.ts', 'packages/e2e/tests/helpers/node.ts', 'packages/e2e/tests/node-servers.spec.ts']
    expect(scopeOf(node, triggers).suite).toBe(false)
    expect(scopeOf(['packages/e2e/tests/helpers/master.ts', 'packages/e2e/scripts/master-stack.ts'], triggers).suite).toBe(false)
  })

  it('that changes any other file on the paths runs everything, and says which', () => {
    const others = triggers.filter(p => !PROJECT_FILES.includes(p)).map(sample)
    expect(others.length).toBeGreaterThan(5)
    for (const f of others) {
      const s = scopeOf(['packages/e2e/tests/master-people.spec.ts', f], triggers)
      expect(s.suite).toBe(true)
      expect(s.why).toBe(`it changes ${f}`)
    }
  })

  it('a path the workflow gains later runs everything until it is made a project file', () => {
    const later = [...triggers, 'packages/e2e/scripts/night-later.ts']
    expect(scopeOf(['packages/e2e/scripts/night-later.ts'], later).suite).toBe(true)
  })

  it('a project file\'s look-alike elsewhere is not one', () => {
    for (const f of ['packages/e2e/tests/sub/master-people.spec.ts', 'packages/e2e/tests/master-people.ts', 'packages/e2e/tests/helpers/masters.ts']) {
      expect(PROJECT_FILES.some(p => new Bun.Glob(p).match(f))).toBe(false)
    }
  })

  it('with nothing on the paths, or no paths to read, runs everything', () => {
    expect(scopeOf(server, triggers)).toMatchObject({ suite: true, why: 'none of its changed files is on the paths' })
    expect(scopeOf([], triggers).suite).toBe(true)
    expect(scopeOf(['packages/e2e/tests/master-people.spec.ts'], []).suite).toBe(true)
    expect(triggersOf('name: x\non:\n  workflow_dispatch:\n')).toEqual([])
  })

  it('a pattern GitHub reads in a way this does not runs everything', () => {
    for (const p of ['!packages/e2e/tests/master-skip.spec.ts', 'packages/e2e/tests/master-?.spec.ts', 'packages/e2e/tests/[mn]*.spec.ts']) {
      const s = scopeOf(['packages/e2e/tests/master-people.spec.ts'], [...triggers, p])
      expect(s.suite).toBe(true)
      expect(s.why).toContain(p)
    }
  })
})

describe('what a pull request changes', () => {
  it('is the test merge commit against its first parent: the base\'s own changes are not in it, a rename names both sides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lgr-night-scope-'))
    try {
      const git = (...args: string[]) => {
        const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
        if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
      }
      const write = (p: string, body = p) => {
        mkdirSync(dirname(join(dir, p)), { recursive: true })
        writeFileSync(join(dir, p), `${body}\n`)
      }
      git('init', '-q', '-b', 'base')
      write('a.txt')
      write('packages/e2e/tests/master-old.spec.ts')
      git('add', '-A')
      git('commit', '-q', '-m', 'base')
      git('switch', '-q', '-c', 'pr')
      git('mv', 'packages/e2e/tests/master-old.spec.ts', 'packages/e2e/tests/master-new.spec.ts')
      write('packages/e2e/tests/helpers/master.ts')
      git('add', '-A')
      git('commit', '-q', '-m', 'pr')
      git('switch', '-q', 'base')
      write('b.txt')
      git('add', '-A')
      git('commit', '-q', '-m', 'the base moves on')

      // Not a merge: nothing to read, and a pull request's run then covers everything.
      expect(changedFiles(dir)).toBeUndefined()
      expect(decide('pull_request', dir)).toMatchObject({ suite: true })

      // GitHub's test merge: the base first, the pull request second.
      git('merge', '-q', '--no-ff', '--no-edit', 'pr')
      expect(changedFiles(dir)!.sort()).toEqual([
        'packages/e2e/tests/helpers/master.ts',
        'packages/e2e/tests/master-new.spec.ts',
        'packages/e2e/tests/master-old.spec.ts',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000) // fifteen git commands: well over Bun's 5 s on Windows

  it('a night and a run by hand cover everything', () => {
    expect(decide('workflow_dispatch', ROOT)).toEqual({ suite: true, why: 'a workflow_dispatch run covers everything', listed: [] })
    expect(decide('', ROOT).suite).toBe(true)
  })
})

describe('the suite proves nothing about the project files', () => {
  it('the suite gives the projects\' specs no stack; only theirs do', () => {
    const nightly = text('packages/e2e/scripts/nightly.ts')
    expect(nightly).not.toMatch(/E2E_MASTER_URL|E2E_NODE_CLOUD_URL/)
    expect(text('packages/e2e/scripts/master-stack.ts')).toContain('E2E_MASTER_URL')
    expect(text('packages/e2e/scripts/node-stack.ts')).toContain('E2E_NODE_CLOUD_URL')
    const config = text('packages/e2e/playwright.config.ts')
    expect(config).toContain("testMatch: ['master-*.spec.ts']")
    expect(config).toContain("testMatch: ['node-*.spec.ts']")
  })

  it('no other spec or script imports the projects\' helpers or stacks', () => {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(join(ROOT, dir))) {
        const p = `${dir}/${name}`
        if (statSync(join(ROOT, p)).isDirectory()) walk(p)
        else if (name.endsWith('.ts')) files.push(p)
      }
    }
    walk('packages/e2e/tests')
    walk('packages/e2e/scripts')
    const ours = (f: string) => PROJECT_FILES.some(p => new Bun.Glob(p).match(f))
    const importers = files
      .filter(f => !ours(f))
      .filter(f => /from\s+['"][^'"]*(helpers\/master|helpers\/node|\/node|\/master|master-stack|node-stack)['"]/.test(text(f)))
    expect(importers).toEqual([])
  })
})

describe('the workflow', () => {
  const lines = workflow.split('\n')
  /** A step from its `- name:` line to the next step, comment or job. */
  const step = (name: string) => {
    const at = lines.findIndex(l => l.trim() === `- name: ${name}`)
    expect(at).toBeGreaterThan(-1)
    let end = at + 1
    while (end < lines.length && !/^ {6}(- |#)|^ {2}\S/.test(lines[end])) end++
    return { at, text: lines.slice(at, end).join('\n') }
  }

  it('checks out the test merge commit with both its parents', () => {
    const at = lines.findIndex(l => /^ {6}- uses: actions\/checkout@/.test(l))
    expect(lines.slice(at + 1, at + 3).map(l => l.trim())).toEqual(['with:', 'fetch-depth: 2'])
  })

  it('decides before anything is installed, and the suite runs unless the decision says not to', () => {
    const scope = step('Decide what this run covers')
    expect(scope.text).toContain('id: scope')
    expect(scope.text).toContain('run: bun packages/e2e/scripts/night-scope.ts')
    expect(scope.at).toBeGreaterThan(step('Install Bun').at)
    expect(scope.at).toBeLessThan(step('Install dependencies').at)
    // `!= 'false'`, so that a decision that set nothing still runs the suite.
    expect(step('Run the suite').text).toContain("if: steps.scope.outputs.suite != 'false'")
  })

  it('lists the suite when it does not run it, and runs both projects either way', () => {
    const list = step('List the suite without running it')
    expect(list.text).toContain("if: steps.scope.outputs.suite == 'false'")
    // No report: the config's html reporter would write one, and the upload would take it.
    expect(list.text).toContain('bunx playwright test --list --reporter=null')
    for (const name of ['Run the master project', 'Run the node project']) {
      expect(step(name).text).toContain('if: ${{ !cancelled() }}')
      expect(step(name).text).not.toContain('steps.scope')
    }
  })
})
