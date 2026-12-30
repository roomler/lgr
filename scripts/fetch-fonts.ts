#!/usr/bin/env bun
/**
 * The faces a Mac prints LGR's documents in (FR-20 B27): DejaVu Sans and Liberation, which
 * `packages/reporting/src/pdf/house-style.ts` asks for first and macOS does not have. Downloaded, checked against
 * `packages/server/fonts.lock.json`, and placed in `<home>/fonts/`, each family's licence in
 * `<home>/licences/fonts/<family>/`. The .pkg installs them for the whole Mac, in `/Library/Fonts/LGR Server/`,
 * where the PDF browser finds them. On Linux the .deb depends on the distribution's packages of the same two.
 *
 *   bun scripts/fetch-fonts.ts --out <home>
 *
 * ⚠ Neither project publishes a checksum of its archive: the lock holds the sha256 of the file each one's own
 * release page serves, so another file under the same name is refused.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { archive, unpack } from './fetch-server-runtime.ts'

export const FONTS_LOCK = join(resolve(import.meta.dir, '..'), 'packages', 'server', 'fonts.lock.json')

export interface FontsLock {
  families: { name: string; version: string; licence: string; url: string; sha256: string; files: string[]; licences: string[] }[]
}

export function readFontsLock(): FontsLock {
  return JSON.parse(readFileSync(FONTS_LOCK, 'utf8'))
}

export async function fetchFonts(home: string, cache = join(homedir(), '.cache', 'lgr-fonts')): Promise<void> {
  const fonts = join(home, 'fonts')
  const licences = join(home, 'licences', 'fonts')
  for (const d of [fonts, licences]) rmSync(d, { recursive: true, force: true })
  mkdirSync(fonts, { recursive: true })
  const work = mkdtempSync(join(tmpdir(), 'lgr-fonts-'))
  try {
    for (const f of readFontsLock().families) {
      unpack(await archive(f, cache), [...f.files, ...f.licences], work)
      for (const file of f.files) cpSync(join(work, file), join(fonts, basename(file)))
      mkdirSync(join(licences, f.name), { recursive: true })
      for (const l of f.licences) cpSync(join(work, l), join(licences, f.name, basename(l)))
      console.log(`  fonts     ${f.name} ${f.version}: ${f.files.length} files`)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const out = arg('--out')
  if (!out) {
    console.error('usage: bun scripts/fetch-fonts.ts --out <home> [--cache <dir>]')
    process.exit(2)
  }
  await fetchFonts(resolve(out), arg('--cache'))
}
