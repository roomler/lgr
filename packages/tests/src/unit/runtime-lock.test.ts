import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { homeManifest } from '../../../../scripts/assemble-server-home.ts'
import { RUNTIME_LOCK, TARGETS, fetchServerRuntime, readRuntimeLock } from '../../../../scripts/fetch-server-runtime.ts'
import { captureRejection } from '../helpers/capture-rejection'

const ROOT = join(import.meta.dir, '..', '..', '..', '..')

/** "7.0.30" is of the release "7.0". */
const release = (version: string) => version.split('.').slice(0, 2).join('.')
const asNumbers = (a: string, b: string) => Number(a.split('.')[0]) - Number(b.split('.')[0]) || Number(a.split('.')[1]) - Number(b.split('.')[1])

/**
 * FR-20.10 and plan step P1-2: the Bun and the mongod a master is packaged with are pinned in
 * `packages/server/runtime.lock.json`, each archive by the sha256 its vendor publishes. This is the
 * lock's own test, as `pdf-browser.test.ts` is for the browser's: a bump that forgets a target, a
 * digest or the list of data the new mongod opens fails here, not on a master.
 *
 * NOTE: no `.rejects` / `.resolves` (they deadlock the suite on Windows).
 */
describe('the runtime a master is packaged with (FR-20.10, plan step P1-2)', () => {
  it('pins Bun and mongod for every target a server is built for, each archive by its sha256', () => {
    const lock = readRuntimeLock()
    const from = { bun: 'github.com', mongod: 'fastdl.mongodb.org' }
    for (const what of ['bun', 'mongod'] as const) {
      const pinned = lock[what]
      expect(pinned.version).toMatch(/^\d+\.\d+\.\d+$/)
      expect(Object.keys(pinned.targets).sort()).toEqual([...TARGETS].sort())
      for (const target of TARGETS) {
        const pin = pinned.targets[target]
        expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/)
        // Its vendor's own host, over https, and the archive of THIS version: a version raised
        // without its three archives is caught here.
        const url = new URL(pin.url)
        expect(url.protocol).toBe('https:')
        expect(url.hostname).toBe(from[what])
        expect(pin.url).toContain(pinned.version)
        // The one file taken out of the archive, named for the system it runs on.
        expect(pin.path).toMatch(new RegExp(`(^|/)${what}(\\.exe)?$`))
        expect(pin.path.endsWith('.exe')).toBe(target.startsWith('windows'))
      }
    }
    // Two targets never share an archive.
    for (const what of ['bun', 'mongod'] as const) {
      const digests = TARGETS.map(t => lock[what].targets[t].sha256)
      expect(new Set(digests).size).toBe(TARGETS.length)
    }
  })

  it('ships mongod with its licence texts and names where its source is (SSPL)', () => {
    const { mongod } = readRuntimeLock()
    expect(mongod.licence).toContain('SSPL')
    expect(mongod.licence).toContain(`r${mongod.version}`)
    for (const target of TARGETS) expect(mongod.targets[target].licences?.length ?? 0).toBeGreaterThan(0)
  })

  it('pins the Bun this repository is developed and tested with', () => {
    // A master runs the package on the pinned Bun: what the suite ran on has to be that one.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    expect(`bun@${readRuntimeLock().bun.version}`).toBe(pkg.packageManager)
  })

  it('says which data its mongod opens: oldest first, each once, its own release last', () => {
    const { version, opens } = readRuntimeLock().mongod
    expect(Array.isArray(opens) && opens.length > 0).toBe(true)
    for (const o of opens) expect(o).toMatch(/^\d+\.\d+$/)
    expect(opens.at(-1)).toBe(release(version))
    expect([...new Set(opens)].sort(asNumbers)).toEqual(opens)
  })

  it('hands that list to every bundle, where the update helper of an older version reads it', () => {
    // What the script writes into a home's HOME.json, built by the function the script calls. The
    // supervisor's own tests read the same two keys out of a manifest (`fcv.rs`, `helper.rs`): the
    // key's name, spelled out on both sides, is what holds the two ends together.
    const lock = readRuntimeLock()
    const manifest = homeManifest({ version: '1.2.3', target: 'linux-x64', commit: 'abc1234', commitDate: '2026-01-01', supto: '1', lock, chrome: null, release: { oldestSupervisor: '0.1.18', oldestApi: '0.1.18', readsBack: '1.2.2', oldestDesktop: null }, files: 3, bytes: 9 })
    const written = JSON.parse(JSON.stringify(manifest, null, 2))
    expect(written.mongod).toBe(lock.mongod.version)
    // Flat, as the lock has it: a list of releases, oldest first, the bundle's own last.
    expect(written.mongodOpens).toEqual(lock.mongod.opens)
    expect(written.mongodOpens.every((o: unknown) => typeof o === 'string')).toBe(true)
    // The keys of every released home, in the order they are written: one is added, never renamed.
    // FR-20 B47 (FR-20.126): the five lines of a release, after what it carries.
    expect(Object.keys(written)).toEqual(['name', 'version', 'target', 'commit', 'commitDate', 'supto', 'bun', 'mongod', 'mongodOpens', 'chrome', 'apiKnowsStandby', 'oldestSupervisor', 'oldestApi', 'readsBack', 'oldestDesktop', 'files', 'bytes'])
    expect(written).toMatchObject({ name: 'lgr-server', version: '1.2.3', target: 'linux-x64', bun: lock.bun.version, chrome: null, files: 3, bytes: 9 })
  })

  it('is the file the fetcher reads, and nothing in it is a secret or a moving tag', () => {
    const text = readFileSync(RUNTIME_LOCK, 'utf8')
    expect(JSON.parse(text)).toEqual(readRuntimeLock() as any)
    expect(text).not.toMatch(/latest|nightly|canary/i)
  })

  it('refuses an archive that is not the pinned bytes, and keeps nothing of it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lgr-runtime-lock-'))
    const real = globalThis.fetch
    const asked: string[] = []
    globalThis.fetch = (async (url: unknown) => {
      asked.push(String(url))
      return new Response('not the archive')
    }) as any
    try {
      const pin = readRuntimeLock().bun.targets['linux-x64']
      const err = await captureRejection(fetchServerRuntime('linux-x64', join(dir, 'home'), join(dir, 'cache')))
      expect(err).toBeTruthy()
      expect(String(err?.message)).toContain('is not the pinned archive')
      expect(String(err?.message)).toContain(pin.sha256)
      // It stopped at the first archive, and nothing of it stays: not in the cache, not in the home.
      expect(asked).toEqual([pin.url])
      expect(readdirSync(join(dir, 'cache'))).toEqual([])
      expect(readdirSync(join(dir, 'home', 'bin'))).toEqual([])
    } finally {
      globalThis.fetch = real
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
