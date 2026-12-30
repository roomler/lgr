import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { toolsEnv } from 'services/biz/doc-import/local-extract'
import { readFontsLock } from '../../../../scripts/fetch-fonts.ts'
import { macosToolsNotice, missingOnMacos, placed, readPdfToolsLock } from '../../../../scripts/fetch-pdf-tools.ts'
import { readMachO } from '../../../../scripts/lib/macho.ts'

/**
 * FR-20.148 (B27): the macOS server's package, as far as any machine can hold it. What only a Mac can say (the
 * signatures, an install, a start, an upgrade) is `packaging/macos/check-pkg.sh` and `test-install.sh`, in the
 * release workflow's `macos` and `macos-test`.
 */

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const text = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8').replace(/\r\n/g, '\n')
const packaging = (name: string) => text('packages', 'server', 'packaging', 'macos', name)
/** A script without its comments: what it does. */
const does = (name: string) => packaging(name).split('\n').filter(l => !/^\s*#/.test(l)).join('\n')
const scratch = mkdtempSync(join(tmpdir(), 'lgr-macos-package-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** The least 64-bit macOS file: its processor, the oldest macOS it runs on, what it loads and where it looks. */
function macho({ cpu = 0x0100000c, minos = [11, 0], loads = [] as string[], rpaths = [] as string[] } = {}): Buffer {
  const named = (command: number, at: number, name: string) => {
    const b = Buffer.alloc(Math.ceil((at + name.length + 1) / 8) * 8)
    b.writeUInt32LE(command, 0)
    b.writeUInt32LE(b.length, 4)
    b.writeUInt32LE(at, 8)
    b.write(name, at)
    return b
  }
  const build = Buffer.alloc(24)
  build.writeUInt32LE(0x32, 0)
  build.writeUInt32LE(24, 4)
  build.writeUInt32LE(1, 8)
  build.writeUInt32LE((minos[0]! << 16) | (minos[1]! << 8), 12)
  const commands = [build, ...loads.map(l => named(0xc, 24, l)), ...rpaths.map(r => named(0x8000001c, 12, r))]
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(cpu, 4)
  header.writeUInt32LE(commands.length, 16)
  return Buffer.concat([header, ...commands])
}

describe('what a Mac\'s home is pinned to', () => {
  const tools = readPdfToolsLock('macos-arm64')
  const windows = readPdfToolsLock()

  it('reads PDFs with the versions the Windows server does, so a bump of one is a bump of both', () => {
    for (const name of ['poppler', 'tesseract', 'leptonica']) {
      const version = (lock: typeof tools) => lock.packages.find(p => p.name === name)?.version
      expect(version(tools), name).toBe(version(windows)!)
    }
    expect(tools.packages.flatMap(p => p.files.map(f => basename(placed(f).name))).filter(f => !f.endsWith('.dylib')).sort())
      .toEqual(['pdfinfo', 'pdftoppm', 'pdftotext', 'tesseract'])
    expect(tools.packages.map(p => p.tessdata).filter(Boolean)).toEqual(['share/tessdata/bul.traineddata'])
  })

  it('names each part, its checksum and its licence, and ships the source of one under the GPL, the LGPL or the MPL', () => {
    const notice = macosToolsNotice(tools)
    for (const p of tools.packages) {
      expect(p.sha256, p.name).toMatch(/^[0-9a-f]{64}$/)
      expect(p.url, p.name).toMatch(/^https:\/\/conda\.anaconda\.org\/conda-forge\/(osx-arm64|noarch)\//)
      // SQLite is in the public domain: its package has no text to ship.
      expect(p.licences.length > 0, p.name).toBe(p.licence !== 'blessing')
      expect(!!p.source, p.name).toBe(/GPL|MPL/.test(p.licence))
      expect(notice).toContain(`${p.name} ${p.version}  (${p.licence})`)
    }
    // Their signatures are changed, so the notice never says what the Windows one does.
    expect(notice).not.toContain('unmodified')
  })

  it('carries both faces the documents print in, with their licences', () => {
    const fonts = readFontsLock().families
    expect(fonts.map(f => f.name)).toEqual(['dejavu', 'liberation'])
    for (const f of fonts) {
      expect(f.sha256, f.name).toMatch(/^[0-9a-f]{64}$/)
      expect(f.licences.length, f.name).toBeGreaterThan(0)
      expect(f.files.every(x => x.endsWith('.ttf')), f.name).toBe(true)
    }
  })
})

describe('a program for a Mac, read on any machine', () => {
  it('says its processor, its oldest macOS, what it loads and where it looks', () => {
    const lib = '/usr/lib/libSystem.B.dylib'
    expect(readMachO(macho({ minos: [13, 3], loads: ['@rpath/libz.dylib', lib], rpaths: ['@loader_path/../lib'] })))
      .toEqual({ arm64: true, minos: '13.3', loads: ['@rpath/libz.dylib', lib], rpaths: ['@loader_path/../lib'] })
    expect(() => readMachO(Buffer.alloc(64))).toThrow('not a 64-bit macOS program')
  })

  it('refuses a tool a clean Mac could not start', () => {
    const tools = join(scratch, 'tools')
    for (const d of ['bin', 'lib']) mkdirSync(join(tools, d), { recursive: true })
    const put = (f: string, of: Parameters<typeof macho>[0]) => writeFileSync(join(tools, f), macho(of))
    put('lib/libgood.dylib', { loads: ['/usr/lib/libSystem.B.dylib'] })
    put('bin/pdfinfo', { loads: ['@rpath/libgood.dylib'], rpaths: ['@loader_path/../lib/'] })
    expect(missingOnMacos(tools)).toEqual([])
    put('bin/pdftotext', { loads: ['@rpath/libgone.dylib', '/opt/homebrew/lib/libx.dylib'], rpaths: ['@loader_path/../lib'] })
    put('bin/pdftoppm', { loads: ['@rpath/libgood.dylib'], rpaths: ['/build/lib'] })
    put('bin/tesseract', { cpu: 0x01000007, minos: [14, 0] })
    expect(missingOnMacos(tools).sort()).toEqual([
      'pdftoppm does not look in tools/lib',
      'pdftotext needs /opt/homebrew/lib/libx.dylib', 'pdftotext needs @rpath/libgone.dylib',
      'tesseract is not for Apple silicon', 'tesseract needs macOS 14.0',
    ])
  })

  it('tells the tools of a Mac\'s home where their data is, and any other tools nothing', () => {
    const tools = join(scratch, 'home-tools')
    expect(toolsEnv(tools)).toBeUndefined()
    expect(toolsEnv('')).toBeUndefined()
    for (const d of [['share', 'tessdata'], ['etc']]) mkdirSync(join(tools, ...d), { recursive: true })
    writeFileSync(join(tools, 'etc', 'fonts.conf'), '')
    expect(toolsEnv(tools)).toMatchObject({ TESSDATA_PREFIX: join(tools, 'share', 'tessdata'), FONTCONFIG_FILE: join(tools, 'etc', 'fonts.conf') })
  })
})

describe('the scripts of the .pkg', () => {
  it('refuse a machine by the numbers the supervisor itself uses, on a first install alone', () => {
    const rust = text('packages', 'server', 'src', 'preflight.rs')
    const bytes = (name: string) => {
      const [, n, by] = new RegExp(`pub const ${name}: u64 = (\\d+) << (\\d+);`).exec(rust)!
      return Number(n) * 2 ** Number(by)
    }
    const script = does('scripts/preinstall')
    expect(script).toContain(`MIN_RAM_KIB=${bytes('MIN_USABLE_RAM') / 1024}\n`)
    expect(script).toContain(`MIN_FREE_KIB=${bytes('MIN_FREE_DISK') / 1024}\n`)
    expect(script.indexOf('[ -e /opt/lgr-server/update/state.json ] && exit 0')).toBeLessThan(script.indexOf('hw.memsize'))
    expect(script).toContain('[ -e /opt/lgr-server/update/state.json ] && exit 0')
  })

  it('start nothing, and leave the account, the folders and the LaunchDaemons to the supervisor', () => {
    const steps = does('scripts/postinstall').split('\n').filter(Boolean)
    expect(steps).toEqual([
      'set -e',
      'ROOT=/opt/lgr-server',
      '[ -e "$ROOT/update/state.json" ] || /bin/launchctl disable system/ai.lgrai.server',
      '"$ROOT/installer/lgr-server" update install-bundle',
      '"$ROOT/installer/lgr-server" service install --no-start',
      'exit 0',
    ])
    for (const name of ['scripts/preinstall', 'scripts/postinstall', 'uninstall.sh', 'build-pkg.sh']) expect(does(name), name).not.toMatch(/\b(chown|chmod)\b/)
    // A definition in the payload would be there, and start at a boot, before the server is disabled.
    expect(does('build-pkg.sh')).not.toContain('LaunchDaemons')
  })

  it('remove the data, the account and the node key\'s secret only when they are asked to', () => {
    const script = does('uninstall.sh')
    const purge = script.indexOf('if [ "$purge" = 1 ]; then')
    expect(purge).toBeGreaterThan(-1)
    for (const gone of ['rm -rf "$DATA"', 'security delete-generic-password -s "$LABEL.node-key"', 'dscl . -delete "/Users/$USER_NAME"']) {
      expect(script.split(gone).length, gone).toBe(2)
      expect(script.indexOf(gone), gone).toBeGreaterThan(purge)
    }
    expect(text('packages', 'server', 'src', 'keychain.rs')).toContain('"ai.lgrai.server.node-key"')
  })
})

describe('the release workflow\'s Macs', () => {
  interface Step { name?: string; id?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> }
  const workflow = text('.github', 'workflows', 'server-release.yml')
  const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { needs?: string | string[]; if?: string; environment?: string; steps: Step[] }> }).jobs
  const at = (name: string) => {
    const i = jobs.macos!.steps.findIndex(s => s.name === name || s.id === name)
    expect(i, name).toBeGreaterThan(-1)
    return i
  }

  it('give a pull request no environment, and stop one that could read a secret of Apple\'s before anything is built', () => {
    expect(jobs.macos!.environment).toBe("${{ github.event_name != 'pull_request' && 'release' || '' }}")
    for (const job of ['macos-wanted', 'macos-test']) {
      expect(jobs[job]!.environment, job).toBeUndefined()
      expect(JSON.stringify(jobs[job]), job).not.toContain('secrets.')
    }
    const guard = at('Apple\'s secrets are here for a signed build alone')
    expect(guard).toBeLessThan(at('Build the supervisor'))
    const named = (steps: Step[]) => new Set([...JSON.stringify(steps).matchAll(/secrets\.([A-Z0-9_]+)/g)].map(m => m[1]))
    const later = jobs.macos!.steps.filter((_, i) => i !== guard)
    expect([...named(later)].sort()).toEqual([...named([jobs.macos!.steps[guard]!])].sort())
    for (const s of later.filter(s => named([s]).size)) expect(s.if, s.name).toBe("steps.v.outputs.sign == 'true'")
  })

  it('sign, then count and pack, then notarise and staple, and only then take the checksums of what ships', () => {
    const order = ['The publisher\'s certificates', 'Assemble the home, and sign it', 'The package and the update bundle', 'Notarise and staple the package', 'The package holds its home, file by file', 'Checksums', 'made'].map(at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    const assemble = text('scripts', 'assemble-server-home.ts')
    expect(assemble.indexOf("'sign-home.sh')")).toBeLessThan(assemble.lastIndexOf('homeManifest({'))
    expect(assemble.indexOf("'sign-home.sh')")).toBeGreaterThan(-1)
  })

  it('hold a signed release back until the package was installed, unless its dispatch left the Mac out', () => {
    expect(jobs.sign!.needs).toEqual(expect.arrayContaining(['macos-wanted', 'macos', 'macos-test']))
    expect(jobs.sign!.if).toContain("(needs.macos-wanted.outputs.run == 'false' ||")
    expect(jobs.sign!.if).toContain("(needs.macos.result == 'success' && needs.macos-test.result == 'success'))")
  })
})
