#!/usr/bin/env bun
/**
 * What a Windows server reads a PDF with (FR-20.88, FR-20 B33): poppler's `pdftotext`, `pdftoppm` and
 * `pdfinfo`, and tesseract with its Bulgarian data, the programs the cloud's reader runs
 * (`Dockerfile.ocr`) and the .deb depends on. Downloaded, checked against
 * `packages/server/pdf-tools.lock.json`, and laid out in a home:
 *
 *   tools/bin/                     the four programs and every library they load
 *   tools/bin/tessdata/            bul.traineddata, where tesseract looks beside itself
 *   licences/pdf-tools/<part>/     each part's own licence text
 *   licences/pdf-tools/source/     the source of each part under the GPL, the LGPL or the MPL, with the recipe it was built by
 *   licences/pdf-tools/README.txt  what each part is, its licence, and where it came from
 *
 *   bun scripts/fetch-pdf-tools.ts --out <home>      # into a home
 *   bun scripts/fetch-pdf-tools.ts --update-lock     # after a bump: the new digests of both
 *
 * `--target macos-arm64` with either: a Mac's, by `packages/server/pdf-tools-macos.lock.json` (FR-20 B27). There the
 * libraries are in `tools/lib/`, where the programs look for them (`@loader_path/../lib`), the Bulgarian data in
 * `tools/share/tessdata/`, and `tools/etc/fonts.conf` says where a Mac's fonts are.
 *
 * ⚠ Separate programs, called and never linked: poppler is under the GPL (taken here under version 3,
 * which its Apache-licensed libraries need).
 * ⚠ A library is pinned with what loads it. {@link missingImports} reads every import table, because a
 * build machine has DLLs a shop's clean Windows does not, and a program that starts there proves nothing.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { treeDigest } from './fetch-pdf-browser.ts'
import { archive, unpack } from './fetch-server-runtime.ts'
import { readMachO } from './lib/macho.ts'

export const PDF_TOOLS_LOCK = join(resolve(import.meta.dir, '..'), 'packages', 'server', 'pdf-tools.lock.json')
export const PDF_TOOLS_MACOS_LOCK = join(resolve(import.meta.dir, '..'), 'packages', 'server', 'pdf-tools-macos.lock.json')
/** The targets whose home carries them: a .deb depends on its distribution's. */
export type ToolsTarget = 'windows-x64' | 'macos-arm64'
export const PDF_PROGRAMS = ['pdftotext.exe', 'pdftoppm.exe', 'pdfinfo.exe', 'tesseract.exe']

export interface PdfToolsPackage {
  name: string
  version: string
  /** SPDX: the licence it ships under here. */
  licence: string
  url: string
  sha256: string
  /** What goes into `tools/`, by its path in the package; `[path, name]` when its users load it by another name. */
  files: (string | [string, string])[]
  tessdata?: string
  /** The licence texts, by their path in the package. */
  licences: string[]
  /** A text its licence asks for that the package leaves out (a NOTICE under the Apache licence), from the project itself. */
  notice?: { url: string; sha256: string }
  upstream: string
  /** Under the GPL, the LGPL or the MPL: the source, which ships too. `licences`: texts only it carries. */
  source?: { url: string; sha256: string; licences?: string[] }
}
/** `tree` pins all of `tools/`, `texts` all of `licences/pdf-tools/`. */
export interface PdfToolsLock { tree: string; texts: string; packages: PdfToolsPackage[] }

const lockFile = (target: ToolsTarget) => (target === 'macos-arm64' ? PDF_TOOLS_MACOS_LOCK : PDF_TOOLS_LOCK)

export function readPdfToolsLock(target: ToolsTarget = 'windows-x64'): PdfToolsLock {
  return JSON.parse(readFileSync(lockFile(target), 'utf8'))
}

/** A file of a part: where it stands in the package, and its name in `tools/`. */
export const placed = (f: string | [string, string]): { from: string; name: string } =>
  typeof f === 'string' ? { from: f, name: basename(f) } : { from: f[0], name: f[1] }

/** The DLLs a Windows program or library names in its import and delay-import tables (64-bit PE). */
export function importsOf(pe: Buffer): string[] {
  const header = pe.readUInt32LE(0x3c)
  const optional = header + 24
  if (pe.toString('latin1', header, header + 4) !== 'PE\0\0' || pe.readUInt16LE(optional) !== 0x20b) throw new Error('not a 64-bit Windows program')
  const sections = optional + pe.readUInt16LE(header + 20)
  const count = pe.readUInt16LE(header + 6)
  const at = (rva: number): number => {
    for (let i = 0; i < count; i++) {
      const s = sections + 40 * i
      const va = pe.readUInt32LE(s + 12)
      if (rva >= va && rva < va + pe.readUInt32LE(s + 16)) return rva - va + pe.readUInt32LE(s + 20)
    }
    throw new Error(`address ${rva} is in no section`)
  }
  const names: string[] = []
  // [data directory, size of a descriptor, where its DLL name stands]
  for (const [dir, size, name] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = pe.readUInt32LE(optional + 112 + 8 * dir)
    if (!rva) continue
    for (let d = at(rva); pe.readUInt32LE(d + name); d += size) {
      const n = at(pe.readUInt32LE(d + name))
      names.push(pe.toString('latin1', n, pe.indexOf(0, n)))
    }
  }
  return names
}

/** What every Windows 10 and Server 2019 has of its own. The C++ runtime (msvcp140, vcruntime140) is not in it. */
const WINDOWS = /^(kernel32|user32|gdi32|advapi32|shell32|ole32|oleaut32|ws2_32|wsock32|crypt32|bcrypt|secur32|iphlpapi|normaliz|wldap32|dnsapi|xmllite|ntdll|ucrtbase|api-ms-win-[a-z0-9-]+)\.dll$/i

/** Every import in `dir` that neither `dir` nor Windows has, as `<file> needs <dll>`. */
export function missingImports(dir: string): string[] {
  const files = readdirSync(dir).filter(f => /\.(exe|dll)$/i.test(f))
  const here = new Set(files.map(f => f.toLowerCase()))
  return files.flatMap(f => importsOf(readFileSync(join(dir, f)))
    .filter(d => !here.has(d.toLowerCase()) && !WINDOWS.test(d))
    .map(d => `${f} needs ${d}`))
}

/**
 * What keeps the tools of a Mac's home from starting on a clean Mac, as `<file> needs <library>`: a library that is
 * neither in `tools/lib` nor the system's own, and a file for another processor or for a macOS above `floor`.
 */
export function missingOnMacos(tools: string, floor = 13): string[] {
  const here = new Set(readdirSync(join(tools, 'lib')))
  const files = [...readdirSync(join(tools, 'bin')).map(f => join('bin', f)), ...[...here].map(f => join('lib', f))]
  return files.flatMap((f) => {
    const m = readMachO(readFileSync(join(tools, f)))
    const wrong = m.loads
      .filter(l => !/^\/(usr\/lib|System\/Library)\//.test(l) && !(l.startsWith('@rpath/') && here.has(l.slice('@rpath/'.length))))
      .map(l => `${basename(f)} needs ${l}`)
    // Each looks in tools/lib from where it stands: a program beside it, a library in it.
    const looks = f.startsWith('bin') ? '@loader_path/../lib' : '@loader_path'
    if (m.loads.some(l => l.startsWith('@rpath/')) && !m.rpaths.some(r => r.replace(/\/$/, '') === looks)) wrong.push(`${basename(f)} does not look in tools/lib`)
    if (!m.arm64) wrong.push(`${basename(f)} is not for Apple silicon`)
    if (!m.minos || Number(m.minos.split('.')[0]) > floor) wrong.push(`${basename(f)} needs macOS ${m.minos}`)
    return wrong
  })
}

/**
 * The fonts of a page that leaves its own out: the home's (`fonts/`) and the Mac's. ⚠ Helvetica, Times and Courier are
 * what a PDF may always leave out, and a Mac has its own of these: tesseract read a number in its Helvetica as two.
 */
const FONTS_CONF = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir prefix="relative">../../fonts</dir>
  <dir>/Library/Fonts</dir>
  <dir>/System/Library/Fonts</dir>
  <cachedir prefix="xdg">fontconfig</cachedir>
${[['Helvetica', 'Sans'], ['Times', 'Serif'], ['Courier', 'Mono']].map(([asked, face]) => `  <match target="pattern">
    <test name="family"><string>${asked}</string></test>
    <edit name="family" mode="assign" binding="strong"><string>Liberation ${face}</string></edit>
  </match>`).join('\n')}
</fontconfig>
`

/** The notice of a Mac's tools: {@link toolsNotice} is the Windows one, whose bytes its lock pins. */
export function macosToolsNotice(lock: PdfToolsLock): string {
  return [
    'The programs this server reads PDF files with, in tools/. LGR runs them as separate programs and',
    'is linked with none of them. Each part is the package named below, signed again for macOS by LGR\'s',
    'publisher and changed in nothing else. It ships under its own licence, whose text is in the directory',
    'of its name here.',
    '',
    'poppler is free software under the GNU General Public License, version 3. libiconv, libintl (of gettext), libglib',
    'and graphite2 are under the GNU Lesser General Public License. nss, nspr and the Public Suffix List in libpsl are',
    'under the Mozilla Public License, version 2.0 (https://mozilla.org/MPL/2.0/). Their source, with the recipe and the',
    'patches they were built by, is in source/ here: you may change it, rebuild it and replace the files in tools/.',
    'A program signed by the publisher loads no library of yours: sign the programs in tools/bin again too, with',
    '`codesign --force --sign - <program>`.',
    '',
    'Portions of this software are copyright (c) The FreeType Project (www.freetype.org). All rights reserved.',
    'This software is based in part on the work of the Independent JPEG Group.',
    'This product includes software developed by the OpenSSL Project for use in the OpenSSL Toolkit (https://www.openssl.org/).',
    '',
    ...partsOf(lock),
    '',
  ].join('\n')
}

const partsOf = (lock: PdfToolsLock) => lock.packages.flatMap(p => [`${p.name} ${p.version}  (${p.licence})`, `  files:   ${p.files.map(f => placed(f).name).join(', ')}${p.tessdata ? `, tessdata/${basename(p.tessdata)}` : ''}`, `  package: ${p.url}`, `           sha256 ${p.sha256}`, `  from:    ${p.upstream}`])

/** What the licences ask to be said, and where each part came from. */
export function toolsNotice(lock: PdfToolsLock): string {
  return [
    'The programs this server reads PDF files with, in tools/. LGR runs them as separate programs and',
    'is linked with none of them. Each part is unmodified from the package named below and ships under',
    'its own licence, whose text is in the directory of its name here.',
    '',
    'poppler is free software under the GNU General Public License, version 3, and libiconv under the',
    'GNU Lesser General Public License, version 2.1. libpsl holds the Public Suffix List, which is under the',
    'Mozilla Public License, version 2.0 (https://mozilla.org/MPL/2.0/). Their source, with the recipe and the',
    'patches they were built by, is in source/ here: you may change it, rebuild it and replace the files in tools/.',
    '',
    'Portions of this software are copyright (c) The FreeType Project (www.freetype.org). All rights reserved.',
    'This software is based in part on the work of the Independent JPEG Group.',
    'This product includes software developed by the OpenSSL Project for use in the OpenSSL Toolkit (https://www.openssl.org/).',
    '',
    ...partsOf(lock),
    '',
  ].join('\n')
}

/** The names in a tar. */
function members(tar: string): string[] {
  // ⚠ Windows' own bsdtar by its full path, as `unpack` takes it: Git's GNU tar reads `C:` as a host.
  const exe = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  const r = Bun.spawnSync([exe, '-tf', tar], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`${tar}: ${r.stderr.toString()}`)
  return r.stdout.toString().split(/\r?\n/)
}

/** Every file of the tools and of their licences, held to what the lock pins: one more, one less or another is refused. */
export async function pinnedTrees(home: string, lock: Pick<PdfToolsLock, 'tree' | 'texts'>, pinned = true): Promise<Pick<PdfToolsLock, 'tree' | 'texts'>> {
  const [tools, texts] = [await treeDigest(join(home, 'tools')), await treeDigest(join(home, 'licences', 'pdf-tools'))]
  if (pinned && tools.digest !== lock.tree) throw new Error(`the PDF tools are ${tools.digest}, the lock says ${lock.tree}: refusing them`)
  if (pinned && texts.digest !== lock.texts) throw new Error(`the licences of the PDF tools are ${texts.digest}, the lock says ${lock.texts}: refusing them`)
  console.log(`  pdf tools ${join(home, 'tools')}: ${tools.files} files, ${(tools.bytes / 1e6).toFixed(1)} MB; ${texts.files} licence and source files`)
  return { tree: tools.digest, texts: texts.digest }
}

/** The tools and their licences into `home`; refused unless both are the trees the lock pins. */
export async function fetchPdfTools(home: string, cache = join(homedir(), '.cache', 'lgr-pdf-tools'), pinned = true, target: ToolsTarget = 'windows-x64'): Promise<Pick<PdfToolsLock, 'tree' | 'texts'>> {
  const lock = readPdfToolsLock(target)
  const mac = target === 'macos-arm64'
  const bin = join(home, 'tools', 'bin')
  const tessdata = mac ? join(home, 'tools', 'share', 'tessdata') : join(bin, 'tessdata')
  const lib = mac ? join(home, 'tools', 'lib') : bin
  const licences = join(home, 'licences', 'pdf-tools')
  for (const d of [join(home, 'tools'), licences]) rmSync(d, { recursive: true, force: true })
  for (const d of [bin, lib, tessdata]) mkdirSync(d, { recursive: true })
  mkdirSync(join(licences, 'source'), { recursive: true })
  const work = mkdtempSync(join(tmpdir(), 'lgr-pdf-tools-'))
  try {
    for (const p of lock.packages) {
      const dir = join(work, p.name)
      mkdirSync(dir)
      // A .conda is a zip of two zstd tars: `pkg-*`, what it installs, and `info-*`, its licences and recipe.
      const build = basename(p.url, '.conda')
      const parts = { pkg: `pkg-${build}.tar.zst`, info: `info-${build}.tar.zst` }
      unpack(await archive(p, cache), Object.values(parts), dir)
      const wanted = [...p.files.map(f => placed(f).from), ...p.licences, ...(p.tessdata ? [p.tessdata] : [])]
      // Which of the two carries the licence texts differs from build to build.
      for (const part of ['pkg', 'info'] as const) {
        const tar = join(dir, `${part}.tar`)
        writeFileSync(tar, Bun.zstdDecompressSync(readFileSync(join(dir, parts[part]))))
        const has = new Set(members(tar))
        const here = wanted.filter(m => has.has(m))
        if (here.length) unpack(tar, here, dir)
      }
      for (const m of wanted) if (!existsSync(join(dir, m))) throw new Error(`${basename(p.url)} has no ${m}`)
      for (const { from, name } of p.files.map(placed)) cpSync(join(dir, from), join(name.endsWith('.dylib') ? lib : bin, name))
      if (p.tessdata) cpSync(join(dir, p.tessdata), join(tessdata, basename(p.tessdata)))
      const texts = p.licences.map(l => join(dir, l))
      if (p.source) {
        const source = await archive(p.source, cache)
        cpSync(source, join(licences, 'source', basename(new URL(p.source.url).pathname)))
        const recipe = join(licences, 'source', `${build}-recipe.tar.zst`)
        cpSync(join(dir, parts.info), recipe)
        // Its archive says 0600, and an installed home is root's: its source is for everyone to read.
        chmodSync(recipe, 0o644)
        if (p.source.licences) {
          unpack(source, p.source.licences, dir)
          texts.push(...p.source.licences.map(l => join(dir, l)))
        }
      }
      mkdirSync(join(licences, p.name))
      for (const t of texts) cpSync(t, join(licences, p.name, basename(t)))
      if (p.notice) cpSync(await archive(p.notice, cache), join(licences, p.name, basename(new URL(p.notice.url).pathname)))
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  if (mac) {
    mkdirSync(join(home, 'tools', 'etc'), { recursive: true })
    writeFileSync(join(home, 'tools', 'etc', 'fonts.conf'), FONTS_CONF)
  }
  writeFileSync(join(licences, 'README.txt'), mac ? macosToolsNotice(lock) : toolsNotice(lock))
  const missing = mac ? missingOnMacos(join(home, 'tools')) : missingImports(bin)
  if (missing.length) throw new Error(`the PDF tools would not start on a clean ${mac ? 'Mac' : 'Windows'}: ${missing.join(', ')}`)
  return pinnedTrees(home, lock, pinned)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const out = arg('--out')
  const target = (arg('--target') ?? 'windows-x64') as ToolsTarget
  if (target !== 'windows-x64' && target !== 'macos-arm64') {
    console.error('--target is windows-x64 or macos-arm64: a Linux server takes its distribution\'s tools')
    process.exit(2)
  }
  if (args.includes('--update-lock')) {
    const home = mkdtempSync(join(tmpdir(), 'lgr-pdf-tools-home-'))
    try {
      const { tree, texts } = await fetchPdfTools(home, arg('--cache'), false, target)
      writeFileSync(lockFile(target), readFileSync(lockFile(target), 'utf8').replace(/"tree": "[^"]*"/, `"tree": "${tree}"`).replace(/"texts": "[^"]*"/, `"texts": "${texts}"`))
      console.log(tree, texts)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  } else if (out) {
    await fetchPdfTools(resolve(out), arg('--cache'), true, target)
  } else {
    console.error('usage: bun scripts/fetch-pdf-tools.ts --out <home> | --update-lock  [--target windows-x64|macos-arm64] [--cache <dir>]')
    process.exit(2)
  }
}
