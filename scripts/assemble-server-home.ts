#!/usr/bin/env bun
/**
 * A master's home, ready to package (FR-20.10, plan step P1-7): what the MSI, the .deb and the
 * tarball install, laid out as `lgr-server` expects it (`packages/server/src/config.rs`):
 *
 *   lgr-server[.exe]      the supervisor (built and, on Windows, signed before this runs)
 *   bin/bun[.exe]         the runtime, pinned by packages/server/runtime.lock.json
 *   bin/mongod[.exe]      the database, the same
 *   bin/*.dll             on Windows, the VC++ runtime mongod links (app-local, as roomler ships it)
 *   chrome/               chrome-headless-shell, pinned by packages/server/pdf-browser.lock.json
 *   tools/                on Windows, what it reads a PDF with, pinned by packages/server/pdf-tools.lock.json; on
 *                         macOS the same programs, by pdf-tools-macos.lock.json
 *   fonts/                on macOS, the two faces the documents print in, pinned by fonts.lock.json
 *   package/              `bun run build:server`'s output (dist/lgr-server)
 *   licences/             mongod's SSPL and notices and where its source is; the PDF tools' and their
 *                         source; Chrome's are in chrome/
 *   HOME.json             what this home is: version, commit, target, SUPTO version, what it carries, and the
 *                         five lines of its release (FR-20.126, below)
 *
 *   bun scripts/assemble-server-home.ts --target windows-x64 --version 0.1.0 \
 *     --server-bin packages/server/target/release/lgr-server.exe --package dist/lgr-server \
 *     --crt <dir with msvcp140.dll, vcruntime140.dll, vcruntime140_1.dll> --out dist/home
 *
 * `--codesign <identity>` (macOS, on a Mac): every program and library of the home is signed by
 * `packaging/macos/sign-home.sh` before it is counted, `-` for a build with test keys (FR-20 B27).
 *
 * ⚠ It assembles, it does not build: a step after the signing must never rebuild the supervisor.
 * ⚠ Nothing of a home may be signed after this: HOME.json counts its bytes, and a signature adds some.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fetchFonts } from './fetch-fonts.ts'
import { fetchPdfTools } from './fetch-pdf-tools.ts'
import { TARGETS, fetchServerRuntime, readRuntimeLock, type Target } from './fetch-server-runtime.ts'

const ROOT = resolve(import.meta.dir, '..')
const MARKER = 'HOME.json'
const CRT = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']
/** Chrome for Testing's platform for each target. None for Linux ARM: that master names a browser. */
const CHROME: Record<Target, string | null> = { 'windows-x64': 'win64', 'linux-x64': 'linux', 'linux-arm64': null, 'macos-arm64': 'mac_arm' }

/**
 * FR-20 B47 (FR-20.126): the release file, `packages/server/release.json`, where a person writes the last four of a
 * release's five lines: the oldest supervisor its API runs under (`oldestSupervisor`) and the oldest API its supervisor
 * starts (`oldestApi`), each raised only by a change that an older one does not understand
 * (`packages/tests/src/unit/supervisor-api-talk.test.ts` fails when what they say to each other changes); the oldest version that reads what it writes while it is not settled (`readsBack`; with no
 * other word, the release before), and the oldest desktop app it needs (`oldestDesktop`, `null` for none in
 * particular). Read whole or refused: a release is never cut without its five lines.
 *
 * ⚠ A written gate (B47 mend, F5): a release whose `oldestDesktop` is set is promoted on global
 * (`SERVER_RELEASE_VERSION`) only once every master runs 0.1.16, the first release built with B47, or later. Only a
 * B47 helper and gate read the line; global's offer (`server-release.service.ts`) knows neither the line, which is
 * inside the signed bundle, nor the version of the master that asks, so a master from before B47 would install it
 * with a till below it. Check the masters' versions on global's node status (`homeVersion`) first; a master below
 * 0.1.16 updates to a release without the line first.
 */
export const RELEASE_FILE = join(ROOT, 'packages', 'server', 'release.json')

export interface ReleaseFile {
  oldestSupervisor: string
  oldestApi: string
  readsBack: string
  oldestDesktop: string | null
}

const VERSION = /^\d+\.\d+\.\d+$/

/** The release file, checked: its four keys, each a version (`oldestDesktop` may be null), and no other key. */
export function readReleaseFile(text: string = readFileSync(RELEASE_FILE, 'utf8')): ReleaseFile {
  const f = JSON.parse(text)
  const keys = Object.keys(f).sort().join(',')
  if (keys !== 'oldestApi,oldestDesktop,oldestSupervisor,readsBack') throw new Error(`${RELEASE_FILE} must say oldestSupervisor, oldestApi, readsBack and oldestDesktop, and nothing else (it says ${keys || 'nothing'})`)
  for (const line of ['oldestSupervisor', 'oldestApi', 'readsBack']) {
    if (typeof f[line] !== 'string' || !VERSION.test(f[line])) throw new Error(`${RELEASE_FILE}: ${line} is not a version N.N.N`)
  }
  if (f.oldestDesktop !== null && (typeof f.oldestDesktop !== 'string' || !VERSION.test(f.oldestDesktop))) {
    throw new Error(`${RELEASE_FILE}: oldestDesktop is neither null nor a version N.N.N`)
  }
  return { oldestSupervisor: f.oldestSupervisor, oldestApi: f.oldestApi, readsBack: f.readsBack, oldestDesktop: f.oldestDesktop }
}

/**
 * What a home says it is: the content of its `HOME.json`, which the supervisor and its update
 * helper read (`HomeManifest` in `packages/server/src/install.rs`). In a bundle it is inside the
 * signed bytes, so what it says is what counts.
 *
 * ⚠ The keys and their order are what every released home carries: a key is added, never renamed.
 */
export function homeManifest(of: {
  version: string
  target: Target
  /** The package's own manifest (`server-manifest.json`): where its source stood. */
  commit?: string
  commitDate?: string
  supto: string
  lock: ReturnType<typeof readRuntimeLock>
  /** The PDF browser's build, or null where a home carries none. */
  chrome: string | null
  /** FR-20.126: the release file's four lines ({@link readReleaseFile}). */
  release: ReleaseFile
  files: number
  bytes: number
}) {
  return {
    name: 'lgr-server',
    version: of.version,
    target: of.target,
    commit: of.commit,
    commitDate: of.commitDate,
    // FR-20.50 (P3-8c): the SUPTO version this source implements. The helper checks the offer's
    // claim against it: inside the signed bytes, it is the one that counts.
    supto: of.supto,
    bun: of.lock.bun.version,
    mongod: of.lock.mongod.version,
    // FR-20 P1-2: the compatibility versions that mongod opens. The update helper of the version
    // that runs refuses a bundle whose database would not open its data (`packages/server/src/fcv.rs`).
    mongodOpens: of.lock.mongod.opens,
    chrome: of.chrome,
    // FR-20.126, the five lines of a release, which the update helper of the version that runs judges
    // (`packages/server/src/install.rs#ReleaseLines`). The first is this build's own: its API knows how
    // to stand by and to take over (B51, B52), which `packages/tests/src/two-real` proves on two real ones: never true
    // without it. A person writes the others.
    apiKnowsStandby: true,
    oldestSupervisor: of.release.oldestSupervisor,
    oldestApi: of.release.oldestApi,
    readsBack: of.release.readsBack,
    oldestDesktop: of.release.oldestDesktop,
    files: of.files,
    bytes: of.bytes,
  }
}

function sizeOf(dir: string): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      const s = sizeOf(p)
      files += s.files
      bytes += s.bytes
    } else {
      files++
      bytes += statSync(p).size
    }
  }
  return { files, bytes }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const target = arg('--target') as Target | undefined
  const version = arg('--version')
  const serverBin = arg('--server-bin')
  const pkg = arg('--package') ?? join(ROOT, 'dist', 'lgr-server')
  const crt = arg('--crt')
  const out = arg('--out')
  if (!target || !TARGETS.includes(target) || !version || !/^\d+\.\d+\.\d+$/.test(version) || !serverBin || !out) {
    console.error(`usage: bun scripts/assemble-server-home.ts --target ${TARGETS.join('|')} --version N.N.N --server-bin <lgr-server> [--package dist/lgr-server] [--crt <dir>] [--codesign <identity>] --out <home>`)
    process.exit(2)
  }
  const windows = target.startsWith('windows')
  const macos = target === 'macos-arm64'
  const identity = arg('--codesign')
  if (identity && (!macos || process.platform !== 'darwin')) {
    console.error('--codesign signs a macOS home, on a Mac.')
    process.exit(2)
  }
  if (windows && !crt) {
    console.error('A Windows home carries the VC++ runtime mongod links: name its directory with --crt.')
    process.exit(2)
  }
  const home = resolve(out)
  // Refuse to delete anything that is not a previous home: `--out` is a path a person typed.
  if (existsSync(home) && readdirSync(home).length && !existsSync(join(home, MARKER))) {
    console.error(`${home} exists and is not a server home (no ${MARKER}). Choose another --out.`)
    process.exit(1)
  }
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })

  const manifest = JSON.parse(readFileSync(join(resolve(pkg), 'server-manifest.json'), 'utf8'))
  if (manifest.dirty) console.warn('⚠ the package was built from a DIRTY working tree: not a release')

  const exe = join(home, windows ? 'lgr-server.exe' : 'lgr-server')
  cpSync(resolve(serverBin), exe)
  if (!windows) chmodSync(exe, 0o755)
  cpSync(resolve(pkg), join(home, 'package'), { recursive: true })
  await fetchServerRuntime(target, home, arg('--cache'))
  if (windows) {
    for (const dll of CRT) {
      const from = join(resolve(crt!), dll)
      if (!existsSync(from)) throw new Error(`${dll} is not in ${crt}`)
      cpSync(from, join(home, 'bin', dll))
    }
  }
  const chrome = CHROME[target]
  if (chrome) {
    const r = Bun.spawnSync(['bun', join(ROOT, 'scripts', 'fetch-pdf-browser.ts'), '--platform', chrome, '--out', home], { stdout: 'inherit', stderr: 'inherit' })
    if (r.exitCode !== 0) throw new Error('fetch-pdf-browser failed')
  }

  // FR-20.88: on Linux the distribution's, which the .deb depends on.
  if (windows) await fetchPdfTools(home)
  if (macos) {
    await fetchPdfTools(home, undefined, true, 'macos-arm64')
    await fetchFonts(home)
  }
  // The last change to a file of the home: what follows counts them.
  if (identity) {
    const r = Bun.spawnSync(['/bin/bash', join(ROOT, 'packages', 'server', 'packaging', 'macos', 'sign-home.sh'), home, identity], { stdout: 'inherit', stderr: 'inherit' })
    if (r.exitCode !== 0) throw new Error('sign-home failed')
  }

  const lock = readRuntimeLock()
  const pdf = JSON.parse(readFileSync(join(ROOT, 'packages', 'server', 'pdf-browser.lock.json'), 'utf8'))
  const { files, bytes } = sizeOf(home)
  writeFileSync(join(home, MARKER), JSON.stringify(homeManifest({
    version,
    target,
    commit: manifest.commit,
    commitDate: manifest.commitDate,
    supto: JSON.parse(readFileSync(join(ROOT, 'packages', 'config', 'src', 'supto.json'), 'utf8')).version,
    lock,
    chrome: chrome ? pdf.buildId : null,
    release: readReleaseFile(),
    files: files + 1,
    bytes,
  }), null, 2) + '\n')
  console.log(`Assembled ${home}: ${target}, ${version}, ${files + 1} files, ${(bytes / 1e6).toFixed(0)} MB`)
}
