import { describe, it, expect } from 'bun:test'
import {
  oldCopyDocuments,
  oldCopyLastTry,
  oldCopyLine,
  oldCopyNameMatches,
  oldCopyRefusal,
  oldCopyShown,
  type OldCopy,
  type OldCopyRequest,
} from '../../../web/src/modules/portal/views/settings/old-copy-card'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

type Translate = Parameters<typeof oldCopyLine>[1]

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
/** Every line under a block, by its key below the block. */
function lines(o: unknown, prefix = ''): [string, string][] {
  if (typeof o === 'string') return [[prefix, o]]
  return Object.entries((o ?? {}) as Record<string, unknown>).flatMap(([k, v]) => lines(v, prefix ? `${prefix}.${k}` : k))
}

const t = tOf(en)
/** A time as the page's caller says it, marked here so a case shows where the line puts it. */
const when = (v: string) => `<${v}>`
const ASKED = '2026-12-08T10:00:00.000Z'
const REMOVED = '2026-12-08T10:05:00.000Z'
const HEARD = '2026-12-08T10:06:00.000Z'
const TRIED = '2026-12-08T10:07:00.000Z'
const request = (r: Partial<OldCopyRequest> = {}): OldCopyRequest => ({ requestId: 'q1', phase: 'requested', requestedAt: ASKED, by: 'Server Admin', ...r })
const copy = (c: Partial<OldCopy> = {}): OldCopy => ({ state: 'removable', name: 'Test Org', open: null, last: null, ...c })
const line = (r: Partial<OldCopyRequest>) => oldCopyLine(request(r), t, when)
const FAILED = at(en, 'serverStatus.kept.failed')

describe('whether the old copy card is there (FR-20, B42)', () => {
  it('is not there before the read answered', () => {
    expect(oldCopyShown(null)).toBe(false)
    expect(oldCopyShown(undefined)).toBe(false)
  })

  it('is not there where the organization lives on this server and no removal was asked for', () => {
    expect(oldCopyShown(copy({ state: 'lives_here' }))).toBe(false)
  })

  it('is there for every other state, with and without a request open or finished', () => {
    for (const state of ['removable', 'moving', 'fenced', 'nothing_here']) {
      expect(oldCopyShown(copy({ state }))).toBe(true)
      expect(oldCopyShown(copy({ state, open: request() }))).toBe(true)
      expect(oldCopyShown(copy({ state, last: request({ phase: 'refused' }) }))).toBe(true)
    }
  })

  it('is there where the organization lives on this server and a removal is open or finished', () => {
    expect(oldCopyShown(copy({ state: 'lives_here', open: request() }))).toBe(true)
    expect(oldCopyShown(copy({ state: 'lives_here', last: request({ phase: 'removed', removedAt: REMOVED, heardAt: HEARD }) }))).toBe(true)
  })
})

describe('a removal request in the page words, by its phase', () => {
  it('says when it was asked for and by whom', () => {
    expect(line({})).toBe(`Asked for <${ASKED}> by Server Admin. This server asks lgrai.app first.`)
  })

  it('says an administrator where the asker is not known', () => {
    expect(line({ by: null })).toBe(`Asked for <${ASKED}> by an administrator. This server asks lgrai.app first.`)
  })

  it('says that lgrai.app confirmed, and that the removal is under way', () => {
    expect(line({ phase: 'confirmed' })).toBe('lgrai.app confirmed. The removal starts by itself.')
    expect(line({ phase: 'removing' })).toBe('The removal is under way.')
  })

  it('says a removal that lgrai.app has not heard of yet', () => {
    expect(line({ phase: 'removed', removedAt: REMOVED, heardAt: null })).toBe(
      `Removed <${REMOVED}>. lgrai.app has not heard of it yet: this server tells it again by itself.`,
    )
  })

  it('says a removal that lgrai.app recorded, with who asked for it', () => {
    expect(line({ phase: 'removed', removedAt: REMOVED, heardAt: HEARD })).toBe(
      `Removed <${REMOVED}>, asked for by Server Admin. lgrai.app recorded it <${HEARD}>.`,
    )
    expect(line({ phase: 'removed', removedAt: REMOVED, heardAt: HEARD, by: null })).toBe(
      `Removed <${REMOVED}>, asked for by an administrator. lgrai.app recorded it <${HEARD}>.`,
    )
  })

  it('says a refusal with the words the server wrote', () => {
    const refusal = { code: 'cloud_says_home_here', words: 'lgrai.app answered that the organization lives on this server.' }
    expect(line({ phase: 'refused', refusal })).toBe(`Refused <${ASKED}>: lgrai.app answered that the organization lives on this server.`)
  })
})

describe('the last try to tell lgrai.app of a removal', () => {
  it('is not said before a try', () => {
    expect(oldCopyLastTry(null, t, when)).toBeNull()
    expect(oldCopyLastTry(undefined, t, when)).toBeNull()
  })

  it('says the status of the answer', () => {
    expect(oldCopyLastTry({ triedAt: TRIED, status: 503, code: null }, t, when)).toBe(`Last try to tell lgrai.app: <${TRIED}>, result: 503`)
  })

  it('says the code of the answer with its status', () => {
    expect(oldCopyLastTry({ triedAt: TRIED, status: 409, code: 'not_known' }, t, when)).toBe(`Last try to tell lgrai.app: <${TRIED}>, result: 409 (not_known)`)
  })

  it('says no answer where nothing answered', () => {
    expect(oldCopyLastTry({ triedAt: TRIED, status: null, code: null }, t, when)).toBe(`Last try to tell lgrai.app: <${TRIED}>, result: no answer`)
  })
})

describe('what a removal took', () => {
  it('sums the documents of every collection it lists', () => {
    const documents = [{ name: 'invoices', count: 12 }, { name: 'contacts', count: 3 }, { name: 'users', count: 1 }]
    expect(oldCopyDocuments(documents, t)).toBe('16 documents in 3 collections were removed.')
  })

  it('says none where it lists none', () => {
    expect(oldCopyDocuments(null, t)).toBe('0 documents in 0 collections were removed.')
    expect(oldCopyDocuments([], t)).toBe('0 documents in 0 collections were removed.')
  })
})

describe('a refused request to remove the old copy', () => {
  it('says the six refusals the page knows in its own words', () => {
    expect(oldCopyRefusal({ code: 'name_differs', message: 'name differs' }, t)).toBe("That is not the organization's name.")
    expect(oldCopyRefusal({ code: 'lives_here' }, t)).toBe('The organization lives on this server: there is no old copy to remove.')
    expect(oldCopyRefusal({ code: 'moving' }, t)).toBe('A move or a restore holds the organization now. Nothing can be removed until that has ended.')
    expect(oldCopyRefusal({ code: 'fenced', message: 'fenced' }, t)).toBe(
      "This server fenced the organization when lgrai.app's copy was promoted. An old copy left by a promotion cannot be removed on this page in this release.",
    )
    expect(oldCopyRefusal({ code: 'nothing_here' }, t)).toBe("Nothing of the organization is in this server's database.")
    expect(oldCopyRefusal({ code: 'already_requested' }, t)).toBe('A removal has already been asked for.')
  })

  it('says any other refusal with the message of the server', () => {
    expect(oldCopyRefusal({ code: 'not_found', message: 'Organization not found' }, t)).toBe('Organization not found')
  })

  it('says the page failure where the server gave no message', () => {
    expect(oldCopyRefusal({ code: 'unheard_of' }, t)).toBe(FAILED)
    expect(oldCopyRefusal(null, t)).toBe(FAILED)
  })
})

describe('the name typed to ask for the removal', () => {
  it('matches the name of the copy, spaces around it aside', () => {
    expect(oldCopyNameMatches('Test Org', 'Test Org')).toBe(true)
    expect(oldCopyNameMatches('  Test Org ', 'Test Org')).toBe(true)
  })

  it('does not match another text, another case, nothing, or a copy without a name', () => {
    expect(oldCopyNameMatches('Test', 'Test Org')).toBe(false)
    expect(oldCopyNameMatches('test org', 'Test Org')).toBe(false)
    expect(oldCopyNameMatches('', 'Test Org')).toBe(false)
    expect(oldCopyNameMatches('', null)).toBe(false)
    expect(oldCopyNameMatches('Test Org', null)).toBe(false)
  })
})

describe('the old copy block in each language', () => {
  const KEYS = [
    'title', 'intro', 'goes', 'stays', 'asksFirst', 'after', 'nameLabel', 'action', 'confirm', 'asked',
    'phase.requested', 'phase.confirmed', 'phase.removing', 'phase.removedNotHeard', 'phase.removedHeard', 'phase.refused',
    'lastTry', 'noAnswer', 'byUnknown', 'moving', 'fenced', 'sent.sending', 'sent.sent', 'sent.refused', 'sent.leftOut', 'sent.leftOutYet', 'sent.no_room', 'sent.no_room_there', 'sent.how', 'nothingHere', 'lastTitle', 'documents', 'gone',
    'refused.name_differs', 'refused.lives_here', 'refused.moving', 'refused.fenced', 'refused.nothing_here', 'refused.already_requested',
  ]
  const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const block = (cat: unknown) => lines(at(cat, 'serverStatus.oldCopy')).sort(([a], [b]) => byKey(a, b))
  /** A line's shape: its key, its placeholders, and whether it names lgrai.app. */
  const shape = (cat: unknown) => block(cat).map(([k, s]) => [k, (s.match(/\{\w+\}/g) ?? []).sort().join(' '), s.includes('lgrai.app')])
  const dashed = (s: string) => [...s].some(c => c.codePointAt(0) === 0x2013 || c.codePointAt(0) === 0x2014)

  it('en holds every line the card says', () => {
    expect(block(en).map(([k]) => k)).toEqual([...KEYS].sort(byKey))
  })

  for (const [lang, cat] of [['bg', bg], ['de', de], ['mk', mk]] as const) {
    it(`${lang} holds every line of en with its placeholders and lgrai.app as it is, none left in English`, () => {
      expect(shape(cat)).toEqual(shape(en))
      const english = new Map(block(en))
      for (const [k, s] of block(cat)) {
        expect(s.trim().length).toBeGreaterThan(0)
        expect(s).not.toBe(english.get(k))
      }
    })
  }

  it('no line in any language holds an en or em dash', () => {
    for (const cat of [en, bg, de, mk]) expect(block(cat).filter(([, s]) => dashed(s))).toEqual([])
  })
})
