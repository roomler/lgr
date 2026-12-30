import { describe, it, expect } from 'bun:test'
import { keptCloudLeft, keptCloudRefusal, keptCloudRun, type KeptCloudLeftRow, type KeptCloudRun } from '../../../web/src/modules/portal/views/settings/kept-cloud'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

type Translate = Parameters<typeof keptCloudRun>[1]
type Has = Parameters<typeof keptCloudLeft>[2]

/** What a catalogue holds under a dotted key. */
const at = (cat: unknown, key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cat)

/** The page's `t` over one catalogue: a key it lacks comes back as the key, as vue-i18n renders it. */
function tOf(cat: unknown): Translate {
  const t = (key: string, params: Record<string, unknown> = {}) => {
    const msg = at(cat, key)
    return typeof msg === 'string' ? msg.replace(/\{(\w+)\}/g, (_, p: string) => String(params[p])) : key
  }
  return t as unknown as Translate
}
/** The page's `te` over one catalogue: whether it holds a line under the key. */
function teOf(cat: unknown): Has {
  const te = (key: string) => typeof at(cat, key) === 'string'
  return te as unknown as Has
}
/** Every line under a block, by its key below the block. */
function lines(o: unknown, prefix = ''): [string, string][] {
  if (typeof o === 'string') return [[prefix, o]]
  return Object.entries((o ?? {}) as Record<string, unknown>).flatMap(([k, v]) => lines(v, prefix ? `${prefix}.${k}` : k))
}

const t = tOf(en)
const te = teOf(en)
/** A time as the page's caller says it, marked here so a case shows where the line puts it. */
const when = (v: string) => `<${v}>`
const ASKED = '2026-12-08T10:00:00.000Z'
const LATER = '2026-12-08T10:05:00.000Z'
const say = (r: Partial<KeptCloudRun>, tr: Translate = t) => keptCloudRun({ runId: 'r1', state: 'requested', requestedAt: ASKED, ...r }, tr, when)
const left = (row: KeptCloudLeftRow) => keptCloudLeft(row, t, te)
const FAILED = 'It could not be asked for.'
/** The en and the em dash, named by their code points so that this file holds neither. */
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`)

describe('the sales lgrai.app\'s copy kept, on the server\'s status page (FR-20, B41)', () => {
  it('says a run that was asked for with since when, and that the server starts it by itself', () => {
    expect(say({})).toEqual({ state: `Asked for <${ASKED}>. This server starts by itself.`, error: null })
  })

  it('says a running run as the kept file says it, and a failed attempt of a run that goes on', () => {
    expect(say({ state: 'running' })).toEqual({ state: 'Bringing them into the books…', error: null })
    expect(say({ state: 'running', error: 'lgrai.app did not answer' }).error).toBe('The last attempt failed: lgrai.app did not answer. It goes on by itself.')
    expect(say({ error: 'lgrai.app did not answer' }).error).toBe('The last attempt failed: lgrai.app did not answer. It goes on by itself.')
  })

  it('says a done run with its time', () => {
    expect(say({ state: 'done', doneAt: LATER })).toEqual({ state: `In the books <${LATER}>`, error: null })
  })

  it('says a stop for an lgrai.app too old to know the request in the page\'s words, never its code', () => {
    const s = say({ state: 'ended', endedAt: LATER, code: 'cloud_too_old', error: 'cloud_too_old' })
    expect(s).toEqual({ state: `Stopped <${LATER}>: lgrai.app does not know this request yet and must be updated first. Nothing was brought in.`, error: null })
    expect(s.state).not.toContain('cloud_too_old')
  })

  it('says a stop for another reason with the server\'s error, once and not as an attempt that goes on', () => {
    expect(say({ state: 'ended', endedAt: LATER, error: 'the server could not read its books' })).toEqual({ state: `Stopped <${LATER}>: the server could not read its books`, error: null })
    // A stop with a code and no error says the code rather than nothing.
    expect(say({ state: 'ended', endedAt: LATER, code: 'something_new' }).state).toBe(`Stopped <${LATER}>: something_new`)
  })

  it('says a left row in the cloud run\'s own line first, with the server\'s detail under it as the server wrote it', () => {
    // number_taken has a line of the kept file too, which names the other side: the cloud run's own line wins.
    expect(left({ coll: 'invoices', docKey: 'k1', number: 'INV-2026-00042', reason: 'number_taken', detail: 'this server issued INV-2026-00042 as a credit note' }))
      .toEqual({ words: 'this server gave this number to another document: a credit note and a re-issue resolve it', caption: 'this server issued INV-2026-00042 as a credit note' })
    expect(left({ reason: 'missing_reference' })).toEqual({ words: 'it names something this server does not hold', caption: null })
    expect(left({ reason: 'held_here', detail: '' })).toEqual({ words: 'this server already holds it', caption: null })
  })

  it('falls back to the kept file\'s line, then to the server\'s detail, then to the code', () => {
    expect(left({ reason: 'kept_draft', detail: 'a draft only in the kept copy' })).toEqual({ words: 'a draft: a person decides', caption: null })
    expect(left({ reason: 'booking_failed', detail: 'E11000 duplicate key' })).toEqual({ words: 'it could not be booked', caption: null })
    expect(left({ reason: 'something_new', detail: 'what the server wrote' })).toEqual({ words: 'what the server wrote', caption: null })
    expect(left({ reason: 'something_new' })).toEqual({ words: 'something_new', caption: null })
  })

  it('says a refusal by its code, else the server\'s message, else that it could not be asked for', () => {
    expect(keptCloudRefusal({ code: 'org_home_elsewhere', message: 'the organization lives elsewhere' }, t)).toBe('This organization does not live on this server now.')
    expect(keptCloudRefusal({ code: 'not_full', message: 'the link is not full' }, t)).toBe('This server\'s link to lgrai.app is not at Full.')
    expect(keptCloudRefusal({ code: 'already_running' }, t)).toBe('This server is already bringing them into the books.')
    expect(keptCloudRefusal({ code: 'not_found', message: 'No such organization' }, t)).toBe('No such organization')
    expect(keptCloudRefusal({ code: 'not_found' }, t)).toBe(FAILED)
    expect(keptCloudRefusal({ message: '' }, t)).toBe(FAILED)
    expect(keptCloudRefusal(undefined, t)).toBe(FAILED)
  })

  it('holds every line in all four languages, with the same names in braces, lgrai.app untranslated and no en or em dash', () => {
    const block = (cat: unknown) => lines(at(cat, 'serverStatus.kept.cloud'))
    const names = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join()
    const english = new Map(block(en))
    expect(english.size).toBeGreaterThan(15)
    for (const cat of [en, bg, de, mk]) {
      const said = block(cat)
      expect(said.map(([k]) => k).sort()).toEqual([...english.keys()].sort())
      for (const [k, v] of said) {
        expect(`${k}: ${v}`).not.toMatch(DASHES)
        expect(`${k}: ${names(v)}`).toBe(`${k}: ${names(english.get(k) ?? '')}`)
      }
      for (const k of ['title', 'intro', 'action', 'dialogIntro', 'tooOld']) expect(String(at(cat, `serverStatus.kept.cloud.${k}`))).toContain('lgrai.app')
      const tr = tOf(cat)
      for (const r of [{}, { state: 'ended', endedAt: LATER, code: 'cloud_too_old' }]) expect(say(r, tr).state).not.toContain('serverStatus.')
      expect(keptCloudRefusal({ code: 'not_full' }, tr)).not.toContain('serverStatus.')
    }
  })
})

describe('the reasons on the server\'s own page of what a re-seed kept (#1756)', () => {
  /** What the kept file's import says of a document it leaves for a person (`fenced-import.service.ts`, `kept-import.service.ts`). */
  const REASONS = [
    'same_id', 'unique_conflict', 'number_taken', 'sent_again', 'missing_reference', 'kept_draft', 'booking_failed', 'booked_in_part',
    'session_not_journaled', 'number_clash', 'in_doubt', 'return_not_booked', 'late_sales',
  ]
  for (const [lang, cat] of Object.entries({ en, bg, de, mk })) {
    it(`${lang}: each has words, in the language`, () => {
      expect(REASONS.filter(r => !teOf(cat)(`serverStatus.kept.reason.${r}`))).toEqual([])
      if (lang !== 'en') expect(REASONS.filter(r => at(cat, `serverStatus.kept.reason.${r}`) === at(en, `serverStatus.kept.reason.${r}`))).toEqual([])
    })
  }
})
