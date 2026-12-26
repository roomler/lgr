/**
 * FR-20.129 (#1293): what `web/src/stale.ts` tells the sale page: which other build is served and since when it alone has
 * answered, whether a request of this page is on its way, and what the page a load would bring carries.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { memoryStorage } from '../helpers/vue-harness'
import { otherBuild, pageServedNow, requestsUnderWay, servedNow, watchBuild } from '../../../web/src/stale'

const g = globalThis as any
const real = { window: g.window, document: g.document, fetch: g.fetch, adapter: httpClient.defaults.adapter }
let respond: (url: string) => Response | Promise<Response>
let watching = false
let storage: { restore: () => void }

beforeEach(() => {
  storage = memoryStorage()
  g.document = { querySelector: () => ({ getAttribute: () => 'mine' }), addEventListener: () => {}, dispatchEvent: () => true, visibilityState: 'visible' }
  g.window = { location: { href: 'https://lgr.test/invoicing/cash-sales/new' }, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true }
  g.fetch = async (url: string) => respond(String(url))
  if (!watching) watchBuild()
  watching = true
})
afterEach(() => {
  storage.restore()
  g.window = real.window
  g.document = real.document
  g.fetch = real.fetch
  httpClient.defaults.adapter = real.adapter
})
const health = (build: string) => () => new Response('{"ok":true}', { status: 200, headers: { 'x-lgr-build': build } })

describe('the build served (FR-20.129)', () => {
  it('counts from the first answer of the other build, and any answer of the page\'s own ends the count', async () => {
    respond = health('next')
    expect(await servedNow()).toBe('next')
    const since = otherBuild()!.since
    await Bun.sleep(5)
    await servedNow()
    expect(otherBuild()).toEqual({ build: 'next', since })

    respond = health('mine')
    await servedNow()
    expect(otherBuild()).toBeNull()

    respond = health('next')
    await servedNow()
    expect(otherBuild()!.since).toBeGreaterThan(since)
    const second = otherBuild()!.since
    await Bun.sleep(5)
    respond = health('after-next')
    await servedNow()
    expect(otherBuild()).toMatchObject({ build: 'after-next' })
    expect(otherBuild()!.since).toBeGreaterThan(second)
  })

  it('no answer names no build', async () => {
    respond = () => { throw new TypeError('Failed to fetch') }
    expect(await servedNow()).toBeNull()
  })

  it('what the page itself carries, whatever its header says', async () => {
    respond = () => new Response('<head><meta name="lgr-build" content="mine"></head>', { status: 200, headers: { 'x-lgr-build': 'next' } })
    expect(await pageServedNow()).toBe('mine')
    respond = () => new Response('', { status: 502 })
    expect(await pageServedNow()).toBeNull()
  })

  it('a request is under way until its answer, a refusal or a failure', async () => {
    let end: (how: 'ok' | 'fail') => void = () => {}
    httpClient.defaults.adapter = (config: any) => new Promise((resolve, reject) => {
      end = how => how === 'ok' ? resolve({ data: {}, status: 200, statusText: '', headers: {}, config }) : reject(Object.assign(new Error('gone'), { config }))
    })
    for (const how of ['ok', 'fail'] as const) {
      const asked = httpClient.get('/health').catch((e: Error) => e.message)
      await Bun.sleep(5)
      expect(requestsUnderWay()).toBe(1)
      end(how)
      expect(await asked).toEqual(how === 'ok' ? expect.anything() : 'gone')
      expect(requestsUnderWay()).toBe(0)
    }
  })
})
