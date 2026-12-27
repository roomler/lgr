import { describe, it, expect } from 'bun:test'
import { homeWaitText, type HomeWaitStatus } from '../../../ui-shell/src/components/home-wait'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

type Translate = Parameters<typeof homeWaitText>[1]

/** The banner's `t` over one catalogue: a key it lacks comes back as the key, as vue-i18n renders it. */
function tOf(cat: unknown): Translate {
  const t = (key: string, params: Record<string, unknown> = {}) => {
    const msg = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cat)
    return typeof msg === 'string' ? msg.replace(/\{(\w+)\}/g, (_, p: string) => String(params[p])) : key
  }
  return t as unknown as Translate
}
const when = (v: string) => `<${v}>`
const since = '2026-12-08T13:00:00.000Z'
const detail = 'invoices; issued sales lgrai.app holds and the server does not: INV-2026-00099'
const text = (s: Partial<HomeWaitStatus>, t = tOf(en)) => homeWaitText({ home: 'here', moving: true, ...s }, t, when)

describe('the banner on a server while a move back waits (FR-20.80, B31 R12)', () => {
  it('says what the move back waits on and since when, with lgrai.app\'s detail as it gives it', () => {
    expect(text({ waiting: { on: 'digests', since, detail } })).toBe(`This organization is moving back to lgrai.app: nothing can be written until the move ends. lgrai.app has been waiting for a last comparison since <${since}> (${detail}).`)
    expect(text({ waiting: { on: 'pages', since, detail: '40 of 52' } })).toBe(`This organization is moving back to lgrai.app: nothing can be written until the move ends. lgrai.app has been waiting for its documents since <${since}> (40 of 52).`)
    expect(text({ waiting: { on: 'files', since } })).toBe(`This organization is moving back to lgrai.app: nothing can be written until the move ends. lgrai.app has been waiting for its files since <${since}>.`)
  })

  it('says nothing of its own without them, nor for a wait it does not know: the banner says what it said before', () => {
    expect(text({})).toBeNull()
    expect(text({ waiting: null })).toBeNull()
    expect(text({ waiting: { on: 'digests', since: '' } })).toBeNull()
    expect(text({ waiting: { on: 'placing', since } })).toBeNull()
    expect(text({ moving: false, waiting: { on: 'digests', since, detail } })).toBeNull()
    expect(text({ home: 'global', waiting: { on: 'digests', since, detail } })).toBeNull()
  })

  it('has its words in every language, with what it waits on, since when and the detail', () => {
    for (const cat of [en, bg, de, mk]) {
      const said = text({ waiting: { on: 'digests', since, detail } }, tOf(cat)) ?? ''
      expect(said).not.toContain('home.')
      expect(said).not.toContain('servers.')
      expect(said).toContain(`<${since}>`)
      expect(said).toContain(`(${detail})`)
    }
  })
})

describe('the banner on a server that was replaced, while its last documents are gathered (FR-20.84, #1681)', () => {
  const fenced = { home: 'global' as const, state: 'fenced', moving: false }

  it('says since when, in every language', () => {
    for (const cat of [en, bg, de, mk]) {
      const said = text({ ...fenced, waiting: { on: 'journal', since } }, tOf(cat)) ?? ''
      expect(said).toContain(`<${since}>`)
      expect(said).not.toContain('home.')
      // What it says without a wait stands first.
      expect(said.startsWith(cat.home.fenced)).toBe(true)
    }
  })

  it('says nothing of its own once it waits for nothing, nor on a server that was not replaced', () => {
    expect(text(fenced)).toBeNull()
    expect(text({ ...fenced, waiting: { on: 'digests', since } })).toBeNull()
    expect(text({ home: 'global', state: 'active', moving: false, waiting: { on: 'journal', since } })).toBeNull()
  })
})
