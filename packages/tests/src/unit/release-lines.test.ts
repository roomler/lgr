import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeManifest, readReleaseFile } from '../../../../scripts/assemble-server-home.ts'
import { readRuntimeLock } from '../../../../scripts/fetch-server-runtime.ts'

const ROOT = join(import.meta.dir, '..', '..', '..', '..')

/** `1.2.3` against `1.2.4`: negative when older. */
function order(a: string, b: string): number {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/**
 * FR-20 B47 (FR-20.126): a release's signed `HOME.json` carries five lines: its API knows standby, the oldest
 * supervisor its API runs under, the oldest API its supervisor starts, the oldest version that reads what it writes,
 * and the oldest desktop app it needs. A person writes the last four in `packages/server/release.json`, and the
 * release build writes all five (`scripts/assemble-server-home.ts`), where the update helper of the version that runs
 * reads them (`packages/server/src/install.rs#ReleaseLines`): the keys' names, spelled out on both sides, hold the two
 * ends together. A release is never cut without them: the file is read whole or refused.
 */
describe('the five lines of a release (FR-20.126)', () => {
  it('are written into every home, the first by the build, the others from the release file', () => {
    const release = readReleaseFile()
    const lock = readRuntimeLock()
    const written = JSON.parse(JSON.stringify(homeManifest({ version: '1.2.3', target: 'linux-x64', supto: '1', lock, chrome: null, release, files: 1, bytes: 1 })))
    expect(written).toMatchObject({ apiKnowsStandby: true, ...release })
    // `null` is written, not left out: the line is said, and says no desktop app in particular.
    expect('oldestDesktop' in written).toBe(true)
  })

  it('the release file names a version before the one this source builds as the oldest that reads what it writes', () => {
    const { readsBack } = readReleaseFile()
    const cargo = /^version = "(\d+\.\d+\.\d+)"/m.exec(readFileSync(join(ROOT, 'packages', 'server', 'Cargo.toml'), 'utf8'))![1]
    expect(order(readsBack, cargo)).toBeLessThan(0)
  })

  it('a release file without its four lines, or with one that is not a version, is refused', () => {
    expect(() => readReleaseFile('{"readsBack":"0.1.14"}')).toThrow(/must say oldestSupervisor, oldestApi, readsBack and oldestDesktop/)
    expect(() => readReleaseFile('{"oldestSupervisor":"0.1.18","oldestApi":"0.1.18","readsBack":"0.1.14","oldestDesktop":null,"more":1}')).toThrow(/and nothing else/)
    expect(() => readReleaseFile('{"oldestSupervisor":"0.1.18","oldestApi":"0.1.18","readsBack":"latest","oldestDesktop":null}')).toThrow(/readsBack is not a version/)
    expect(() => readReleaseFile('{"oldestSupervisor":null,"oldestApi":"0.1.18","readsBack":"0.1.14","oldestDesktop":null}')).toThrow(/oldestSupervisor is not a version/)
    expect(() => readReleaseFile('{"oldestSupervisor":"0.1.18","oldestApi":"0.1","readsBack":"0.1.14","oldestDesktop":null}')).toThrow(/oldestApi is not a version/)
    expect(() => readReleaseFile('{"oldestSupervisor":"0.1.18","oldestApi":"0.1.18","readsBack":"0.1.14","oldestDesktop":"0.2"}')).toThrow(/oldestDesktop is neither null nor a version/)
    expect(readReleaseFile('{"oldestSupervisor":"0.1.18","oldestApi":"0.1.18","readsBack":"0.1.14","oldestDesktop":"0.2.0"}')).toEqual({ oldestSupervisor: '0.1.18', oldestApi: '0.1.18', readsBack: '0.1.14', oldestDesktop: '0.2.0' })
  })
})
