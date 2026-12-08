import { describe, it, expect } from 'bun:test'
import { moveBackWait, type MoveBackRow } from '../../../web/src/modules/portal/views/settings/move-back-wait'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

type Translate = Parameters<typeof moveBackWait>[1]

/** The page's `t` over one catalogue: a key it lacks comes back as the key, as vue-i18n renders it. */
function tOf(cat: unknown): Translate {
  const t = (key: string, params: Record<string, unknown> = {}) => {
    const msg = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cat)
    return typeof msg === 'string' ? msg.replace(/\{(\w+)\}/g, (_, p: string) => String(params[p])) : key
  }
  return t as unknown as Translate
}
const t = tOf(en)
/** A time as the page's caller says it, marked here so a case shows where the line puts it. */
const when = (v: string) => `<${v}>`
const wait = (m: Partial<MoveBackRow>) => moveBackWait({ state: 'copying', ...m }, t, when)
const ISO = '2026-12-08T10:00:00.000Z'
const sentence = '; issued sales lgrai.app holds and the server does not: INV-2026-00099'

describe('a move back that waits, on the Servers page (FR-20.80, B31 R11)', () => {
  it('shows nothing while it waits on nothing, or is not catching up', () => {
    expect(wait({})).toBeNull()
    expect(wait({ state: 'freezing', waiting: { on: 'pages', detail: '1 of 2' } })).toBeNull()
    expect(wait({ state: 'verifying', waiting: { on: 'digests', detail: 'invoices' } })).toBeNull()
  })

  it('shows what it waits on with lgrai.app\'s detail, and no sales while none are named', () => {
    expect(wait({ waiting: { on: 'pages', detail: '40 of 52' } })).toEqual({ waiting: 'waiting for its documents (40 of 52)', sales: [] })
    expect(wait({ waiting: { on: 'files', detail: null } })).toEqual({ waiting: 'waiting for its files', sales: [] })
    expect(wait({ waiting: { on: 'digests', detail: 'invoices' } })).toEqual({ waiting: 'waiting for a last comparison (invoices)', sales: [] })
    // A server that holds more than it sends ids for: nothing is named.
    expect(wait({ waiting: { on: 'digests', detail: 'invoices' }, salesOnlyHere: { count: null, numbers: null } })?.sales).toEqual([])
  })

  it('names the sales, says the move back cannot finish while they are missing on the server, and what a person can do today', () => {
    expect(wait({ waiting: { on: 'digests', detail: `invoices, contacts${sentence}` }, salesOnlyHere: { count: 1, numbers: ['INV-2026-00099'] } })).toEqual({
      waiting: 'waiting for a last comparison (invoices, contacts)',
      sales: [
        'Issued sales on lgrai.app\'s copy that are missing on the server: 1 (INV-2026-00099).',
        'The move back cannot finish while they are missing on the server.',
        'What you can do today: cancel the move back with “Abort the move” and keep working on the server.',
      ],
    })
  })

  it('names the first 50 it keeps, and how many more', () => {
    const numbers = Array.from({ length: 50 }, (_, i) => `INV-2026-${String(i + 1).padStart(5, '0')}`)
    const shown = wait({ waiting: { on: 'digests', detail: `invoices${sentence}` }, salesOnlyHere: { count: 53, numbers } })
    expect(shown?.sales[0]).toBe(`Issued sales on lgrai.app's copy that are missing on the server: 53 (${numbers.join(', ')} and 3 more).`)
  })

  it('says it in every language, naming the card\'s own button in that language', () => {
    for (const [lang, cat] of Object.entries({ en, bg, de, mk })) {
      const shown = moveBackWait({ state: 'copying', waiting: { on: 'digests', detail: `invoices${sentence}` }, salesOnlyHere: { count: 51, numbers: ['INV-2026-00099'] } }, tOf(cat), when)
      const abort = (cat as { servers: { move: { abort: string } } }).servers.move.abort
      expect({ lang, keys: [shown?.waiting ?? '', ...(shown?.sales ?? [])].filter(s => s.includes('servers.')), button: shown?.sales[2].includes(abort), numbers: shown?.sales[0].includes('INV-2026-00099') }).toEqual({ lang, keys: [], button: true, numbers: true })
    }
  })

  it('a wait with a time says since when, as the server\'s banner says it, in every language', () => {
    expect(wait({ waiting: { on: 'pages', since: ISO, detail: '40 of 52' } })).toEqual({ waiting: `waiting for its documents since <${ISO}> (40 of 52)`, sales: [] })
    expect(wait({ waiting: { on: 'files', since: ISO, detail: null } })).toEqual({ waiting: `waiting for its files since <${ISO}>`, sales: [] })
    for (const [lang, cat] of Object.entries({ en, bg, de, mk })) {
      const shown = moveBackWait({ state: 'copying', waiting: { on: 'files', since: ISO } }, tOf(cat), when)
      expect({ lang, key: shown?.waiting.includes('servers.'), time: shown?.waiting.includes(`<${ISO}>`) }).toEqual({ lang, key: false, time: true })
    }
  })

  it('a wait without a time says exactly today\'s line', () => {
    for (const since of [undefined, null, '']) {
      expect(wait({ waiting: { on: 'pages', since, detail: '40 of 52' } })).toEqual({ waiting: 'waiting for its documents (40 of 52)', sales: [] })
      expect(wait({ waiting: { on: 'files', since } })).toEqual({ waiting: 'waiting for its files', sales: [] })
    }
    // A time the caller cannot say is no time either.
    expect(moveBackWait({ state: 'copying', waiting: { on: 'files', since: 'not a time' } }, t, () => '')).toEqual({ waiting: 'waiting for its files', sales: [] })
  })

  it('a wait whose sales are named keeps its three sentences and says since when', () => {
    const sales = { count: 1, numbers: ['INV-2026-00099'] }
    const today = wait({ waiting: { on: 'digests', detail: `invoices, contacts${sentence}` }, salesOnlyHere: sales })
    const shown = wait({ waiting: { on: 'digests', since: ISO, detail: `invoices, contacts${sentence}` }, salesOnlyHere: sales })
    expect(today?.sales).toHaveLength(3)
    expect(shown).toEqual({ waiting: `waiting for a last comparison since <${ISO}> (invoices, contacts)`, sales: today?.sales ?? [] })
  })
})
