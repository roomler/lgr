#!/usr/bin/env bun
/**
 * `bun run build:server [--out <dir>]` — the server package (FR-20.26, plan step P0b-9).
 *
 * What a master runs, built from the committed lockfile and an explicit list of what goes in,
 * never `COPY . .`:
 *
 *   server-manifest.json   what it is: the commit, the Bun, the SUPTO version, its scripts and SPAs,
 *                          every file's sha256
 *   app/server.js          packages/api/src/unified.ts, bundled
 *   app/migrate.js         packages/migrations/src/cli.ts, bundled (`--status`, `--accept-changed`)
 *   app/scripts/<name>.js  the vetted scripts (`SCRIPT_ALLOW_LIST`), bundled
 *   app/<name>-<hash>.*    files a bundle imports (the PDF letterhead), beside it
 *   ui/web/                the built web app (FR-24.24). Run the server with `LGR_UI_ROOT=<package>/ui`.
 *
 * It copies the SPAs and does not build them: run `bun run build` first. `check-package.ts` then
 * says whether the result may ship. The same commit builds the same bytes, in whatever directory
 * it is built: the manifest carries the commit's date, not the build's, and no bundle carries the
 * path it was built at (`NO_BUILD_DIR`).
 *
 * The commit is read from the checkout. A tree without one (the image's build stage) is told by
 * its caller: `LGR_COMMIT`, `LGR_COMMIT_DATE`, `LGR_COMMIT_DIRTY` (`sourceIdentity`).
 *
 * Not in it: Chrome and the fonts (FR-20.25), and the supervisor that runs it. A master's home and
 * the cloud's image each add their own.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  ENTRIES, MANIFEST, REPO_ROOT, SCRIPT_ALLOW_LIST, UI_MODULES, describeFile, isTestKeysTree, listFiles, serverBuildOptions,
  sourceIdentity, suptoVersion,
  type ServerManifest,
} from './lib/server-package.ts'

const args = process.argv.slice(2)
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : undefined
const OUT = outArg ? join(process.cwd(), outArg) : join(REPO_ROOT, 'dist', 'lgr-server')

async function bundle(source: string, outdir: string, name: string): Promise<void> {
  const result = await Bun.build(serverBuildOptions(join(REPO_ROOT, source), outdir, name))
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    throw new Error(`bundling ${source} failed`)
  }
}

if (import.meta.main) {
  // Refuse to delete anything that is not a previous package: `--out` is a path a person typed.
  if (existsSync(OUT)) {
    const entries = readdirSync(OUT)
    if (entries.length && !entries.includes(MANIFEST)) {
      console.error(`${OUT} exists and is not a server package (no ${MANIFEST}). Choose another --out.`)
      process.exit(1)
    }
    rmSync(OUT, { recursive: true, force: true })
  }
  mkdirSync(OUT, { recursive: true })

  const missing = UI_MODULES.filter(m => !existsSync(join(REPO_ROOT, 'packages', m, 'dist', 'index.html')))
  if (missing.length) {
    console.error(`Not built: ${missing.map(m => `packages/${m}`).join(', ')}. Run \`bun run build\` first.`)
    process.exit(1)
  }

  // The bundler names every module in a comment by its path from the directory the build runs in.
  // Here, whatever directory this was started from, so the bytes do not depend on it.
  process.chdir(REPO_ROOT)
  for (const e of ENTRIES) await bundle(e.source, join(OUT, 'app'), e.name)
  for (const s of SCRIPT_ALLOW_LIST) await bundle(join('scripts', `${s}.ts`), join(OUT, 'app', 'scripts'), s)
  for (const m of UI_MODULES) cpSync(join(REPO_ROOT, 'packages', m, 'dist'), join(OUT, 'ui', m), { recursive: true })

  const { commit, commitDate, dirty } = sourceIdentity()
  // What the bundles embedded: the same file, read in the same run.
  const testKeys = isTestKeysTree()
  const manifest: ServerManifest = {
    name: 'lgr-server',
    format: 1,
    commit,
    commitDate,
    dirty,
    testKeys,
    supto: suptoVersion(),
    bun: { version: Bun.version, revision: Bun.revision },
    entries: Object.fromEntries(ENTRIES.map(e => [e.name, `app/${e.name}.js`])),
    scripts: [...SCRIPT_ALLOW_LIST],
    ui: [...UI_MODULES],
    files: listFiles(OUT).map(p => describeFile(OUT, p)),
  }
  writeFileSync(join(OUT, MANIFEST), JSON.stringify(manifest, null, 2) + '\n')

  const bytes = manifest.files.reduce((n, f) => n + f.size, 0)
  console.log(`Built ${relative(process.cwd(), OUT) || OUT}: ${manifest.files.length} files, ${(bytes / 1e6).toFixed(1)} MB, commit ${manifest.commit.slice(0, 12)}${dirty ? ' (DIRTY working tree: not a release)' : ''}${testKeys ? ' (a TEST build: it trusts keys named at run time, never a release)' : ''}`)
  for (const [name, path] of Object.entries(manifest.entries)) console.log(`  ${name.padEnd(8)} ${path} ${(statSync(join(OUT, path)).size / 1e6).toFixed(1)} MB`)
}
