/**
 * FR-20.152 (B48): what a server's status page says of the way back to the version before, in each language, as the page
 * itself puts it together: every code the supervisor, the helper and the API answer has words of its own.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatDateTime } from 'ui-shared/format'
import { settleBefore, wayBackBefore, wayBackSays, wayBackWhy, type WayBack } from '../../../web/src/modules/portal/views/settings/way-back-card'

const REPO = join(import.meta.dir, '../../../..')
const LANGUAGES = ['en', 'bg', 'de', 'mk'] as const

/** The words of `locale`, as vue-i18n puts them; a key or a value that is missing fails. */
function wordsOf(locale: string): any {
  const all = JSON.parse(readFileSync(join(REPO, 'packages/ui-shared/src/locales', `${locale}.json`), 'utf8'))
  return (key: string, params: Record<string, unknown> = {}) => {
    const text = key.split('.').reduce((o: any, k) => o?.[k], all)
    if (typeof text !== 'string') throw new Error(`${locale} has no ${key}`)
    return text.replace(/\{(\w+)\}/g, (_, name) => {
      if (params[name] === undefined) throw new Error(`${locale} ${key} misses ${name}`)
      return String(params[name])
    })
  }
}

const OPEN: WayBack = { from: '0.1.20', to: '0.1.19', by: 'restart', confirmedAt: '2026-12-28T06:00:00Z', refused: null, goingBack: null, asked: null, last: null }
const ASKED = { from: '0.1.20', to: '0.1.19', askedAt: '2026-12-30T10:00:00Z', by: 'Ivan', reason: 'A wrong total' }
const STANDS = { ...ASKED, endsAt: '2026-12-30T11:00:00Z', takenUp: false, ask: 'ask-one-1' }

/** That the server gave no answer, or that it is asked on. */
const NO_ANSWER_OR_ASKED_ON = { en: /not answered|asked on until|asked again/, bg: /не е отговорил|изпраща/, de: /nicht geantwortet|gefragt/, mk: /не одговорил|испраќа/ }

/** The codes written in the sources that answer them. */
function codes(): string[] {
  const read = (p: string) => readFileSync(join(REPO, p), 'utf8')
  const install = read('packages/server/src/install.rs')
  const backTo = install.slice(install.indexOf('pub fn back_to('), install.indexOf('pub fn going_back_marked('))
  return [...new Set([
    ...[...backTo.matchAll(/no\("(\w+)"/g)],
    ...[...install.matchAll(/NotGoneBack::new\("(\w+)"/g)],
    ...[...read('packages/server/src/helper.rs').matchAll(/not_gone_back\("(\w+)"|NotGoneBack::new\("(\w+)"/g)],
    ...[...read('packages/server/src/way_back_page.rs').split('mod tests')[0]!.matchAll(/NotGoneBack::new\("(\w+)"|\{ "(\w+_\w+)" \}/g)],
    ...[...read('packages/services/src/biz/node/way-back-ask.service.ts').matchAll(/return '(?!moved)(\w+_?\w+)'|why: '(?=taken_back)(\w+)'|WayBackError\(\d+, '(\w+)'/g)],
    // FR-20.153: the settle's, and what lgrai.app and the server answer of its asks.
    ...[...read('packages/server/src/helper/page_ask.rs').matchAll(/no\("(\w+)"/g)],
    ...[...read('packages/services/src/biz/node/way-back-ask.service.ts').matchAll(/end\('(\w+)'\)/g)],
    ...[...read('packages/services/src/biz/node/cloud-ask.service.ts').matchAll(/return '(?!global)(\w+)'|why: '(no_right)'|WayBackError\(\d+, '(\w+)'|\? '(expired|clock_changed)'/g)],
  ].map(m => (m[1] ?? m[2] ?? m[3] ?? m[4])!))]
}

describe('the way back on the server\'s status page (FR-20.152)', () => {
  it('has words for every code, in each language', () => {
    const all = codes()
    for (const known of ['settled', 'watched', 'under_way', 'other_version', 'in_flight', 'cannot_read', 'not_whole', 'state_missing', 'till_turn', 'updating', 'supervisor_silent', 'elsewhere', 'expired', 'clock_changed', 'taken_back', 'no_ask', 'taken_up', 'settling', 'went_back_since', 'clone', 'taken', 'no_right']) expect(all).toContain(known)
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const unknown = wayBackWhy('no_such_code', t)
      expect(wayBackWhy(null, t)).toBe(unknown)
      for (const code of [...all, 'not_made'].filter(c => !['not_known', 'outcome_unknown', 'marked', 'may_have_begun', 'no_right_unheard'].includes(c))) expect([code, wayBackWhy(code, t) === unknown]).toEqual([code, false])
    }
  })

  it('offers the button only where it can be asked, and says what stands or why not', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      expect(wayBackSays(OPEN, t)).toMatchObject({ can: true, now: '', why: '', came: '' })
      expect(wayBackSays({ ...OPEN, refused: 'settled', to: null }, t)).toMatchObject({ can: false, why: t('serverStatus.wayBack.why.settled') })
      const asked = wayBackSays({ ...OPEN, asked: STANDS }, t)
      expect([asked.can, asked.now.includes('0.1.19'), asked.nowBy.includes('Ivan')]).toEqual([false, true, true])
      const last = { ...ASKED, at: '2026-12-30T10:01:00Z', code: 'marked' }
      expect(wayBackSays({ ...OPEN, refused: 'under_way', goingBack: { left: '0.1.20', to: '0.1.19', at: null }, last }, t)).toMatchObject({ can: false, came: '' })
      const made = wayBackSays({ ...OPEN, last }, t)
      expect([made.cameBad, made.came.includes('0.1.19')]).toEqual([false, true])
      expect(wayBackSays({ ...OPEN, last: { ...last, code: 'in_flight' } }, t)).toMatchObject({ can: true, cameBad: true, came: expect.stringContaining(t('serverStatus.wayBack.why.in_flight')) })
    }
  })

  it('says until when an ask stands, before the yes and while it does, and offers to take it back until the server has begun', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      expect(wayBackBefore(OPEN, t)).toContain(t('serverStatus.wayBack.standsFor'))
      const stands = wayBackSays({ ...OPEN, asked: STANDS }, t)
      expect([stands.takeBack, stands.until.length > 20, stands.until === t('serverStatus.wayBack.begun')]).toEqual(['ask-one-1', true, false])
      expect(wayBackSays({ ...OPEN, asked: { ...STANDS, takenUp: true } }, t)).toMatchObject({ takeBack: null, until: t('serverStatus.wayBack.begun') })
      // Another organization's: until when, and no way to take it back.
      expect(wayBackSays({ ...OPEN, asked: { ...STANDS, ask: undefined } }, t)).toMatchObject({ takeBack: null, until: stands.until })
      for (const [code, cameBad] of [['expired', true], ['clock_changed', true], ['taken_back', false]] as const) {
        const ended = wayBackSays({ ...OPEN, last: { ...ASKED, at: '2026-12-30T11:00:00Z', code } }, t)
        expect([ended.can, ended.cameBad, ended.came.includes(t(`serverStatus.wayBack.why.${code}`))]).toEqual([true, cameBad, true])
      }
    }
  })

  it('says of one that was begun and not heard of again that what came of it is not known', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const last = { ...ASKED, at: '2026-12-30T11:00:00Z', code: 'outcome_unknown' }
      expect(wayBackSays({ ...OPEN, last }, t)).toMatchObject({ can: true, cameBad: true, came: t('serverStatus.wayBack.lastUnknown', { from: '0.1.20', to: '0.1.19', when: formatDateTime(ASKED.askedAt) }) })
    }
  })

  it('says how the shop stands still by the way it is made, and what a restart does to a backup', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      // A handover is called off by a backup at work, and cuts none.
      expect([wayBackBefore(OPEN, t).includes(t('serverStatus.wayBack.backup')), wayBackBefore({ ...OPEN, by: 'handover' }, t).includes(t('serverStatus.wayBack.backup'))]).toEqual([true, false])
      expect(wayBackBefore(OPEN, t)).toContain(t('serverStatus.wayBack.gapRestart'))
      const handover = wayBackBefore({ ...OPEN, by: 'handover' }, t)
      expect([handover.includes(t('serverStatus.wayBack.gapHandover')), handover.includes(t('serverStatus.wayBack.gapRestart'))]).toEqual([true, false])
      expect(handover[0]).toBe(t('serverStatus.wayBack.nothingLost'))
    }
  })

  // FR-20.153: the same card on lgrai.app's page of the server.
  it('says on lgrai.app whether the server has the ask, and offers the settle only where one can be asked', () => {
    const cloud = { ...OPEN, settleRefused: null }
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      expect(wayBackSays(cloud, t)).toMatchObject({ can: true, settle: true, intro: t('serverStatus.wayBack.cloud.intro', { from: '0.1.20', to: '0.1.19' }) })
      expect([wayBackSays(OPEN, t).settle, wayBackSays({ ...cloud, settleRefused: 'not_confirmed' }, t).settle]).toEqual([false, false])
      expect(wayBackBefore(cloud, t)).toContain(t('serverStatus.wayBack.cloud.standsFor'))
      expect(settleBefore(cloud, t)[0]).toBe(t('serverStatus.wayBack.cloud.settle1'))
      // Nothing goes back with it.
      expect(settleBefore(cloud, t)).not.toContain(t('serverStatus.wayBack.whole'))
      const heard = (over: object) => wayBackSays({ ...cloud, asked: { ...STANDS, ...over } }, t)
      expect(heard({ heard: null }).heard).toBe(t('serverStatus.wayBack.cloud.notHeard'))
      expect(heard({ heard: { state: 'waits', code: 'till_turn' } }).heard).toContain(t('serverStatus.wayBack.why.till_turn'))
      expect(heard({ heard: { state: 'stands', code: null }, takingBack: true })).toMatchObject({ heard: t('serverStatus.wayBack.cloud.takingBack'), takeBack: null })
      expect(wayBackSays({ ...OPEN, asked: STANDS }, t).heard).toBe('')
      const settled = (code: string) => wayBackSays({ ...cloud, last: { ...ASKED, kind: 'settle', at: null, code } }, t)
      expect([settled('settled_now').cameBad, settled('went_back_since').cameBad]).toEqual([false, true])
      expect(settled('outcome_unknown').came).toBe(t('serverStatus.wayBack.cloud.settleUnknown', { from: '0.1.20', when: formatDateTime(ASKED.askedAt) }))
      // The way back's own words: never "was not made", nor "nothing was changed", of one that may have been made.
      const back = (code: string) => wayBackSays({ ...cloud, last: { ...ASKED, kind: 'way-back', at: null, code } }, t).came
      const v = { from: '0.1.20', to: '0.1.19', when: formatDateTime(ASKED.askedAt) }
      expect([back('may_have_begun'), back('taken'), back('no_right_unheard'), settled('no_right_unheard').came]).toEqual([
        t('serverStatus.wayBack.cloud.lastMaybe', v), t('serverStatus.wayBack.cloud.lastTook', v), t('serverStatus.wayBack.cloud.noRightUnheard', v), t('serverStatus.wayBack.cloud.noRightUnheard', v),
      ])
      expect(settled('may_have_begun').came).toBe(settled('outcome_unknown').came)
      // True too where the server had answered that it waits, and once a new ask stands, which alone is said then.
      expect(back('may_have_begun')).not.toMatch(NO_ANSWER_OR_ASKED_ON[locale])
      expect(back('no_right')).toContain(t('serverStatus.wayBack.why.no_right'))
      expect(settled('went_back_since').came).toContain(t('serverStatus.wayBack.why.went_back_since'))
    }
  })
})
