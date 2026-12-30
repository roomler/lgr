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
    // Nor that a rebuilt library is only put in its place: a program of the publisher's refuses it.
    expect(notice).toContain('codesign --force --sign - <program>')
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
    expect(script.match(/^ *purge=.*$/gm)).toEqual(['purge=0'])
    expect(script).toContain('  --purge) purge=1 ;;')
    const purge = script.indexOf('if [ "$purge" = 1 ]; then')
    expect(purge).toBeGreaterThan(-1)
    for (const gone of ['rm -rf "$DATA"', 'security delete-generic-password -s "$LABEL.node-key"', 'dscl . -delete "/Users/$USER_NAME"']) {
      expect(script.split(gone).length, gone).toBe(2)
      expect(script.indexOf(gone), gone).toBeGreaterThan(purge)
    }
    expect(text('packages', 'server', 'src', 'keychain.rs')).toContain('"ai.lgrai.server.node-key"')
  })

  it('delete no file of the server while part of it runs', () => {
    const script = does('uninstall.sh')
    const looks = script.indexOf('pgrep -u "$USER_NAME" -f "$ROOT/versions/"')
    expect(looks).toBeGreaterThan(script.indexOf('bootout'))
    expect(script.slice(looks, script.indexOf('/bin/rm -rf'))).toContain('exit 1')
  })

  it('leave the PDF browser of a signed build its just-in-time code and nothing else', () => {
    expect([...packaging('jit.entitlements').matchAll(/<key>([^<]+)<\/key>\s*<(\w+)\/>/g)].map(m => [m[1], m[2]])).toEqual([['com.apple.security.cs.allow-jit', 'true']])
    // The one line that turns the library check off stands in the block of a build with test keys.
    const sign = does('sign-home.sh')
    const off = sign.indexOf('disable-library-validation')
    expect(sign.split('disable-library-validation').length).toBe(2)
    expect(off).toBeGreaterThan(sign.indexOf('if [ "$identity" = - ]; then'))
    expect(off).toBeLessThan(sign.indexOf('\nelse\n'))
    expect(sign).toContain('[ "$identity" != - ] || args+=(--entitlements "$work/libs")')
  })

  it('need no log of Apple\'s once it accepted the package', () => {
    const script = does('notarize-pkg.sh')
    expect(script.indexOf('if [ -s "$work/log.json" ]; then')).toBeGreaterThan(script.indexOf('= Accepted ]'))
    expect(script.indexOf('if [ -s "$work/log.json" ]; then')).toBeLessThan(script.indexOf("jq '{status, issues"))
  })
})

// What only a Mac can answer is asked there. That it is asked at all, and that a "no" ends the run, is held here.
describe('the install test on a Mac', () => {
  const script = does('test-install.sh')
  /** The step between two of the script's own headings. */
  const step = (from: string) => {
    const start = script.indexOf(`say "${from}`)
    expect(start, from).toBeGreaterThan(-1)
    return script.slice(start, script.indexOf('\nsay "', start + 1))
  }

  it('prints with the version installed and with the one it is updated to', () => {
    expect(step('a page of Cyrillic')).toContain('\nprints "$version"\n')
    const update = step('updated by the bundle')
    expect(update).toContain('\nprints $updated\n')
    expect(update.indexOf('\nprints $updated\n')).toBeGreaterThan(update.indexOf('" good $updated'))
    const prints = script.slice(script.indexOf('\nprints() {'), script.indexOf('\n}\n', script.indexOf('\nprints() {')))
    for (const no of ['|| fail "the browser of $1 does not print"', '[[ "$back" == *"$words"* ]] || fail', '[[ "$faces" == *+DejaVuSans* ]] || fail']) expect(prints, no).toContain(no)
    expect(prints).not.toContain('--no-sandbox')
  })

  it('ends badly when the service\'s own browser did not print, at its first start or at any later one', () => {
    expect(step('started, as the guide says')).toContain("printed=$(sudo cat \"$data\"/logs/lgr-server.log | grep -E 'PDFs print with this browser|PDF browser' || true)")
    // Read after the last start that has a browser to try, and before the removal.
    const starts = script.indexOf("\nstarts=$(sudo grep -hE 'PDFs print with this browser|PDF browser' \"$data\"/logs/lgr-server.log || true)")
    expect(starts).toBeGreaterThan(script.indexOf('" serves $next'))
    expect(starts).toBeLessThan(script.indexOf('say "removed, the data kept"'))
    const end = script.slice(script.lastIndexOf('rm -rf "$work"'), script.indexOf('echo "PASSED"'))
    const verdicts = end.split('\n').filter(l => l.includes('|| {') && l.endsWith('exit 1; }'))
    for (const asked of [
      `[[ "$printed" == *'PDFs print with this browser, with its sandbox'* ]] || {`,
      `[[ "$starts" != *'the PDF browser does not print'* ]] || {`,
    ]) expect(verdicts.filter(l => l.startsWith(asked)).length, asked).toBe(1)
  })

  it('looks for the very words the server says', () => {
    const main = text('packages', 'server', 'src', 'main.rs')
    expect(main).toContain('"PDFs print with this browser, {mode}"')
    expect(text('packages', 'server', 'src', 'config.rs')).toContain('"with its sandbox"')
    expect(main).toContain('"the PDF browser does not print ')
  })

  it('takes an older LaunchDaemon and asks that the update brought its own', () => {
    const asked = step('an older version\'s definition')
    for (const line of ['-remove SessionCreate $plist', 'kickstart $job.update', 'definition up to date" up_to_date', 'LGR_LANE_KEPT raw', '[ "$(pid)" = "$before" ] || fail']) expect(asked, line).toContain(line)
  })
})

describe('the release workflow\'s Macs', () => {
  interface Step { name?: string; id?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> }
  const workflow = text('.github', 'workflows', 'server-release.yml')
  const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { needs?: string | string[]; if?: string; environment?: string; env?: Record<string, string>; outputs?: Record<string, string>; 'continue-on-error'?: string; steps: Step[] }> }).jobs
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

  it('are left out by a dispatch that says so, and never by a tag, which has no inputs', () => {
    const look = jobs['macos-wanted']!.steps.find(s => s.id === 'look')!
    expect(look.env!.OFF).toBe("${{ github.event_name == 'workflow_dispatch' && (!inputs.macos || inputs.test_keys) }}")
  })

  it('try it on two versions of macOS, which the guide names, and are not started again only once both have seen it', () => {
    const job = jobs['macos-test'] as unknown as { 'runs-on': string; strategy: { 'fail-fast': boolean; matrix: { include: Array<{ is: string; os: string }> } } }
    const macs = job.strategy.matrix.include
    expect(job['runs-on']).toBe('${{ matrix.os }}')
    expect(job.strategy['fail-fast']).toBe(false)
    expect(macs.map(m => m.is)).toEqual(['oldest', 'newest'])
    const versions = macs.map(m => m.os.replace(/^macos-/, ''))
    expect(Number(versions[0])).toBeLessThan(Number(versions[1]))
    expect(text('docs', 'guides', 'server-install.md')).toContain(`tried on macOS ${versions[0]} and ${versions[1]}`)
    expect(jobs['macos-test']!.steps.at(-1)!.with!.name).toBe('${{ needs.macos-wanted.outputs.marker }}-${{ matrix.is }}')
    expect(jobs['macos-wanted']!.steps.find(s => s.id === 'look')!.run).toContain('for mac in oldest newest; do')
  })

  it('cost a release its macOS package when they fail, said on its page, and no other file', () => {
    // Waited for, and not asked for.
    expect(jobs.sign!.needs).toEqual(expect.arrayContaining(['macos-wanted', 'macos', 'macos-test']))
    expect(jobs.sign!.if).not.toContain('macos')
    // A tag publishes a rehearsal only of a run that ended well (`adopt`); a pull request's Mac still fails it.
    for (const job of ['macos-wanted', 'macos', 'macos-test']) expect(jobs[job]!['continue-on-error'], job).toBe("${{ github.event_name != 'pull_request' }}")
    // The package goes along when every step of both passed: the outcome of each job's last one, never `result`.
    expect(jobs.sign!.env!.MACOS).toBe("${{ needs.macos.outputs.read == 'success' && needs.macos-test.outputs.oldest == 'success' && needs.macos-test.outputs.newest == 'success' && 1 || 0 }}")
    expect(jobs.macos!.outputs!.read).toBe('${{ steps.read.outcome }}')
    expect(jobs.macos!.steps.at(-1)!.id).toBe('read')
    // A name of its own for each Mac, said after the install: of one name, the last Mac to end would answer for both.
    expect(jobs['macos-test']!.outputs).toEqual({ oldest: '${{ steps.passed.outputs.oldest }}', newest: '${{ steps.passed.outputs.newest }}' })
    const tried = jobs['macos-test']!.steps
    const installed = tried.findIndex(s => s.run?.includes('test-install.sh'))
    expect(tried[installed + 1]).toMatchObject({ id: 'passed', run: 'echo "${{ matrix.is }}=success" >> "$GITHUB_OUTPUT"' })
    expect(tried[installed + 1]!.if).toBeUndefined()
    expect(tried.findIndex(s => s.name === 'The system accepts it')).toBeLessThan(installed)
    expect(JSON.stringify(tried.slice(installed + 1))).not.toContain('.result')
    // What a Mac that failed late left stays behind, and somebody is told.
    const sign = jobs.sign!.steps
    expect(sign.find(s => s.with?.path === 'release')!.with!.pattern).toBe("${{ env.MACOS == '1' && '{windows,linux,image,macos}' || '{windows,linux,image}' }}")
    expect(sign[0]).toMatchObject({ if: "env.MACOS == '0'", run: expect.stringContaining('::warning title=No macOS package::') })
  })
})

// Git Bash or a Linux: what a plain Windows calls bash is another machine's.
describe.skipIf(process.platform === 'win32' && !process.env.MSYSTEM)('the look at the installer certificate before a Mac needs it', () => {
  const dir = join(scratch, 'certs')
  const openssl = (...args: string[]) => {
    const ran = Bun.spawnSync(['openssl', ...args], { cwd: dir, env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
  }
  /** A .p12 as base64, sealed with `password`. */
  function p12(name: string, { kind = 'Developer ID Installer', team = '4TG7586MY5', days = '365', password = PASSWORD, seal = [] as string[] } = {}): string {
    mkdirSync(dir, { recursive: true })
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', days, '-keyout', `${name}.key`, '-out', `${name}.pem`, '-subj', `/UID=${team}/CN=${kind}: Somebody (${team})/OU=${team}/O=Somebody/C=BG`)
    openssl('pkcs12', '-export', '-inkey', `${name}.key`, '-in', `${name}.pem`, '-out', `${name}.p12`, '-passout', `pass:${password}`, ...seal)
    return readFileSync(join(dir, `${name}.p12`)).toString('base64')
  }
  const PASSWORD = 'a password nobody may read'
  function look(INSTALLER_P12: string, APP_P12 = ''): { ok: boolean; said: string } {
    const ran = Bun.spawnSync(['bash', join(ROOT, 'scripts', 'check-apple-installer-cert.sh').replaceAll('\\', '/')], { env: { ...process.env, INSTALLER_P12, APP_P12, CERT_PW: PASSWORD } })
    const said = ran.stdout.toString() + ran.stderr.toString()
    // Nothing of the certificate or its password, whatever happened.
    for (const secret of [PASSWORD, 'Somebody', INSTALLER_P12.slice(0, 40), 'BEGIN']) expect(said).not.toContain(secret)
    return { ok: ran.exitCode === 0, said }
  }

  it('takes the publisher\'s, and says when its file is of a kind a Mac may not read', () => {
    const good = p12('good')
    const app = p12('app', { kind: 'Developer ID Application' })
    expect(look(good, app)).toMatchObject({ ok: true, said: expect.stringContaining('of the same kind') })
    const other = p12('other', { seal: ['-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'] })
    expect(look(other, app)).toMatchObject({ ok: true, said: expect.stringContaining('::warning::') })
  }, 60_000)

  it('refuses each that would end a rehearsal', () => {
    for (const [file, why] of [
      [p12('locked', { password: 'another' }), 'does not open'],
      [p12('kind', { kind: 'Developer ID Application' }), 'is no "Developer ID Installer"'],
      [p12('team', { team: 'AAAAAAAAAA' }), 'not of the publisher\'s team'],
      [Buffer.from('no p12').toString('base64'), 'does not open'],
    ] as const) {
      const { ok, said } = look(file)
      expect(said, why).toContain(why)
      expect(ok, why).toBe(false)
    }
  }, 60_000)
})
