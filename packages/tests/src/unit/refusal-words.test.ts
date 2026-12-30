import { describe, it, expect, afterAll, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { memoryStorage, withSetup } from '../helpers/vue-harness'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'
import { TAKEN_LISTS } from 'services/biz/taken-name'

// The browser's storage before anything of the UI loads: its plugins read it as they are imported.
const storage = memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { setSession } = await import('ui-shared/session/session')
const { refusalWords, sayRefusalsIn, SHOP_SERVER_SILENT } = await import('ui-shared/composables/refusal-words')
const { httpClient } = await import('ui-shared/composables/useHttpClient')
const { useSnackbar } = await import('ui-shared/composables/useSnackbar')
const { useAppStore } = await import('ui-shared/stores/app.store')
const { accessSettled, setLiveAccess, whenAccessSettled, ASK_AGAIN_MS } = await import('ui-shared/access/live-grant')
// The session's window, once Vuetify is loaded (it takes one for a whole browser).
const g = globalThis as any
const real = { window: g.window, document: g.document }
g.window = { sessionStorage: g.sessionStorage, localStorage: g.localStorage, addEventListener() {}, location: { pathname: '/', hash: '' } }
g.document = { addEventListener() {}, querySelector: () => null, visibilityState: 'visible' }

/**
 * #1628: a refusal said by its code is in the reader's language from the first request of a page, before any shell is
 * mounted, and at the sign-in, where there is none. The words are set once, as the app starts (`web/src/main.ts`).
 */

const LANGUAGES: Record<string, any> = { en, bg, de, mk }
const at = (cat: any, key: string): unknown => key.split('.').reduce((o, k) => o?.[k], cat)
const wordsOf = (cat: any) => ({ t: (key: string) => String(at(cat, key) ?? key), te: (key: string) => at(cat, key) !== undefined })
const token = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`
const signIn = () => setSession(token({ id: `w${Math.random()}`, orgId: 'o1', rid: 'r1', exp: 4102444800 }), { id: 'o1', slug: 'o1', name: 'O1' } as any)
const { snackbar, hideSnackbar } = useSnackbar()
const adapter = httpClient.defaults.adapter
const refuse = (status: number, data: unknown) => (config: any) => Promise.reject(Object.assign(new Error('refused'), { config, response: { status, data, headers: {}, config } }))

afterEach(() => {
  httpClient.defaults.adapter = adapter
  setSession('', null)
  setLiveAccess(null)
  snackbar.queue = []
  hideSnackbar()
})
afterAll(() => {
  storage.restore()
  g.window = real.window
  g.document = real.document
})

describe('the words of a refusal that could not check', () => {
  for (const [lang, cat] of Object.entries(LANGUAGES)) {
    it(`${lang}: the role, to a person signed in and at the sign-in; the till; each its own sentence`, () => {
      signIn()
      const signedIn = refusalWords(wordsOf(cat), 'role_check_unavailable')
      const till = refusalWords(wordsOf(cat), 'desktop_check_unavailable')
      setSession('', null)
      const signingIn = refusalWords(wordsOf(cat), 'role_check_unavailable')
      expect([signedIn, signingIn, till]).toEqual([cat.common.roleCheckUnavailable, cat.auth.errors.role_check_unavailable, cat.common.tillCheckUnavailable])
      expect(new Set([signedIn, signingIn, till]).size).toBe(3)
    })
  }

  it('the shell\'s word that the shop\'s server does not answer: what to do about it, in each language (#1701)', () => {
    const said = Object.values(LANGUAGES).map(cat => refusalWords(wordsOf(cat), SHOP_SERVER_SILENT))
    expect(said).toEqual(Object.values(LANGUAGES).map(cat => cat.common.shopServerSilent))
    expect(new Set(said).size).toBe(4)
    // The code of LGR Desktop's own proxy (`proxy.rs#unanswered`): a till from before says it too.
    const proxy = readFileSync(join(import.meta.dir, '../../../desktop/src-tauri/src/proxy.rs'), 'utf8')
    expect(proxy).toContain(`json(StatusCode::BAD_GATEWAY, "${SHOP_SERVER_SILENT}"`)
  })

  it('a duplicate of a list with no words of its own: the fields when they are known, in each language (#1832)', () => {
    for (const cat of Object.values(LANGUAGES)) {
      const named = refusalWords({ ...wordsOf(cat), t: (key, more) => `${at(cat, key)}|${more?.fields ?? ''}` }, 'duplicate_record', { fields: ['startDate', 'number'] })
      expect([named, refusalWords(wordsOf(cat), 'duplicate_record', { fields: [] }), refusalWords(wordsOf(cat), 'duplicate_record')])
        .toEqual([`${cat.common.duplicateRecordOf}|startDate, number`, cat.common.duplicateRecord, cat.common.duplicateRecord])
    }
    expect(new Set(Object.values(LANGUAGES).map(cat => cat.common.duplicateRecordOf)).size).toBe(4)
  })

  it('a code it does not know keeps the server\'s sentence', () => {
    expect(refusalWords(wordsOf(en), 'whatever')).toBeNull()
    // #1805: a list with no page has no word in the menu: the server's sentence stands.
    expect([refusalWords(wordsOf(en), 'name_taken', { value: 'x' }), refusalWords(wordsOf(en), 'name_taken_by_deleted', { value: 'x', list: 'lots' })]).toEqual([null, null])
  })
})

describe('a page load whose first question fails', () => {
  it('says it once, in the reader\'s language, though the language had not loaded; the repeats say nothing', async () => {
    let loaded = false
    let load = () => {}
    const ready = new Promise<void>((resolve) => { load = () => { loaded = true; resolve() } })
    const stop = sayRefusalsIn({ global: { ...wordsOf(bg), t: (key: string) => (loaded ? wordsOf(bg).t(key) : key) } } as any, ready)
    try {
      signIn()
      let asked = 0
      httpClient.defaults.adapter = (config) => { asked++; return refuse(503, { code: 'role_check_unavailable', message: 'the server said' })(config) }
      await withSetup(() => useAppStore()) // registers how the page asks (`setAccessRefetch`)
      const settled = whenAccessSettled()
      setTimeout(load, 20)
      await settled
      expect([snackbar.visible, snackbar.message]).toEqual([true, bg.common.roleCheckUnavailable])
      hideSnackbar()
      await new Promise(r => setTimeout(r, ASK_AGAIN_MS + 200))
      expect(asked).toBe(2)
      expect([snackbar.visible, snackbar.queue.length, accessSettled()]).toEqual([false, 0, false])
    } finally {
      stop()
    }
  }, 15_000)
})

describe('a name another row of the list holds (#1805)', () => {
  for (const [lang, cat] of Object.entries(LANGUAGES)) {
    it(`${lang}: the name and the list as the menu names it; a deleted one, and the way back where there is one`, () => {
      const words = { ...wordsOf(cat), t: (key: string, named: Record<string, unknown> = {}) => String(at(cat, key) ?? key).replace(/\{(\w+)\}/g, (_, k) => String(named[k])) }
      for (const { list } of Object.values(TAKEN_LISTS)) {
        if (!list) continue
        const say = (code: string, back: boolean) => refusalWords(words, code, { value: 'Болтове', list, back })!
        const said = [say('name_taken', false), say('name_taken_by_deleted', false), say('name_taken_by_deleted', true)]
        expect([list, new Set(said).size, said.every(s => s.includes('Болтове') && s.includes(cat.nav[list]) && !s.includes('{'))]).toEqual([list, 3, true])
        expect(said[2]!.length).toBeGreaterThan(said[1]!.length)
      }
    })
  }
})
