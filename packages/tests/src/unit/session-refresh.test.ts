import { describe, it, expect } from 'bun:test'
import { createSession, type KeyValueStore } from 'ui-shared/session/session'
import { createRefresher, REFRESH_AHEAD_MS } from 'ui-shared/session/refresh'

/**
 * Refresh tokens (2026-12), the tab's half: the session module (`ui-shared/session/session.ts`) with the refresher
 * (`ui-shared/session/refresh.ts`) on top, over the same in-memory browser `session.test.ts` uses. The server's half
 * is `integration/refresh-token.flow.test.ts`.
 */

class MemoryStore implements KeyValueStore {
  private readonly map = new Map<string, string>()
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null
  }
  setItem(key: string, value: string) {
    this.map.set(key, value)
  }
  removeItem(key: string) {
    this.map.delete(key)
  }
}

const HOUR_MS = 3600_000
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const ALPHA = { id: 'org-alpha', name: 'Alpha Ltd', slug: 'alpha' }
const BETA = { id: 'org-beta', name: 'Beta Ltd', slug: 'beta' }

interface Answer {
  status: number
  token?: string
}

/** One browser (shared localStorage) with a clock, the refresh endpoint, and timers the test fires by hand. */
function browser(skewMs = 0) {
  let clock = 1_800_000_000_000
  const now = () => clock
  const shared = new MemoryStore()
  let minted = 0
  /** A token for this person in `org`, running out `ms` from now as the SERVER's clock (behind by `skewMs`) sees it. */
  const tokenFor = (org: { id: string } | null, ms: number, extra: Record<string, unknown> = {}) =>
    `${b64url({ alg: 'HS256' })}.${b64url({
      ...(org ? { id: `member-${org.id}`, orgId: org.id } : { type: 'identity' }),
      iid: 'iid-ana',
      tv: 0,
      n: ++minted,
      exp: Math.floor((clock - skewMs + ms) / 1000),
      ...extra,
    })}.sig`

  const posts: string[] = []
  /** What the server answers; by default a fresh 24-hour token for the session the bearer names. */
  let server: (bearer: string) => Promise<Answer> = async bearer => {
    const claims = JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url').toString())
    return { status: 200, token: tokenFor(claims.orgId ? { id: claims.orgId } : null, 24 * HOUR_MS) }
  }
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let timerSeq = 0

  const open = () => {
    const session = createSession({ tab: new MemoryStore(), shared, now })
    const refresher = createRefresher({
      session,
      post: bearer => {
        posts.push(bearer)
        return server(bearer)
      },
      setTimer: (fn, ms) => {
        timers.set(++timerSeq, { fn, ms })
        return timerSeq
      },
      clearTimer: handle => void timers.delete(handle as number),
      now,
    })
    // What the browser binding does: the timer follows the tab's token.
    session.subscribe(() => refresher.schedule())
    return { session, refresher }
  }

  return {
    open,
    tokenFor,
    posts,
    timers,
    shared,
    answer: (fn: (bearer: string) => Promise<Answer>) => {
      server = fn
    },
    advance: (ms: number) => {
      clock += ms
    },
  }
}

const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())

describe('refreshing a tab', () => {
  it('trades once for concurrent callers in a tab (single flight), and the tab holds the new token', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const old = b.tokenFor(ALPHA, 10 * 60_000)
    let release: (a: Answer) => void = () => {}
    b.answer(() => new Promise(resolve => (release = resolve)))
    // So close to its end, the token is refreshed as soon as the tab holds it; the callers below join that trade.
    session.setSession(old, ALPHA)

    const first = refresher.refreshSession()
    const second = refresher.refreshSession()
    expect(b.posts).toEqual([old])
    const fresh = b.tokenFor(ALPHA, 24 * HOUR_MS)
    release({ status: 200, token: fresh })
    expect(await first).toBe('refreshed')
    expect(await second).toBe('refreshed')
    expect(session.getToken()).toBe(fresh)
    expect(session.getOrg()?.id).toBe(ALPHA.id)
    expect(b.posts).toHaveLength(1)
  })

  it('arms the timer an hour before the token runs out, refreshes at once when less is left, and re-arms on the new token', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    session.setSession(b.tokenFor(ALPHA, 5 * HOUR_MS), ALPHA)
    expect(b.posts).toHaveLength(0)
    const [[armedId, armed]] = [...b.timers.entries()]
    expect(armed.ms).toBeGreaterThan(4 * HOUR_MS - 1000)
    expect(armed.ms).toBeLessThanOrEqual(5 * HOUR_MS - REFRESH_AHEAD_MS)

    // Four hours on, the timer fires: less than an hour is left, so the tab refreshes.
    b.advance(4 * HOUR_MS + 1000)
    b.timers.delete(armedId)
    armed.fn()
    await refresher.refreshSession()
    expect(b.posts).toHaveLength(1)
    // The new token has 24 hours: the timer is armed again for 23.
    const [rearmed] = [...b.timers.values()]
    expect(b.timers.size).toBe(1)
    expect(rearmed.ms).toBeGreaterThan(23 * HOUR_MS - 1000)

    // On focus (check) with plenty left: nothing to do.
    expect(await refresher.check()).toBe('none')
    expect(b.posts).toHaveLength(1)
  })

  it('a NEW tab whose new-tab default ran out comes back signed in from the cookie, in the default\'s org', async () => {
    const b = browser()
    const first = b.open()
    const stale = b.tokenFor(ALPHA, 2 * HOUR_MS)
    first.session.setSession(stale, ALPHA)
    b.advance(3 * HOUR_MS) // the night passes

    const { session, refresher } = b.open()
    // On its own the new tab would be signed out: an expired default is never adopted.
    expect(session.getToken()).toBe('')
    await refresher.restoreSession()
    expect(b.posts).toEqual([stale])
    expect(session.getToken()).not.toBe('')
    expect(claimsOf(session.getToken()).orgId).toBe(ALPHA.id)
    expect(session.getOrg()).toEqual(ALPHA)
    // The default follows: it held this very session.
    expect(b.shared.getItem('lgr_token')).toBe(session.getToken())
  })

  it('a tab that was signed out is never signed back in by a refresh', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const token = b.tokenFor(ALPHA, 5 * HOUR_MS)
    session.setSession(token, ALPHA)
    session.recoverFrom401(token)
    await refresher.restoreSession()
    expect(await refresher.refreshSession()).toBe('none')
    expect(b.posts).toHaveLength(0)
    expect(session.getToken()).toBe('')
  })

  it('a refused refresh leaves the token for the 401 path, and is not offered again', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const token = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(token, ALPHA)
    b.answer(async () => ({ status: 401 }))
    expect(await refresher.refreshSession()).toBe('refused')
    expect(await refresher.refreshSession()).toBe('refused')
    b.advance(90 * 60_000)
    expect(await refresher.check()).toBe('refused')
    expect(b.posts).toHaveLength(1)
    expect(session.getToken()).toBe(token)
  })

  it('a refresh with no answer keeps the session and is tried again', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const token = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(token, ALPHA)
    b.answer(() => Promise.reject(new Error('offline')))
    expect(await refresher.refreshSession()).toBe('failed')
    expect(session.getToken()).toBe(token)
    b.answer(async () => ({ status: 503 }))
    expect(await refresher.refreshSession()).toBe('failed')
    expect(b.posts).toHaveLength(2)
  })

  it('a switch made while the refresh was out wins: the answer is not taken', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    session.setSession(b.tokenFor(ALPHA, 2 * HOUR_MS), ALPHA)
    let release: (a: Answer) => void = () => {}
    b.answer(() => new Promise(resolve => (release = resolve)))
    const pending = refresher.refreshSession()
    const switched = b.tokenFor(BETA, 24 * HOUR_MS)
    session.setSession(switched, BETA)
    release({ status: 200, token: b.tokenFor(ALPHA, 24 * HOUR_MS) })
    expect(await pending).toBe('none')
    expect(session.getToken()).toBe(switched)
    expect(session.getOrg()).toEqual(BETA)
  })

  it('the new-tab default follows only when it holds the same person in the same org', async () => {
    const b = browser()
    const alpha = b.open()
    alpha.session.setSession(b.tokenFor(ALPHA, 2 * HOUR_MS), ALPHA)
    const beta = b.open()
    const inBeta = b.tokenFor(BETA, 24 * HOUR_MS)
    beta.session.setSession(inBeta, BETA) // the default is the beta tab's now

    expect(await alpha.refresher.refreshSession()).toBe('refreshed')
    expect(b.shared.getItem('lgr_token')).toBe(inBeta)
    expect(claimsOf(alpha.session.getToken()).orgId).toBe(ALPHA.id)
  })

  it('refreshes no session without a person', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    session.setSession(b.tokenFor(ALPHA, 10 * 60_000, { iid: undefined }), ALPHA)
    expect(await refresher.refreshSession()).toBe('none')
    expect(await refresher.freshToken()).toBe(session.getToken())
    expect(b.posts).toHaveLength(0)
  })

  it("refreshes a till's PIN session like any other: the server keeps it a PIN session, at its till", async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const shift = b.tokenFor(ALPHA, 30 * 60_000, { amr: ['pin'] })
    b.answer(async bearer => ({ status: 200, token: b.tokenFor(ALPHA, 12 * HOUR_MS, { amr: claimsOf(bearer).amr }) }))
    // Less than an hour left: refreshed as soon as the tab holds it, as a password session is.
    session.setSession(shift, ALPHA)
    expect(await refresher.refreshSession()).toBe('refreshed')
    expect(b.posts).toEqual([shift])
    expect(claimsOf(session.getToken()).amr).toEqual(['pin'])
    // A 401 at the till refreshes once and sends the sale again, instead of signing the cashier out.
    const held = session.getToken()
    expect(await refresher.after401(held)).toBe('retry')
    expect(b.posts).toEqual([shift, held])
  })

  it('freshToken refreshes a token about to run out, and hands on one with time left as it is', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const live = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(live, ALPHA)
    expect(await refresher.freshToken()).toBe(live)
    b.advance(2 * HOUR_MS - 30_000)
    const fresh = await refresher.freshToken()
    expect(fresh).not.toBe(live)
    expect(b.posts).toEqual([live])
  })

  it('a clock a day ahead does not make it trade in a loop', async () => {
    // The server's clock is 23.5 hours behind this one: every fresh token looks half an hour from running out.
    const b = browser(23.5 * HOUR_MS)
    const { session, refresher } = b.open()
    session.setSession(b.tokenFor(ALPHA, 24 * HOUR_MS), ALPHA)
    await refresher.refreshSession()
    expect(b.posts).toHaveLength(1)
    // The token change re-armed the timer for later instead of trading again at once.
    expect(b.timers.size).toBe(1)
    const [later] = [...b.timers.values()]
    expect(later.ms).toBeGreaterThan(0)
    expect(await refresher.check()).toBe('none')
    expect(b.posts).toHaveLength(1)
  })
})

/**
 * What the HTTP client does with a 401 (`useHttpClient`): it asks `after401`, sends the request again only on
 * `retry`, and marks the request so that its second 401 is the answer. These are the decisions behind that.
 */
describe('a 401', () => {
  it('refreshes, and says to send the request again with the new token', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const sent = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(sent, ALPHA)
    expect(await refresher.after401(sent)).toBe('retry')
    expect(b.posts).toEqual([sent])
    expect(session.getToken()).not.toBe(sent)
    expect(claimsOf(session.getToken()).orgId).toBe(ALPHA.id)
  })

  it('a request that carried an older token of the same session goes again without a refresh', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const old = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(old, ALPHA)
    const newer = b.tokenFor(ALPHA, 24 * HOUR_MS)
    session.setSession(newer, ALPHA)
    expect(await refresher.after401(old)).toBe('retry')
    expect(b.posts).toHaveLength(0)
    expect(session.getToken()).toBe(newer)
  })

  it('keeps the session when the refresh got no answer, and gives up when it is refused', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const sent = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(sent, ALPHA)
    b.answer(() => Promise.reject(new Error('offline')))
    expect(await refresher.after401(sent)).toBe('keep')
    expect(session.getToken()).toBe(sent)
    b.answer(async () => ({ status: 401 }))
    expect(await refresher.after401(sent)).toBe('give-up')
    expect(session.getToken()).toBe(sent)
  })

  it('never sends a request again in another org: a switch meanwhile is no retry', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const sent = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(sent, ALPHA)
    session.setSession(b.tokenFor(BETA, 24 * HOUR_MS), BETA)
    expect(await refresher.after401(sent)).toBe('give-up')
    expect(b.posts).toHaveLength(0)
  })

  it('two requests refused at once share one refresh', async () => {
    const b = browser()
    const { session, refresher } = b.open()
    const sent = b.tokenFor(ALPHA, 2 * HOUR_MS)
    session.setSession(sent, ALPHA)
    const [first, second] = await Promise.all([refresher.after401(sent), refresher.after401(sent)])
    expect([first, second]).toEqual(['retry', 'retry'])
    expect(b.posts).toEqual([sent])
  })
})
