import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Elysia } from 'elysia'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from 'config'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { makeNodeStub, nodeEnrollBody } from '../helpers/node-stub'
import { createApiApp } from '../../../api/src/api.js'
import { Desktop } from 'db/models'
import { signDesktopToken } from 'services/biz/desktop/desktop.service'
import { DesktopDownloadError, desktopWayBacks, resetDesktopReleaseCache, updaterManifest } from 'services/biz/desktop/release-download'
import { captureRejection } from '../helpers/capture-rejection'
import { cachedFile, cachedRelease } from 'services/biz/desktop/release-cache'
import { enrollNode, issueNodeToken, mintNodeEnrollmentCode } from 'services/biz/node/node.service'

/**
 * Desktop updates through the master (FR-20.56, plan step P2-7).
 *
 * On global, `/api/node/v1/desktop-release` tells a registered master which release to keep: the
 * configured version, its files and the updater signatures. On a master, the tills' `/update`,
 * `latest-release` and downloads are answered from the release the supervisor keeps, linked on the
 * master's LAN address, with every name and path checked.
 */

const d = config.desktop as any
const original = { token: d.releaseGithubToken, repo: d.releaseRepo, version: d.releaseVersion, dir: d.releasesDir }
const realFetch = globalThis.fetch
const lanBefore = { ...(config.front as any).lan }
let app: any
let cache: string

beforeAll(async () => { await setupTestDB() })
afterAll(async () => { await teardownTestDB() })
afterEach(async () => {
  await clearCollections()
  globalThis.fetch = realFetch
  Object.assign(d, { releaseGithubToken: original.token, releaseRepo: original.repo, releaseVersion: original.version, releasesDir: original.dir })
  ;(config.node as any).role = 'global'
  ;(config.front as any).lan = lanBefore
  resetDesktopReleaseCache()
  if (cache) rmSync(cache, { recursive: true, force: true })
})

const SETUP = 'LGR.Desktop_1.2.3_x64-setup.exe'

/** A cache as the supervisor leaves it: a version directory, its release.json, current.json. */
function writeCache(): string {
  cache = mkdtempSync(join(tmpdir(), 'lgr-desktop-releases-'))
  const v = join(cache, '1.2.3')
  mkdirSync(v)
  writeFileSync(join(v, SETUP), 'INSTALLER!')
  writeFileSync(join(v, `${SETUP}.sig`), 'c2ln')
  writeFileSync(join(v, 'LGR.Desktop_1.2.3_x64_en-US.msi'), 'partial') // listed at another size: never served
  writeFileSync(join(v, 'evil.txt'), 'not a release file')
  writeFileSync(join(v, 'release.json'), JSON.stringify({
    version: '1.2.3',
    notes: 'faster',
    minVersion: '0.1.0',
    files: [
      { name: SETUP, size: 10 },
      { name: `${SETUP}.sig`, size: 4 },
      { name: 'LGR.Desktop_1.2.3_x64_en-US.msi', size: 999 },
      { name: 'evil.txt', size: 18 },
    ],
    updater: { 'windows-x86_64': { file: SETUP, signature: 'c2ln' }, 'darwin-aarch64': { file: 'not-listed.app.tar.gz', signature: 'x' } },
  }))
  writeFileSync(join(cache, 'current.json'), JSON.stringify({ version: '1.2.3', previous: null }))
  return cache
}

async function aDesktopToken() {
  const org = await createTestOrg()
  const desktop = await Desktop.create({ orgId: org._id, name: 'TILL-1', installationId: `inst-${Math.random()}`, machineId: 'machine-1', publicKey: 'x'.repeat(60), status: 'active' })
  return signDesktopToken({ desktopId: String(desktop._id), orgId: String(org._id), keyEpoch: 1 }).token
}

const call = (path: string, token?: string) =>
  app.handle(new Request(`http://localhost${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }))

describe('a master serves its tills from the release it keeps', () => {
  it('reads only what the supervisor completed, and only release files at their recorded size', () => {
    d.releasesDir = writeCache()
    const r = cachedRelease()!
    expect(r.version).toBe('1.2.3')
    expect(r.files.map(f => f.name)).not.toContain('evil.txt')
    // An updater entry naming a file that is not listed is dropped.
    expect(Object.keys(r.updater)).toEqual(['windows-x86_64'])
    expect(cachedFile('1.2.3', SETUP)?.size).toBe(10)
    expect(cachedFile('1.2.3', 'LGR.Desktop_1.2.3_x64_en-US.msi')).toBeNull() // a part-file's size
    expect(cachedFile('1.2.3', 'evil.txt')).toBeNull()
    expect(cachedFile('1.2.3', '../current.json')).toBeNull()
    expect(cachedFile('../1.2.3', SETUP)).toBeNull()
    d.releasesDir = join(cache, 'nowhere')
    expect(cachedRelease()).toBeNull()
  })

  it('answers /update, latest-release and the download on its LAN address', async () => {
    d.releasesDir = writeCache()
    // The till is enrolled first: on a master the write guard refuses an org that is not homed here.
    const token = await aDesktopToken()
    ;(config.node as any).role = 'master'
    ;(config.front as any).lan = { ...lanBefore, url: 'https://192.168.1.10:4443', caFingerprint: 'sha256:test', stateFile: '' }
    app = new Elysia().use(createApiApp())

    const update = await call('/api/desktop/v1/update?platform=windows-x86_64', token)
    expect(update.status).toBe(200)
    expect(await update.json()).toEqual({ version: '1.2.3', url: `https://192.168.1.10:4443/api/desktop/download/1.2.3/${SETUP}`, signature: 'c2ln', notes: 'faster' })
    expect((await call('/api/desktop/v1/update?platform=darwin-aarch64', token)).status).toBe(204)

    const latest = await (await call('/api/desktop/v1/latest-release', token)).json()
    expect(latest.release).toEqual({ version: '1.2.3', url: 'https://192.168.1.10:4443/api/desktop/download/1.2.3', notes: 'faster' })

    const file = await call(`/api/desktop/download/1.2.3/${SETUP}`)
    expect(file.status).toBe(200)
    expect(await file.text()).toBe('INSTALLER!')
    expect((await call('/api/desktop/download/1.2.3/evil.txt')).status).toBe(404)
    const page = await call('/api/desktop/download/1.2.3')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain(SETUP)
  })

  it('without a release kept, or without its LAN address, there is nothing to install', async () => {
    const token = await aDesktopToken()
    ;(config.node as any).role = 'master'
    d.releasesDir = ''
    app = new Elysia().use(createApiApp())
    expect((await call('/api/desktop/v1/update?platform=windows-x86_64', token)).status).toBe(204)
    expect((await call(`/api/desktop/download/1.2.3/${SETUP}`)).status).toBe(404)
  })
})

/** #1471 (item 2): a release kept beside the current one, as the supervisor leaves a way back. */
function writeKept(version: string, files: Record<string, string>, listed = Object.keys(files)) {
  const v = join(cache, version)
  mkdirSync(v)
  for (const [name, body] of Object.entries(files)) writeFileSync(join(v, name), body)
  writeFileSync(join(v, 'release.json'), JSON.stringify({
    version,
    files: listed.map(name => ({ name, size: Buffer.byteLength(files[name] ?? '') })),
    updater: { 'windows-x86_64': { file: `LGR.Desktop_${version}_x64-setup.exe`, signature: 'b2xk' } },
  }))
}

describe('#1471 (item 2): a master serves its tills the way back by version', () => {
  const setupOf = (v: string) => `LGR.Desktop_${v}_x64-setup.exe`

  it('the installer and signature of the release offered before and of each way back, bytes unchanged; nothing else', async () => {
    d.releasesDir = writeCache()
    // 1.2.2 was offered before; 1.2.1 and 1.2.0 are ways back global named; 1.1.9 is on disk and named nowhere.
    writeKept('1.2.2', { [setupOf('1.2.2')]: 'TWO-TWO!', [`${setupOf('1.2.2')}.sig`]: 'c2ln' })
    writeKept('1.2.1', { [setupOf('1.2.1')]: 'TWO-ONE!', [`${setupOf('1.2.1')}.sig`]: 'b2xk', 'LGR.Desktop_1.2.1_x64_en-US.msi': 'not listed' }, [setupOf('1.2.1'), `${setupOf('1.2.1')}.sig`])
    writeKept('1.2.0', { [setupOf('1.2.0')]: 'TWO-ZERO', [`${setupOf('1.2.0')}.sig`]: 'b2xl' })
    writeKept('1.1.9', { [setupOf('1.1.9')]: 'ONE-NINE', [`${setupOf('1.1.9')}.sig`]: 'b2xm' })
    writeFileSync(join(cache, 'current.json'), JSON.stringify({ version: '1.2.3', previous: '1.2.2', wayBack: ['1.2.1', '1.2.0'] }))
    const token = await aDesktopToken()
    ;(config.node as any).role = 'master'
    ;(config.front as any).lan = { ...lanBefore, url: 'https://192.168.1.10:4443', caFingerprint: 'sha256:test', stateFile: '' }
    app = new Elysia().use(createApiApp())

    // The till's fetch, as `keep_the_way_back` makes it: the installer, then its `.sig`, with its token (the route is
    // public, as the offered installer's is).
    for (const [v, body, sig] of [['1.2.2', 'TWO-TWO!', 'c2ln'], ['1.2.1', 'TWO-ONE!', 'b2xk'], ['1.2.0', 'TWO-ZERO', 'b2xl']]) {
      const file = await call(`/api/desktop/download/${v}/${setupOf(v!)}`, token)
      expect(file.status).toBe(200)
      expect(await file.text()).toBe(body!)
      const signature = await call(`/api/desktop/download/${v}/${setupOf(v!)}.sig`)
      expect(signature.status).toBe(200)
      expect(await signature.text()).toBe(sig!)
    }
    // The current release is served as before, and the manifest still offers only it.
    expect(await (await call(`/api/desktop/download/1.2.3/${SETUP}`)).text()).toBe('INSTALLER!')
    expect((await (await call('/api/desktop/v1/update?platform=windows-x86_64', token)).json()).version).toBe('1.2.3')
    // A version on disk that current.json does not name, a file a kept release does not list, a version not kept.
    expect((await call(`/api/desktop/download/1.1.9/${setupOf('1.1.9')}`)).status).toBe(404)
    expect((await call('/api/desktop/download/1.2.1/LGR.Desktop_1.2.1_x64_en-US.msi')).status).toBe(404)
    expect((await call(`/api/desktop/download/1.0.0/${setupOf('1.0.0')}`)).status).toBe(404)
    expect(cachedFile('1.2.1', `../1.1.9/${setupOf('1.1.9')}`)).toBeNull()
  })

  it('a kept release whose file is not at its recorded size is not served', async () => {
    d.releasesDir = writeCache()
    writeKept('1.2.1', { [setupOf('1.2.1')]: 'TWO-ONE!' })
    writeFileSync(join(cache, '1.2.1', setupOf('1.2.1')), 'TWO-ONE! and more')
    writeFileSync(join(cache, 'current.json'), JSON.stringify({ version: '1.2.3', previous: null, wayBack: ['1.2.1'] }))
    expect(cachedFile('1.2.1', setupOf('1.2.1'))).toBeNull()
  })
})

describe('global tells a registered master which release to keep', () => {
  async function nodeToken() {
    const org = await createTestOrg()
    const admin = await createTestUser(org._id, { role: 'admin' } as any)
    const stub = makeNodeStub()
    const { code } = await mintNodeEnrollmentCode(String(org._id), String(admin._id))
    await enrollNode({ ...nodeEnrollBody(stub, 'https://lgrai.app/api/node/v1/enroll'), code } as any, ['https://lgrai.app/api/node/v1/enroll'])
    return (await issueNodeToken(stub.assertion({ sub: stub.nodeId, audience: 'https://lgrai.app/api/node/v1/token' }), ['https://lgrai.app/api/node/v1/token'])).token
  }

  it('is 204 when no release, or no download, is configured; and denies a caller without a node token', async () => {
    app = new Elysia().use(createApiApp())
    expect((await call('/api/node/v1/desktop-release')).status).toBe(401)
    d.releaseRepo = ''
    expect((await call('/api/node/v1/desktop-release', await nodeToken())).status).toBe(204)
  })

  it('names the version, its servable files and the updater signature per platform', async () => {
    Object.assign(d, { releaseGithubToken: 'test-token', releaseRepo: 'gjovanov/lgr', releaseVersion: '1.2.3' })
    const assets = [
      { id: 1, name: SETUP, size: 10 },
      { id: 2, name: `${SETUP}.sig`, size: 4 },
      { id: 3, name: 'lane-results.tsv', size: 1 }, // not a release file
    ]
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/releases/tags/desktop-v1.2.3')) return Response.json({ draft: false, prerelease: false, assets })
      if (url.endsWith('/releases/assets/2')) return new Response(null, { status: 302, headers: { location: 'https://storage.example/2' } })
      if (url.startsWith('https://storage.example/2')) return new Response('c2ln', { status: 200, headers: { 'content-length': '4' } })
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    app = new Elysia().use(createApiApp())
    const res = await call('/api/node/v1/desktop-release', await nodeToken())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.version).toBe('1.2.3')
    expect(body.files).toEqual([{ name: SETUP, size: 10 }, { name: `${SETUP}.sig`, size: 4 }])
    expect(body.updater).toEqual({ 'windows-x86_64': { file: SETUP, signature: 'c2ln' } })
  })

  it('#1471 (item 2): names the published releases before it as ways back, the Windows updater installer and its signature only', async () => {
    Object.assign(d, { releaseGithubToken: 'test-token', releaseRepo: 'gjovanov/lgr', releaseVersion: '1.2.3' })
    const files = (v: string, base: number) => [
      { id: base + 1, name: `LGR.Desktop_${v}_x64-setup.exe`, size: 10 },
      { id: base + 2, name: `LGR.Desktop_${v}_x64-setup.exe.sig`, size: 4 },
      { id: base + 3, name: `LGR.Desktop_${v}_x64_en-US.msi`, size: 20 },
      { id: base + 4, name: `LGR.Desktop_${v}_aarch64.app.tar.gz`, size: 30 },
      { id: base + 5, name: `LGR.Desktop_${v}_aarch64.app.tar.gz.sig`, size: 4 },
    ]
    const releases: Record<string, any[]> = { '1.2.3': files('1.2.3', 0), '1.2.2': files('1.2.2', 10), '1.1.0': files('1.1.0', 20), '1.0.9': files('1.0.9', 30) }
    const listed = [
      { tag_name: 'desktop-v1.2.4', draft: false, prerelease: false }, // newer than the offered one
      { tag_name: 'desktop-v1.2.3', draft: false, prerelease: false },
      { tag_name: 'web-2026-12-21', draft: false, prerelease: false },
      { tag_name: 'desktop-v1.2.2', draft: false, prerelease: false },
      { tag_name: 'desktop-v1.2.1', draft: false, prerelease: true }, // a prerelease is no way back
      { tag_name: 'desktop-v1.1.999', draft: true, prerelease: false }, // a draft neither
      { tag_name: 'desktop-v1.1.0', draft: false, prerelease: false },
      { tag_name: 'desktop-v1.0.9', draft: false, prerelease: false }, // past the two kept
    ]
    let lists = 0
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/releases?per_page=100&page=1')) { lists++; return Response.json(listed) }
      const tag = /\/releases\/tags\/desktop-v([\d.]+)$/.exec(url)?.[1]
      if (tag) return releases[tag] ? Response.json({ draft: false, prerelease: false, assets: releases[tag] }) : new Response('{}', { status: 404 })
      const sig = /\/releases\/assets\/(\d+)$/.exec(url)?.[1]
      if (sig) return new Response(null, { status: 302, headers: { location: `https://storage.example/${sig}` } })
      if (url.startsWith('https://storage.example/')) return new Response(`c2ln${url.slice(-2)}`, { status: 200 })
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    app = new Elysia().use(createApiApp())
    const token = await nodeToken()
    const body = await (await call('/api/node/v1/desktop-release', token)).json()
    expect(body.version).toBe('1.2.3')
    expect(body.wayBack.map((w: any) => w.version)).toEqual(['1.2.2', '1.1.0'])
    const [first] = body.wayBack
    // Mend 1: only the target whose crash loop re-runs a kept installer (`install.rs#rollback_tail`): no macOS archive.
    expect(first.files).toEqual([
      { name: 'LGR.Desktop_1.2.2_x64-setup.exe', size: 10 },
      { name: 'LGR.Desktop_1.2.2_x64-setup.exe.sig', size: 4 },
    ])
    expect(Object.keys(first.updater)).toEqual(['windows-x86_64'])
    expect(first.updater['windows-x86_64'].file).toBe('LGR.Desktop_1.2.2_x64-setup.exe')
    // The list is read once in ten minutes.
    await call('/api/node/v1/desktop-release', token)
    expect(lists).toBe(1)
  })

  it('#1471 (item 2): leaves the ways back out, and still names the release, when GitHub cannot list the releases', async () => {
    Object.assign(d, { releaseGithubToken: 'test-token', releaseRepo: 'gjovanov/lgr', releaseVersion: '1.2.3' })
    const assets = [{ id: 1, name: SETUP, size: 10 }, { id: 2, name: `${SETUP}.sig`, size: 4 }]
    globalThis.fetch = (async (input: any) => {
      const url = String(input)
      if (url.includes('/releases?')) return new Response('{}', { status: 503 })
      if (url.includes('/releases/tags/desktop-v1.2.3')) return Response.json({ draft: false, prerelease: false, assets })
      if (url.endsWith('/releases/assets/2')) return new Response(null, { status: 302, headers: { location: 'https://storage.example/2' } })
      if (url.startsWith('https://storage.example/2')) return new Response('c2ln', { status: 200 })
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch
    app = new Elysia().use(createApiApp())
    const res = await call('/api/node/v1/desktop-release', await nodeToken())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.version).toBe('1.2.3')
    expect('wayBack' in body).toBe(false)
  })
  /**
   * #1471, mend 1: global answers the master within the supervisor's own request limit. With cold caches the ways back
   * are GitHub calls one after another; a GitHub that answers slowly must cost the answer its `wayBack`, never the
   * answer itself.
   */
  it('#1471 (mend 1): the ways back are listed within their budget, and a call still in flight when it runs out is cut', async () => {
    Object.assign(d, { releaseGithubToken: 'test-token', releaseRepo: 'gjovanov/lgr', releaseVersion: '1.2.3' })
    const cut: string[] = []
    let calls = 0
    // Every call answers in 400 ms unless its signal ends it first: the list, then each release, then each signature.
    const slow = ((input: any, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
      calls++
      const url = String(input)
      let done = false
      const timer = setTimeout(() => {
        done = true
        if (url.includes('/releases?')) resolve(Response.json([{ tag_name: 'desktop-v1.2.2', draft: false, prerelease: false }, { tag_name: 'desktop-v1.2.1', draft: false, prerelease: false }]))
        else resolve(Response.json({ draft: false, prerelease: false, assets: [{ id: 1, name: 'LGR.Desktop_1.2.2_x64-setup.exe', size: 10 }] }))
      }, 400)
      init.signal?.addEventListener('abort', () => {
        if (done) return
        clearTimeout(timer)
        cut.push(url)
        reject(init.signal!.reason)
      })
    })) as typeof fetch
    const started = Date.now()
    const err = await captureRejection(desktopWayBacks('1.2.3', { fetch: slow }, 600))
    expect(err).toBeInstanceOf(DesktopDownloadError)
    expect(Date.now() - started).toBeLessThan(1_500)
    // The list came in time; the lookup of the first release was in flight at the budget's end, and was cut.
    expect(calls).toBe(2)
    expect(cut).toEqual(['https://api.github.com/repos/gjovanov/lgr/releases/tags/desktop-v1.2.2'])
  })

  it('#1471 (mend 1): a signature whose storage host sends the head and stalls fails within the deadline', async () => {
    // A real server, so the abort reaches a real body: the head and two bytes, then nothing for 20 s.
    const storage = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(new ReadableStream({
        async start(c) {
          c.enqueue(new TextEncoder().encode('c2'))
          await new Promise(r => setTimeout(r, 20_000))
          c.close()
        },
      })),
    })
    try {
      const assets = [{ id: 1, name: SETUP, size: 10 }, { id: 2, name: `${SETUP}.sig`, size: 4 }]
      const fake = (async (input: any, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/releases/tags/desktop-v1.2.3')) return Response.json({ draft: false, prerelease: false, assets })
        if (url.endsWith('/releases/assets/2')) return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${storage.port}/2` } })
        if (url.startsWith(`http://127.0.0.1:${storage.port}/`)) return realFetch(url, init)
        return new Response('unexpected', { status: 500 })
      }) as typeof fetch
      const started = Date.now()
      const err = await captureRejection(Promise.race([
        updaterManifest('1.2.3', 'windows-x86_64', { fetch: fake, repo: 'gjovanov/lgr', token: 'test-token', assetTimeoutMs: 400 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('the read was not bounded')), 4_000)),
      ]))
      expect(err).toBeInstanceOf(DesktopDownloadError)
      expect(Date.now() - started).toBeLessThan(3_000)
    } finally {
      storage.stop(true)
    }
  })
})
