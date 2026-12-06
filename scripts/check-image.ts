#!/usr/bin/env bun
/**
 * `bun scripts/check-image.ts <dir> [--against <package dir>]`: is this what the cloud's image may hold?
 *
 * `<dir>` is the image's `/app`, copied out of it (`docker cp <container>:/app <dir>`). The image
 * production serves is the server package and the runtime it needs, and nothing else (FR-20 B03):
 *
 *   package/   `dist/lgr-server`, as the image's build stage built it. `check:package` passes on it,
 *              which also says it holds exactly the files its manifest lists.
 *   chrome/    the PDF browser a master prints with: the tree `packages/server/pdf-browser.lock.json`
 *              pins for Linux, file for file.
 *
 * Refused:
 *   - anything else under /app. A workspace, a `node_modules`, a script that is not in the package:
 *     nothing is in the image because a directory was copied into it (`layout`);
 *   - a part of a master's home the image has no use for (`IMAGE_LEAVES_OUT`): the cluster restarts
 *     the process, the database is its own StatefulSet, and Bun is the image's pinned base;
 *   - a package `check:package` refuses (`package`);
 *   - a browser that is not the locked tree (`browser`);
 *   - with `--against`: a package that is not the one that directory holds, by its manifest, file by
 *     file (`against`). The same commit builds the same bytes natively and in the image, so the
 *     cloud runs what a release carries.
 *
 * Prints every finding and exits 1, or exits 0 when there are none.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { checkPackage } from './check-package.ts'
import { readLock, treeDigest } from './fetch-pdf-browser.ts'
import { MANIFEST, REPO_ROOT, type ServerManifest } from './lib/server-package.ts'

/** Where the image keeps the package and the PDF browser, under /app: a master's home has both. */
export const IMAGE_PACKAGE_DIR = 'package'
export const IMAGE_BROWSER_DIR = 'chrome'

/**
 * What a master's home holds (scripts/assemble-server-home.ts) and the cloud's image leaves out,
 * each with what stands in its place. The check names them one by one, so that a later image that
 * starts to carry one fails with the reason, not with "unexpected file".
 */
export const IMAGE_LEAVES_OUT: Record<string, string> = {
  'lgr-server': 'the supervisor: the cluster restarts the process and rolls its updates',
  bin: 'the bundled Bun and database: Bun is the image\'s pinned base, the database its own StatefulSet',
  licences: 'the licences of what a home bundles: the image bundles none of it',
  'HOME.json': 'a home\'s own manifest: the image is not a home',
}

export interface ImageFinding {
  rule: 'layout' | 'leaves-out' | 'package' | 'browser' | 'against'
  path: string
  detail: string
}

const HEADER: (keyof ServerManifest)[] = ['name', 'format', 'commit', 'commitDate', 'dirty', 'testKeys', 'supto', 'bun', 'entries', 'scripts', 'ui']

/** Two packages by their manifests: every header field and every file's size and sha256. */
export function compareManifests(image: ServerManifest, pkg: ServerManifest): ImageFinding[] {
  const out: ImageFinding[] = []
  for (const key of HEADER) {
    const a = JSON.stringify(image[key]), b = JSON.stringify(pkg[key])
    if (a !== b) out.push({ rule: 'against', path: MANIFEST, detail: `${key}: the image says ${a}, the package ${b}` })
  }
  const theirs = new Map((pkg.files ?? []).map(f => [f.path, f]))
  const ours = new Set<string>()
  for (const f of image.files ?? []) {
    ours.add(f.path)
    const want = theirs.get(f.path)
    if (!want) out.push({ rule: 'against', path: f.path, detail: 'is in the image\'s package and not in the package' })
    else if (want.sha256 !== f.sha256 || want.size !== f.size) {
      out.push({ rule: 'against', path: f.path, detail: `differs: ${f.size} bytes ${f.sha256.slice(0, 12)} in the image, ${want.size} bytes ${want.sha256.slice(0, 12)} in the package` })
    }
  }
  for (const path of theirs.keys()) if (!ours.has(path)) out.push({ rule: 'against', path, detail: 'is in the package and not in the image\'s' })
  return out
}

export interface CheckImageOptions {
  /** A package directory to hold the image's against, file by file. */
  against?: string
  /** The repository the package is vetted against. */
  repo?: string
  /** The browser tree the image must hold (`sha256:<hex>`); the lock's Linux tree unless given. */
  browserDigest?: string
}

export async function checkImage(dir: string, opts: CheckImageOptions = {}): Promise<ImageFinding[]> {
  const findings: ImageFinding[] = []
  const add = (rule: ImageFinding['rule'], path: string, detail: string) => findings.push({ rule, path, detail })
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    add('layout', '.', 'is not a directory: copy the image\'s /app out first')
    return findings
  }

  for (const name of readdirSync(dir).sort()) {
    if (name === IMAGE_PACKAGE_DIR || name === IMAGE_BROWSER_DIR) continue
    if (name in IMAGE_LEAVES_OUT) add('leaves-out', name, `is ${IMAGE_LEAVES_OUT[name]}`)
    // The uploads volume's mount point, when the image was copied out of a container that had one.
    else if (name === 'uploads' && statSync(join(dir, name)).isDirectory() && readdirSync(join(dir, name)).length === 0) continue
    else add('layout', name, 'is neither the package nor the PDF browser: nothing else belongs under /app')
  }

  const pkg = join(dir, IMAGE_PACKAGE_DIR)
  if (!existsSync(join(pkg, MANIFEST))) add('package', IMAGE_PACKAGE_DIR, `has no ${MANIFEST}: the image holds no server package`)
  else {
    for (const f of checkPackage(pkg, { repo: opts.repo ?? REPO_ROOT })) add('package', `${IMAGE_PACKAGE_DIR}/${f.path}`, `${f.rule}: ${f.detail}`)
    if (opts.against) {
      const theirs = join(opts.against, MANIFEST)
      if (!existsSync(theirs)) add('against', opts.against, `has no ${MANIFEST}: not a package to hold the image against`)
      else findings.push(...compareManifests(JSON.parse(readFileSync(join(pkg, MANIFEST), 'utf8')), JSON.parse(readFileSync(theirs, 'utf8'))))
    }
  }

  const browser = join(dir, IMAGE_BROWSER_DIR)
  if (!existsSync(browser)) add('browser', IMAGE_BROWSER_DIR, 'is missing: the image could print no PDF')
  else {
    const want = opts.browserDigest ?? readLock().tree.linux
    const got = await treeDigest(browser)
    if (got.digest !== want) add('browser', IMAGE_BROWSER_DIR, `is ${got.digest} (${got.files} files), the lock says ${want}`)
  }
  return findings
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
  const against = value('--against')
  const dirArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--against')
  if (!dirArg) {
    console.error('usage: bun scripts/check-image.ts <the image\'s /app, copied out> [--against <package dir>]')
    process.exit(2)
  }
  const dir = resolve(dirArg)
  const findings = await checkImage(dir, { against: against ? resolve(against) : undefined })
  for (const f of findings) console.log(`${f.rule.padEnd(11)} ${f.path}: ${f.detail}`)
  if (findings.length) {
    console.log(`\n${findings.length} finding(s): ${dir} is not what the image may hold.`)
    process.exit(1)
  }
  const manifest: ServerManifest = JSON.parse(readFileSync(join(dir, IMAGE_PACKAGE_DIR, MANIFEST), 'utf8'))
  console.log(`${dir}: the package of ${manifest.commit.slice(0, 12)} (${manifest.files.length} files) and the locked PDF browser, nothing else.${against ? ` The same package as ${against}, file by file.` : ''}`)
}
