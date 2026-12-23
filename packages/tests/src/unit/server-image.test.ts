import { describe, it, expect, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  BUILD_PATH_LINE, MANIFEST, NO_BUILD_DIR, REPO_ROOT, describeFile, listFiles, sourceIdentity, suptoVersion,
  type ServerManifest,
} from '../../../../scripts/lib/server-package.ts'
import { checkPackage, gitIgnored } from '../../../../scripts/check-package.ts'
import { IMAGE_BROWSER_DIR, IMAGE_LEAVES_OUT, IMAGE_PACKAGE_DIR, checkImage, compareManifests } from '../../../../scripts/check-image.ts'
import { treeDigest } from '../../../../scripts/fetch-pdf-browser.ts'

/**
 * FR-20 B03: the image production serves is built from the server package.
 *
 * What makes that checkable, without Docker (CI builds and boots the image itself, the `image` job):
 *   - the package's build names its commit in a tree that has no `.git` (the image's build stage),
 *     and never lets a checkout be talked into another commit's name;
 *   - its check reads the repository's ignore rules there too, through git;
 *   - a bundle carries no path of the machine that built it, so the package the image builds and
 *     the one a release carries are the same bytes;
 *   - `check-image.ts` refuses an image that holds anything beside the package and the PDF browser.
 */

const scratch = mkdtempSync(join(tmpdir(), 'lgr-b03-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
let n = 0
const fresh = (name: string) => {
  const dir = join(scratch, `${name}${n++}`)
  mkdirSync(dir, { recursive: true })
  return dir
}
function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

/** A package `check:package` passes: two entries that read NODE_ENV at run time, one SPA, no script. */
const CLEAN = {
  'app/server.js': 'console.log(process.env.NODE_ENV)\n',
  'app/migrate.js': 'console.log(process.env.NODE_ENV)\n',
  'ui/web/index.html': '<!doctype html><script type="module" src="/ui/assets/a.js"></script>\n',
  'ui/web/assets/a.js': 'export {}\n',
}
function makePackage(dir: string, files: Record<string, string> = CLEAN, commit = 'a'.repeat(40)): ServerManifest {
  write(dir, files)
  const manifest: ServerManifest = {
    name: 'lgr-server', format: 1, commit, commitDate: '2026-12-06T10:00:00+02:00', dirty: false, testKeys: false, supto: '7',
    bun: { version: Bun.version, revision: Bun.revision },
    entries: { server: 'app/server.js', migrate: 'app/migrate.js' },
    scripts: [],
    ui: ['web'],
    files: listFiles(dir).map(p => describeFile(dir, p)),
  }
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest))
  return manifest
}

describe('the package names its commit, in a checkout and in a tree that is none', () => {
  const told = { LGR_COMMIT: 'b'.repeat(40), LGR_COMMIT_DATE: '2026-12-06T21:54:58+02:00', LGR_COMMIT_DIRTY: 'false' }

  it('a checkout answers for itself, and what the environment says is not read', () => {
    const git = (...a: string[]) => Bun.spawnSync(['git', ...a], { cwd: REPO_ROOT }).stdout.toString().trim()
    const here = sourceIdentity(REPO_ROOT, told)
    expect(here.commit).toBe(git('rev-parse', 'HEAD'))
    expect(here.commitDate).toBe(git('log', '-1', '--format=%cI'))
    expect(here.commit).not.toBe(told.LGR_COMMIT)
  })

  it('a TEST build is its commit\'s: the one word the workflow turns on is no change, anything beside it is', () => {
    const tree = fresh('test-build')
    const kind = 'packages/config/src/build-kind.json'
    const text = '{\n  "about": "x",\n  "testKeys": false\n}\n'
    write(tree, { [kind]: text, 'a.ts': 'a\n' })
    const git = (...a: string[]) => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: tree })
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    }
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'x')
    const dirty = (files: Record<string, string>) => { git('checkout', '-q', '--', '.'); write(tree, files); return sourceIdentity(tree, {}).dirty }
    const on = text.replace('false', 'true')
    expect([dirty({}), dirty({ [kind]: on })]).toEqual([false, false])
    expect(dirty({ 'a.ts': 'b\n' })).toBe(true)
    expect(dirty({ [kind]: on, 'a.ts': 'b\n' })).toBe(true)
    expect(dirty({ [kind]: on.replace('"x"', '"y"') })).toBe(true)
    expect(dirty({ [kind]: text.replace('false', '1') })).toBe(true)
    git('checkout', '-q', '--', '.')
    write(tree, { [kind]: on }); git('add', '-A')
    expect(sourceIdentity(tree, {}).dirty).toBe(true) // staged: a person's change, not the workflow's
    git('reset', '-q', '--hard'); write(tree, { 'new.ts': 'n\n' })
    expect(sourceIdentity(tree, {}).dirty).toBe(true)
  })

  it('a tree without .git is told, and is clean only when its caller says exactly that', () => {
    const tree = fresh('tree')
    expect(sourceIdentity(tree, told)).toEqual({ commit: told.LGR_COMMIT, commitDate: told.LGR_COMMIT_DATE, dirty: false })
    for (const dirty of [undefined, 'true', '', '0', 'no']) {
      expect({ said: dirty, dirty: sourceIdentity(tree, { ...told, LGR_COMMIT_DIRTY: dirty }).dirty }).toEqual({ said: dirty, dirty: true })
    }
    expect(sourceIdentity(tree, { ...told, LGR_COMMIT_DATE: '2026-12-06T19:54:58Z' }).commitDate).toBe('2026-12-06T19:54:58Z')
  })

  it('a tree without .git that is not told its commit, or told half of it, builds nothing', () => {
    const tree = fresh('tree')
    for (const env of [{}, { LGR_COMMIT: told.LGR_COMMIT }, { ...told, LGR_COMMIT: 'b'.repeat(12) }, { ...told, LGR_COMMIT: 'unknown' }, { ...told, LGR_COMMIT_DATE: 'today' }]) {
      expect(() => sourceIdentity(tree, env)).toThrow(/not a git checkout.*LGR_COMMIT/s)
    }
  })

  it('the manifest states the SUPTO version of the tree, which the deploy reads from the package that runs', () => {
    const version = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'config', 'src', 'supto.json'), 'utf8')).version
    expect(suptoVersion()).toBe(version)
    const build = readFileSync(join(REPO_ROOT, 'scripts', 'build-server.ts'), 'utf8')
    expect(build).toContain('supto: suptoVersion(),')
    expect(build).toContain('const { commit, commitDate, dirty } = sourceIdentity()')
    // A tree whose file names none refuses, as the deploy's own reading of that file does.
    const tree = fresh('tree')
    write(tree, { 'packages/config/src/supto.json': '{"declared":[]}' })
    expect(() => suptoVersion(tree)).toThrow(/names no SUPTO version/)
  })
})

describe('the ignore rules are read by git in a tree that is not a checkout', () => {
  it('the same answers with and without .git', () => {
    const rules = '*.log\n.env\nuploads/\ndist/\n!keep.log\n'
    const paths = ['app/server.js', 'app/debug.log', 'app/keep.log', '.env', 'uploads/1/doc.pdf', 'ui/web/index.html', 'ui/dist/x.js']
    const ignored = ['app/debug.log', '.env', 'uploads/1/doc.pdf', 'ui/dist/x.js']

    const tree = fresh('tree')
    write(tree, { '.gitignore': rules })
    expect(existsSync(join(tree, '.git'))).toBe(false)
    expect(gitIgnored(paths, tree)).toEqual(ignored)
    // Nothing is left in the tree: the git directory it was read through is made elsewhere and removed.
    expect(listFiles(tree)).toEqual(['.gitignore'])

    const checkout = fresh('checkout')
    write(checkout, { '.gitignore': rules })
    expect(Bun.spawnSync(['git', 'init', '--quiet', checkout]).exitCode).toBe(0)
    expect(gitIgnored(paths, checkout)).toEqual(ignored)
  })

  it('a package built in such a tree is checked whole: an ignored path in it is a finding', () => {
    const tree = fresh('tree')
    write(tree, { '.gitignore': '*.log\n' })
    const pkg = fresh('pkg')
    makePackage(pkg, { ...CLEAN, 'app/boot.log': 'started\n' })
    expect(checkPackage(pkg, { repo: tree }).map(f => `${f.rule} ${f.path}`)).toEqual(['gitignored app/boot.log'])
    expect(checkPackage(pkg, { repo: REPO_ROOT }).map(f => `${f.rule} ${f.path}`)).toEqual(['gitignored app/boot.log'])
  })
})

describe('a bundle carries no path of the machine that built it', () => {
  it('a bundled CommonJS module reads a directory that exists nowhere, in whatever directory it is built', () => {
    // Each build runs in its own tree's root, as `bun run build:server` runs in the repository's: the
    // bundler names every module in a comment by its path from the directory the build ran in.
    const lib = join(REPO_ROOT, 'scripts', 'lib', 'server-package.ts').replaceAll('\\', '/')
    const outputs: string[] = []
    for (const where of ['one', 'two']) {
      const src = fresh(where)
      write(src, {
        'dep.cjs': 'module.exports = { worker: require("node:path").join(__dirname, "worker.js"), file: __filename }\n',
        'entry.ts': 'import dep from "./dep.cjs"\nconsole.log(dep.worker, dep.file, process.env.NODE_ENV)\n',
        'build.ts': `import { serverBuildOptions } from ${JSON.stringify(lib)}\nconst built = await Bun.build(serverBuildOptions(process.cwd() + '/entry.ts', process.cwd() + '/out', 'server'))\nif (!built.success) { console.error(built.logs); process.exit(1) }\n`,
      })
      const built = Bun.spawnSync(['bun', 'build.ts'], { cwd: src })
      expect({ code: built.exitCode, said: built.stderr.toString() }).toEqual({ code: 0, said: '' })
      const text = readFileSync(join(src, 'out', 'server.js'), 'utf8')
      expect(text).toContain(JSON.stringify(NO_BUILD_DIR))
      expect(BUILD_PATH_LINE.test(text)).toBe(false)
      for (const form of [src, src.replaceAll('\\', '\\\\'), src.replaceAll('\\', '/')]) expect(text.includes(form)).toBe(false)
      outputs.push(text)
    }
    // Two directories, the same bytes: what lets the image's package be held against a release's.
    expect(outputs[0]).toBe(outputs[1])
  })

  it('the check refuses a bundle that was given its build path', () => {
    const pkg = fresh('pkg')
    makePackage(pkg, { ...CLEAN, 'app/server.js': 'var require_lib = __commonJS((exports, module) => {\n  var __dirname = "/home/runner/work/lgr/lgr/node_modules/pino/lib";\n});\nconsole.log(process.env.NODE_ENV)\n' })
    expect(checkPackage(pkg).map(f => `${f.rule} ${f.path}`)).toEqual(['build-path app/server.js'])
    const clean = fresh('pkg')
    makePackage(clean)
    expect(checkPackage(clean)).toEqual([])
  })
})

describe('what the image may hold: the package and the PDF browser, nothing else', () => {
  async function image(extra: Record<string, string> = {}) {
    const dir = fresh('image')
    const manifest = makePackage(join(dir, IMAGE_PACKAGE_DIR))
    write(join(dir, IMAGE_BROWSER_DIR), { 'chrome-headless-shell': 'ELF', 'locales/en-US.pak': 'pak' })
    const browserDigest = (await treeDigest(join(dir, IMAGE_BROWSER_DIR))).digest
    write(dir, extra)
    return { dir, manifest, browserDigest }
  }
  const said = async (dir: string, opts: Parameters<typeof checkImage>[1]) => (await checkImage(dir, opts)).map(f => `${f.rule} ${f.path}`)

  it('passes the package and the locked browser, with or without the empty mount point of the uploads volume', async () => {
    const { dir, browserDigest } = await image()
    expect(await checkImage(dir, { browserDigest })).toEqual([])
    mkdirSync(join(dir, 'uploads'))
    expect(await checkImage(dir, { browserDigest })).toEqual([])
  })

  it('refuses a workspace, its dependencies or a loose script beside them', async () => {
    const { dir, browserDigest } = await image({
      'packages/api/src/unified.ts': 'export {}\n',
      'node_modules/elysia/package.json': '{}\n',
      'scripts/org-clone.ts': 'export {}\n',
      'uploads/1/doc.pdf': '%PDF-',
    })
    expect(await said(dir, { browserDigest })).toEqual(['layout node_modules', 'layout packages', 'layout scripts', 'layout uploads'])
  })

  it('names each part of a master\'s home it leaves out, with what stands in its place', async () => {
    const { dir, browserDigest } = await image({ 'lgr-server': 'ELF', 'bin/mongod': 'ELF', 'licences/MONGODB.txt': 'SSPL', 'HOME.json': '{}' })
    const findings = await checkImage(dir, { browserDigest })
    expect(findings.map(f => `${f.rule} ${f.path}`)).toEqual(['leaves-out HOME.json', 'leaves-out bin', 'leaves-out lgr-server', 'leaves-out licences'])
    expect(findings.find(f => f.path === 'bin')?.detail).toContain(IMAGE_LEAVES_OUT.bin)
  })

  it('refuses a package the package check refuses, and one that is missing', async () => {
    const { dir, browserDigest } = await image()
    writeFileSync(join(dir, IMAGE_PACKAGE_DIR, 'app', 'extra.js'), 'export {}\n')
    expect(await said(dir, { browserDigest })).toEqual([`package ${IMAGE_PACKAGE_DIR}/app/extra.js`])
    rmSync(join(dir, IMAGE_PACKAGE_DIR), { recursive: true })
    expect(await said(dir, { browserDigest })).toEqual([`package ${IMAGE_PACKAGE_DIR}`])
  })

  it('refuses a browser that is not the locked tree, and an image without one', async () => {
    const { dir, browserDigest } = await image()
    writeFileSync(join(dir, IMAGE_BROWSER_DIR, 'chrome-headless-shell'), 'ELF, another build')
    expect(await said(dir, { browserDigest })).toEqual([`browser ${IMAGE_BROWSER_DIR}`])
    // Against the real lock, a made-up tree is never the browser.
    expect(await said(dir, {})).toEqual([`browser ${IMAGE_BROWSER_DIR}`])
    rmSync(join(dir, IMAGE_BROWSER_DIR), { recursive: true })
    expect(await said(dir, { browserDigest })).toEqual([`browser ${IMAGE_BROWSER_DIR}`])
  })

  it('holds the image\'s package against another build of it, file by file', async () => {
    const { dir, browserDigest, manifest } = await image()
    const same = fresh('pkg')
    makePackage(same)
    expect(await checkImage(dir, { browserDigest, against: same })).toEqual([])

    const other = fresh('pkg')
    const theirs = makePackage(other, { ...CLEAN, 'app/server.js': 'console.log(process.env.NODE_ENV, 1)\n', 'app/only-there.js': 'export {}\n' }, 'c'.repeat(40))
    expect(await said(dir, { browserDigest, against: other })).toEqual([`against ${MANIFEST}`, 'against app/server.js', 'against app/only-there.js'])
    expect(compareManifests(theirs, manifest).map(f => `${f.path}: ${f.detail}`)).toContain('app/only-there.js: is in the image\'s package and not in the package')
    expect(await said(dir, { browserDigest, against: fresh('empty') })).toHaveLength(1)
  })
})

describe('the Dockerfile builds what the check expects, by name', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8').replace(/\\\r?\n/g, ' ').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  const stageLines = (name: string) => {
    const from = dockerfile.findIndex(l => new RegExp(`^FROM \\S+ AS ${name}$`).test(l))
    expect(from).toBeGreaterThan(-1)
    const next = dockerfile.findIndex((l, i) => i > from && l.startsWith('FROM '))
    return dockerfile.slice(from + 1, next === -1 ? undefined : next)
  }

  it('the image keeps the package and the browser where the check looks, and starts the package as a master does', () => {
    const runtime = stageLines('runtime')
    expect(runtime).toContain(`COPY --from=package /app/dist/lgr-server /app/${IMAGE_PACKAGE_DIR}`)
    expect(runtime).toContain(`COPY --from=pdf /pdf/chrome /app/${IMAGE_BROWSER_DIR}`)
    // packages/server/src/config.rs, `api_spec`: bun <package>/app/server.js, in the package, with these named.
    for (const line of [
      'ENV NODE_ENV=production', `ENV LGR_UI_ROOT=/app/${IMAGE_PACKAGE_DIR}/ui`, 'ENV UPLOAD_DIR=/app/uploads',
      `ENV PUPPETEER_EXECUTABLE_PATH=/app/${IMAGE_BROWSER_DIR}/chrome-headless-shell`,
      `WORKDIR /app/${IMAGE_PACKAGE_DIR}`, 'USER bun', 'ENTRYPOINT ["/usr/bin/tini", "--"]', `CMD ["bun", "/app/${IMAGE_PACKAGE_DIR}/app/server.js"]`,
      'LABEL lgr.target="runtime" lgr.commit="${LGR_COMMIT}"',
    ]) expect(runtime).toContain(line)
  })

  it('the package\'s build is told its commit by build arguments, and a hand build claims no clean tree', () => {
    const pkg = stageLines('package')
    for (const arg of ['ARG LGR_COMMIT', 'ARG LGR_COMMIT_DATE', 'ARG LGR_COMMIT_DIRTY=true']) expect(pkg).toContain(arg)
    expect(pkg.indexOf('RUN bun run build:server && bun run check:package')).toBeGreaterThan(pkg.indexOf('ARG LGR_COMMIT_DIRTY=true'))
    // git, for the ignore rules, is in the build stage's parent and in no image.
    expect(stageLines('builder').some(l => /^RUN\b.*apt-get install .*\bgit\b/.test(l))).toBe(true)
    for (const shipped of ['runtime', 'ops', 'source']) expect({ stage: shipped, git: stageLines(shipped).filter(l => /\bapt-get\b/.test(l)) }).toEqual({ stage: shipped, git: [] })
  })

  it('the workspace image only waits, and only the default target starts a server from source', () => {
    const ops = stageLines('ops')
    for (const line of ['WORKDIR /app', 'USER bun', 'ENTRYPOINT ["/usr/bin/tini", "--"]', 'CMD ["sleep", "infinity"]', 'LABEL lgr.target="ops" lgr.commit="${LGR_COMMIT}"']) expect(ops).toContain(line)
    expect(ops.filter(l => l.startsWith('CMD'))).toEqual(['CMD ["sleep", "infinity"]'])
    const source = stageLines('source')
    for (const line of ['WORKDIR /app/packages/api', 'CMD ["bun", "run", "start"]', 'LABEL lgr.target="source"']) expect(source).toContain(line)
  })
})
