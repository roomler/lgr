/**
 * The server package (FR-20.25, FR-20.26, plan step P0b-9): what `scripts/build-server.ts` builds
 * and `scripts/check-package.ts` checks. One module, so the two cannot disagree on what a package
 * is, and so the tests build a bundle exactly the way the package does.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { BuildConfig } from 'bun'

export const REPO_ROOT = join(import.meta.dir, '..', '..')

/** The package's own description of itself, at its root. */
export const MANIFEST = 'server-manifest.json'

/**
 * What a package does not carry.
 *
 * - mongodb's optional peer modules. The driver requires each inside a try/catch and does
 *   without, so a package carries none of them: no native code from a dependency's optional
 *   extras.
 * - `md-to-pdf`, the previous PDF renderer: only the parity test's reference now (the
 *   `PDF_RENDERER=md-to-pdf` switch is gone), and loaded by a dynamic `import()`. ⚠ Bundled, its
 *   `require.resolve("highlight.js")` was SOMETIMES compiled to the build machine's absolute
 *   path (`/home/runner/work/lgr/lgr/node_modules/.bun/highlight.js@…`) and sometimes left as
 *   is. The same commit then built different bytes (CI's reproducibility check, twice on
 *   2026-10-25), and a package built the first way named a directory that exists on no master.
 *   It was the bundle's only `require.resolve`.
 */
export const BUNDLE_EXTERNALS = [
  'kerberos', 'snappy', '@mongodb-js/zstd', 'mongodb-client-encryption',
  'gcp-metadata', 'socks', 'aws4', '@aws-sdk/credential-providers',
  'md-to-pdf',
]

/**
 * What a bundled CommonJS module reads as `__dirname`: a directory that exists nowhere.
 *
 * ⚠ Left alone, Bun.build writes the BUILD MACHINE's path of each such module into the bundle
 * (`var __dirname = "/home/runner/work/…/node_modules/.bun/pino@…/lib"`: pino and thread-stream, for
 * their worker files). The same commit then built other bytes in every directory it was built in,
 * so the package a release carries and the one the cloud's image builds could not be held against
 * each other; and a lookup beside that path worked on the machine that built the package and on
 * no machine that runs it. Now it fails the same way everywhere, the build's own boot included,
 * and names this directory when it does. `check-package.ts` refuses a bundle that still carries
 * such a line (`build-path`).
 */
export const NO_BUILD_DIR = '/lgr-server-bundle-has-no-dirname'

/** What Bun.build writes for a CommonJS module that was given its build path. */
export const BUILD_PATH_LINE = /^\s*var __(?:dirname|filename) = "/m

/**
 * Bun.build options for one server entry point, written to `outdir/<name>.js`.
 *
 * ⚠ `process.env.NODE_ENV` is defined as ITSELF, which keeps it a run-time read. Bun.build
 * otherwise replaces it with "development", even with `env: 'disable'`. Every production guard
 * then compiles to false: the bundle signs tokens with the committed development key instead of
 * refusing to start, and answers the Vite dev ports' CORS. Measured on the first bundle, whose
 * logger even took the pretty-printing transport and died on its worker.
 */
export function serverBuildOptions(entry: string, outdir: string, name: string): BuildConfig {
  return {
    entrypoints: [entry],
    target: 'bun',
    outdir,
    external: BUNDLE_EXTERNALS,
    define: {
      'process.env.NODE_ENV': 'process.env.NODE_ENV',
      __dirname: JSON.stringify(NO_BUILD_DIR),
      __filename: JSON.stringify(`${NO_BUILD_DIR}/module.js`),
    },
    // An imported file (the PDF letterhead) is copied next to the bundle that imports it.
    naming: { entry: `${name}.[ext]`, asset: '[name]-[hash].[ext]' },
    minify: false,
    sourcemap: 'none',
  }
}

/** The package's entry points, under `app/`. */
export const ENTRIES = [
  { name: 'server', source: 'packages/api/src/unified.ts' },
  { name: 'migrate', source: 'packages/migrations/src/cli.ts' },
  // Started by the server for each restore, by this name beside its own file (`bundle-rows.ts#reader`).
  { name: 'bundle-reader', source: 'packages/services/src/biz/backup/bundle-reader.ts' },
] as const

/**
 * The maintenance scripts a package carries, `lgr-server run-script <name>` on a master (FR-20.26).
 *
 * Vetted, and none of them writes an issued document: a tool that changes recorded sales is one a
 * seller may not be supplied with (ЗДДС чл. 118, ал. 14, т. 3). `check-package.ts` holds each to
 * that by reading its source and everything it imports. These write nomenclature only.
 *
 * Not here, on purpose:
 * - `seed-products`: its DEFAULT is `--clean`, which deletes the org's products and stock levels.
 *   It can come in once a master refuses `--clean`.
 * - `backup-crypto`: `keygen` writes the PRIVATE seal key, which never belongs on a server.
 */
export const SCRIPT_ALLOW_LIST = [
  'assign-din-tags',
  'backfill-price-tiers',
  'backfill-search-lowercase',
  'seed-din-catalog',
] as const

/** Scripts FR-20.26 names as never leaving the repository: they change issued documents. */
export const NEVER_PACKAGED = ['fix-imported-invoice-lines', 'migrate-invoice-numbering'] as const

/**
 * The SPAs a package serves, each in `ui/<name>/`, built from `packages/<name>/dist` (the server reads
 * `LGR_UI_ROOT`). FR-24.24: one, the web app, since FR-24.21 deleted the eight.
 */
export const UI_MODULES = ['web'] as const

/**
 * The names of the cloud's secrets: the keys of lgr-deploy's sealed `lgr-secret`, `mongodb-secret`
 * and `ocr-secret` (`k8s/base/sealed/`). Names only. A package that names one of them in a file it
 * carries (an `.env`, a manifest, a bundled config with a value) is refused. Masters boot without
 * any of the cloud's secrets (D-12). `unit/server-package.test.ts` compares this list with the
 * sealed secrets whenever lgr-deploy is checked out beside the repository.
 */
export const CLOUD_SECRET_NAMES = [
  'ANTHROPIC_API_KEY',
  'BACKUP_GOOGLE_DRIVE_CLIENT_SECRET',
  'BACKUP_GOOGLE_DRIVE_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKENS',
  'DESKTOP_TOKEN_SECRET',
  'DROPBOX_APP_SECRET',
  'FACEBOOK_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'IDP_SIGNING_KEY',
  'JWT_SECRET',
  'LICENCE_SIGNING_KEY',
  'LINKEDIN_CLIENT_SECRET',
  'MICROSOFT_CLIENT_SECRET',
  'MONGODB_URI',
  'MONGO_INITDB_DATABASE',
  'MONGO_INITDB_ROOT_PASSWORD',
  'MONGO_INITDB_ROOT_USERNAME',
  'NODE_TOKEN_SECRET',
  'ONEDRIVE_CLIENT_SECRET',
  'REPOINT_SIGNING_KEY',
  'SENDGRID_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'VERIFYVAT_TOKEN',
] as const

/** The models whose documents are issued documents, and their collections. */
export const ISSUED_DOCUMENT_MODELS = ['Invoice', 'POSTransaction', 'CashOrder'] as const
export const ISSUED_DOCUMENT_COLLECTIONS = ['invoices', 'postransactions', 'cashorders'] as const

export interface ManifestFile {
  path: string
  size: number
  sha256: string
}

export interface ServerManifest {
  name: 'lgr-server'
  format: 1
  commit: string
  /** The commit's own date, so the manifest carries no build clock and rebuilds are identical. */
  commitDate: string
  /** Built from a working tree with uncommitted changes: never a release. */
  dirty: boolean
  /**
   * A TEST build (`config/src/build-kind.json`, FR-20 plan F.4.4): it trusts licence and identity
   * keys named at run time. Never a release: `check-package.ts` refuses it.
   */
  testKeys: boolean
  /**
   * The SUPTO version the source implements (`config/src/supto.json`, FR-20.50). The cloud's deploy
   * reads it from the package that runs. Absent in a package built before 2026-12.
   */
  supto?: string
  bun: { version: string; revision: string }
  entries: Record<string, string>
  scripts: string[]
  ui: string[]
  files: ManifestFile[]
}

/** Whether the tree at `repo` makes a test build (`config/src/build-kind.json`, FR-20 plan F.4.4). */
export function isTestKeysTree(repo: string = REPO_ROOT): boolean {
  const kind = JSON.parse(readFileSync(join(repo, 'packages', 'config', 'src', 'build-kind.json'), 'utf8'))
  return kind?.testKeys === true
}

/** The SUPTO version the tree at `repo` implements (`config/src/supto.json`). */
export function suptoVersion(repo: string = REPO_ROOT): string {
  const version = JSON.parse(readFileSync(join(repo, 'packages', 'config', 'src', 'supto.json'), 'utf8'))?.version
  if (typeof version !== 'string' || !version) throw new Error('packages/config/src/supto.json names no SUPTO version')
  return version
}

const BUILD_KIND = 'packages/config/src/build-kind.json'

/** Whether `build-kind.json` is the commit's own, or the commit's with `testKeys` turned on and nothing else. */
function onlyTestKeysOn(repo: string, committed: () => string): boolean {
  const path = join(repo, BUILD_KIND)
  if (!existsSync(path)) return true // a tree without one: git's own word decides
  const lines = (s: string) => s.replaceAll('\r\n', '\n').trim()
  const here = lines(readFileSync(path, 'utf8'))
  const was = lines(committed())
  return here === was || here === was.replace('"testKeys": false', '"testKeys": true')
}

export interface SourceIdentity {
  commit: string
  commitDate: string
  dirty: boolean
}

/**
 * Where the source stood: the commit, its date, and whether the tree held more than the commit.
 *
 * A checkout says so itself. A tree that is not one is told by whoever made it: the image's build
 * stage is given the commit's files and never its `.git`, so the deploy script and CI pass
 * `LGR_COMMIT`, `LGR_COMMIT_DATE` (the commit's `%cI`) and, only when they copied a clean checkout
 * of that commit, `LGR_COMMIT_DIRTY=false`. Any other value of the last one is a dirty tree, said so.
 *
 * ⚠ In a checkout the three variables are not read at all: nobody talks a working tree into
 * another commit's name.
 *
 * A TEST build is still its commit's: the workflow turns `testKeys` on in its own checkout, which the manifest
 * says by itself. That one word, in that one file, is no other source; anything beside it is.
 */
export function sourceIdentity(repo: string = REPO_ROOT, env: Record<string, string | undefined> = process.env): SourceIdentity {
  if (existsSync(join(repo, '.git'))) {
    const git = (...a: string[]): string => {
      const r = Bun.spawnSync(['git', ...a], { cwd: repo })
      if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.toString()}`)
      return r.stdout.toString().trim()
    }
    return { commit: git('rev-parse', 'HEAD'), commitDate: git('log', '-1', '--format=%cI'), dirty: !['', `M ${BUILD_KIND}`].includes(git('status', '--porcelain')) || !onlyTestKeysOn(repo, () => git('show', `HEAD:${BUILD_KIND}`)) }
  }
  const commit = env.LGR_COMMIT ?? ''
  const commitDate = env.LGR_COMMIT_DATE ?? ''
  if (!/^[0-9a-f]{40}$/.test(commit) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(commitDate)) {
    throw new Error(
      `${repo} is not a git checkout, so the package cannot read which commit it is built from. `
      + 'Say so: LGR_COMMIT (the full sha) and LGR_COMMIT_DATE (`git log -1 --format=%cI`), '
      + 'as build arguments when this is the image\'s build.',
    )
  }
  return { commit, commitDate, dirty: env.LGR_COMMIT_DIRTY !== 'false' }
}

/** Every file under `dir`, as POSIX paths relative to it, sorted. */
export function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(relative(dir, p).split(sep).join('/'))
    }
  }
  walk(dir)
  return out.sort()
}

export function describeFile(root: string, path: string): ManifestFile {
  const bytes = readFileSync(join(root, path))
  return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}
