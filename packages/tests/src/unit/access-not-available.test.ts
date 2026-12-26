import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { setSession } from 'ui-shared/session/session'
import { sessionViewer } from 'ui-shared/composables/useStorageIdentity'
import { landingWithoutPortal, pageAt, startPage } from 'ui-shared/nav/page-registry'
import { ASK_AGAIN_MAX_MS, ASK_AGAIN_MS, accessSettled, followAccessVersion, liveLanding, setAccessRefetch, setLiveAccess, settleAccess, untilAccessSettled, whenAccessSettled, type LiveAccess } from 'ui-shared/access/live-grant'
import { pageAccessState, searchOf } from 'ui-shared/access/page-access'

/**
 * FR-27.7 (#529) — "Not available for your role": a layout shows it instead of a page the session's role does not
 * open (the same rule as the menus, `canOpenPage`), and waits rather than says no while an org on `roles` has not
 * told the tab its live grant. FR-27.4 — a role's landing page: where its people start, and where the page sends them.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

class MemoryStorage {
  private map = new Map<string, string>()
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null }
  setItem(k: string, v: string) { this.map.set(k, v) }
  removeItem(k: string) { this.map.delete(k) }
}
const g = globalThis as any
const real = { window: g.window, document: g.document }
if (typeof g.window === 'undefined') {
  g.window = { sessionStorage: new MemoryStorage(), localStorage: new MemoryStorage(), addEventListener() {}, location: { pathname: '/' } }
  g.document ??= { addEventListener() {}, querySelector: () => null, visibilityState: 'visible' }
}

// Every unit file shares one process: leave no session, grant or window behind.
afterAll(() => {
  setLiveAccess(null)
  setSession('', null)
  g.window = real.window
  g.document = real.document
})

const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`
const org = { id: 'o1', slug: 'o1', name: 'O1' } as any
// An invoicing clerk on the legacy model: invoices, no Settings.
const clerk = { id: 'u1', orgId: 'o1', role: 'member', permissions: ['invoicing.read', 'invoicing.write'], exp: 4102444800 }
const tick = () => new Promise(r => setTimeout(r, 0))
let n = 0
/** A person in an org on `roles` (`rid`), new to this tab: `/auth/me` has not answered for them yet. */
function rolesSession(extra: Record<string, unknown> = {}) {
  setSession(token({ ...clerk, id: `r${++n}`, rid: 'role1', ...extra }), org)
}
const live = (caps: string[], landing: string | null = null): LiveAccess => ({ all: false, caps, role: { id: 'role1', name: 'Counter', version: 'role1:1' }, landing })

/** `/auth/me` that failed so; undefined: no answer came. */
const failed = (status?: number) => Object.assign(new Error(String(status)), status ? { response: { status, data: {} } } : {})

let answer: LiveAccess | null = null
let asked = 0
beforeEach(() => {
  answer = null
  asked = 0
  setAccessRefetch(async () => { asked++; return answer })
})

describe('pageAt: the page a route shows', () => {
  it("a module's page at its own path; a form's variant needs its query", () => {
    expect(pageAt('/invoicing/invoices')?.id).toBe('/invoicing/invoices')
    expect(pageAt('/invoicing/invoices/')?.id).toBe('/invoicing/invoices')
    expect(pageAt('/invoicing/invoices/new', '?type=credit_note')?.id).toBe('/invoicing/invoices/new?type=credit_note')
    expect(pageAt('/invoicing/invoices/new')?.id).toBe('/invoicing/invoices/new')
  })

  it("a module's record route is none: other apps link to records their people read by lookup", () => {
    expect(pageAt('/invoicing/invoices/0123/edit')).toBeNull()
    expect(pageAt('/inventory/products/0123/edit')).toBeNull()
    expect(pageAt('/inventory/movements/0123')).toBeNull()
  })

  it("the portal's Settings and Admin pages, at a / boundary; never the Dashboard, the account or the org list", () => {
    expect(pageAt('/settings/roles/abc')?.id).toBe('/settings/roles')
    expect(pageAt('/settings/servers')?.id).toBe('/settings/servers')
    expect(pageAt('/settings/server')?.id).toBe('/settings/server')
    expect(pageAt('/dashboard')).toBeNull()
    expect(pageAt('/account')).toBeNull()
    expect(pageAt('/orgs')).toBeNull()
  })

  it('a query, as the route has it', () => {
    expect(searchOf({})).toBe('')
    expect(searchOf({ type: 'credit_note' })).toBe('?type=credit_note')
    expect(searchOf({ a: ['1', '2'], b: null })).toBe('?a=1&a=2')
  })
})

describe('FR-27 P3-5: a token from before roles (no `rid`) is settled at once, and its legacy claims open nothing', () => {
  beforeEach(() => {
    setSession(token(clerk), org)
    setLiveAccess(null)
  })

  it('no page of the registry opens, with no question asked: only the role grants', () => {
    expect(accessSettled()).toBe(true)
    expect(pageAccessState('/invoicing/invoices', '').state).toBe('blocked')
    expect(pageAccessState('/invoicing/invoices/new', '').state).toBe('blocked')
    const blocked = pageAccessState('/settings/roles', '')
    expect(blocked.state).toBe('blocked')
    expect(blocked.page?.id).toBe('/settings/roles')
    expect(pageAccessState('/payroll/employees', '').state).toBe('blocked')
    expect(asked).toBe(0)
  })

  it('a route no page rule covers shows, as before: the server decides', () => {
    expect(pageAccessState('/dashboard', '').state).toBe('open')
    expect(pageAccessState('/account', '').state).toBe('open')
    expect(pageAccessState('/inventory/products/0123/edit', '').state).toBe('open')
  })
})

describe('FR-27.7: an org on roles waits for the live grant', () => {
  it('every page waits (FR-27 P3-5: the token says nothing of what the role allows), asks once, and then decides', async () => {
    rolesSession()
    expect(accessSettled()).toBe(false)
    expect(pageAccessState('/invoicing/invoices', '').state).toBe('waiting')
    expect(pageAccessState('/payroll/employees', '').state).toBe('waiting')
    answer = live(['sales-docs.view', 'payroll-people.view'])
    settleAccess()
    settleAccess()
    await tick()
    expect(asked).toBe(1)
    expect(accessSettled()).toBe(true)
    expect(pageAccessState('/payroll/employees', '').state).toBe('open')
  })

  it('the role does not open it either: not available', async () => {
    rolesSession()
    answer = live(['sales-docs.view'])
    settleAccess()
    await tick()
    expect(pageAccessState('/payroll/employees', '').state).toBe('blocked')
    // The live grant decides over the claims: the clerk's claims open the invoice form, the role does not.
    expect(pageAccessState('/invoicing/invoices/new', '').state).toBe('blocked')
  })

  it('/auth/me refusing ends the wait: nothing is granted', async () => {
    rolesSession()
    setAccessRefetch(async () => { throw failed(403) })
    settleAccess()
    await tick()
    expect(accessSettled()).toBe(true)
    expect(pageAccessState('/payroll/employees', '').state).toBe('blocked')
  })

  it('#1628: only a refusal is one: a server or a gateway that failed, or no answer, leaves the page waiting', async () => {
    // A 401 the tab is still signed in after: its token ran out, and the refresh was told to try again.
    for (const status of [500, 502, 503, 504, 401, 408, 429, undefined]) {
      rolesSession()
      setAccessRefetch(async () => { throw failed(status) })
      await whenAccessSettled()
      expect([status, pageAccessState('/payroll/employees', '').state]).toEqual([status, 'waiting'])
    }
  })

  it("#1628: every page of an org waits, one no rule covers too: an app's home picks its page by the grant, a record hides what it writes", async () => {
    rolesSession()
    for (const path of ['/orders', '/payroll', '/apps', '/dashboard', '/inventory/products/0123/edit']) {
      expect([path, pageAccessState(path, '').state]).toEqual([path, 'waiting'])
    }
    // An invitation, the person's own account: no role is asked there.
    expect(pageAccessState('/account', '', true).state).toBe('open')
    setLiveAccess(live(['orders.view']))
    expect(pageAccessState('/orders', '').state).toBe('open')
  })

  it('#1628: /auth/me that could not read the role (503) is no answer: the page waits, and it is asked again by itself', async () => {
    rolesSession()
    const quiet: unknown[] = []
    setAccessRefetch(async (q) => {
      asked++
      quiet.push(q)
      if (asked === 1) throw failed(503)
      return live(['payroll-people.view'])
    })
    await whenAccessSettled() // the router goes on, deciding nothing
    expect(accessSettled()).toBe(false)
    expect(pageAccessState('/payroll/employees', '').state).toBe('waiting')
    // The portal's guard moves nobody meanwhile: the settings page a person stands on stays under them.
    const { portalGuard } = await import('../../../web/src/modules/portal/routes')
    const went: unknown[] = []
    for (const path of ['/settings/organization', '/orgs']) portalGuard({ path, matched: [], meta: {} } as any, ((to?: unknown) => { went.push(to) }) as any)
    expect(went).toEqual([undefined, undefined])
    await new Promise(r => setTimeout(r, ASK_AGAIN_MS + 200))
    expect(quiet).toEqual([false, true]) // the first failure is shown, the repeats are not
    expect(pageAccessState('/payroll/employees', '').state).toBe('open')
  })

  it('#1628: the asking never ends: a question of another response that fails while the timer fires is followed by the next', async () => {
    rolesSession()
    let failSecond = () => {}
    setAccessRefetch(() => {
      asked++
      if (asked === 1) return Promise.reject(failed(503))
      if (asked === 2) return new Promise((_, reject) => { failSecond = () => reject(failed(503)) })
      return Promise.resolve(live(['payroll-people.view']))
    })
    await whenAccessSettled()
    followAccessVersion('role1:1', true) // a response brought a version: asked now, and still in flight as the timer fires
    expect(asked).toBe(2)
    await new Promise(r => setTimeout(r, ASK_AGAIN_MS + 100))
    failSecond()
    let known = false
    void untilAccessSettled().then(() => { known = true })
    await new Promise(r => setTimeout(r, 2 * ASK_AGAIN_MS + 100))
    expect([asked, known, pageAccessState('/payroll/employees', '').state]).toEqual([3, true, 'open'])
  }, 15_000)

  it('#1628: another organisation entered while it waits is asked about, and an answer about the one before is not taken for it', async () => {
    rolesSession()
    let answerFirst = (_: LiveAccess) => {}
    setAccessRefetch(() => {
      asked++
      return asked === 1 ? new Promise((resolve) => { answerFirst = resolve }) : asked === 2 ? Promise.reject(failed(503)) : Promise.resolve(live(['products.view']))
    })
    settleAccess()
    rolesSession({ orgId: 'o2' })
    answerFirst(live(['payroll-people.view']))
    await tick()
    expect(pageAccessState('/payroll/employees', '').state).toBe('waiting')
    await new Promise(r => setTimeout(r, 2 * ASK_AGAIN_MS + 200))
    expect([asked, pageAccessState('/payroll/employees', '').state]).toEqual([3, 'blocked'])
    expect(pageAccessState('/inventory/products', '').state).toBe('open')
  }, 15_000)

  it('#1628: seconds apart however long it lasts, and a tab nobody looks at asks at once when it is looked at', async () => {
    const waits: number[] = []
    const realTimeout = globalThis.setTimeout
    const looked: Array<() => void> = []
    const document = g.document
    g.document = { visibilityState: 'visible', addEventListener: (_: string, fn: () => void) => { looked.push(fn) } }
    let fire = () => {}
    rolesSession()
    try {
      globalThis.setTimeout = ((fn: () => void, ms: number) => { waits.push(ms); fire = fn; return 1 }) as any
      setAccessRefetch(async () => { asked++; throw failed(503) })
      const turns = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
      settleAccess()
      for (let i = 0; i < 8; i++) { await turns(); fire() }
      await turns()
      expect(Math.max(...waits)).toBeLessThanOrEqual(ASK_AGAIN_MAX_MS)
      expect(Math.min(...waits.slice(2))).toBeGreaterThanOrEqual(ASK_AGAIN_MAX_MS / 2)
      g.document.visibilityState = 'hidden'
      fire()
      await turns()
      expect(waits.at(-1)).toBeGreaterThan(ASK_AGAIN_MAX_MS)
      const before = asked
      g.document.visibilityState = 'visible'
      for (const fn of looked) fn()
      expect(asked).toBe(before + 1)
    } finally {
      globalThis.setTimeout = realTimeout
      g.document = document
      setSession('', null)
      fire() // the timer it holds is this test's: let go of it
    }
  })
})

describe("FR-27.4: the role's landing page", () => {
  it('carried live, and where the session starts when its role opens it', () => {
    rolesSession()
    setLiveAccess(live(['sales-docs.view', 'products.view', 'dashboard.view'], '/inventory/products'))
    expect(liveLanding()).toBe('/inventory/products')
    expect(sessionViewer()?.landing).toBe('/inventory/products')
    expect(startPage(sessionViewer())).toBe('/inventory/products')
    expect(landingWithoutPortal(sessionViewer())).toBe('/inventory/products')
  })

  it('a landing the role does not open is ignored: the Dashboard, as without one', () => {
    rolesSession()
    setLiveAccess(live(['sales-docs.view', 'dashboard.view'], '/payroll/employees'))
    expect(startPage(sessionViewer())).toBe('/dashboard')
    setLiveAccess(live(['sales-docs.view', 'dashboard.view']))
    expect(sessionViewer()?.landing).toBeUndefined()
    expect(startPage(sessionViewer())).toBe('/dashboard')
  })

  // FR-34.51 (#1324): a role stored with its landing on a page the owner took away lands where that page redirects.
  it('a landing on Stock levels or Opening stock starts on the report and on the movements', () => {
    rolesSession()
    setLiveAccess(live(['movements.view', 'dashboard.view'], '/inventory/opening-stock'))
    expect(startPage(sessionViewer())).toBe('/inventory/movements')
    // A report's page opens with the Reports app and the report's own capability (FR-34.31): without them, the
    // Dashboard, as for any landing the role does not open.
    setLiveAccess(live(['stock-levels.view', 'reports.view', 'reports-inventory.stock-levels', 'dashboard.view'], '/inventory/stock-levels'))
    expect(startPage(sessionViewer())).toBe('/reports/stock-levels')
    setLiveAccess(live(['stock-levels.view', 'reports.view', 'dashboard.view'], '/inventory/stock-levels'))
    expect(startPage(sessionViewer())).toBe('/dashboard')
    setLiveAccess(live(['stock-levels.view', 'dashboard.view'], '/inventory/stock-levels'))
    expect(startPage(sessionViewer())).toBe('/dashboard')
  })

  it("a session sent out of the portal never lands on one of the portal's pages", () => {
    rolesSession({ areas: [] })
    setLiveAccess(live(['sales-docs.view', 'roles.edit'], '/settings/roles'))
    expect(startPage(sessionViewer())).toBe('/settings/roles')
    expect(landingWithoutPortal(sessionViewer())).toBe('/invoicing/')
  })

  it('belongs to its membership: another session in the tab reads none', () => {
    rolesSession()
    setLiveAccess(live(['products.view'], '/inventory/products'))
    rolesSession()
    expect(liveLanding()).toBeNull()
  })
})
