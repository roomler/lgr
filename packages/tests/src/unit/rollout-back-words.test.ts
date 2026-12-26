import { describe, expect, it } from 'bun:test'
import * as words from '../../../web/src/modules/portal/views/settings/rollout-back'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'

/** FR-20.128: why a till did not go back, on the Desktops page: a person's words in each language, never the shell's code. */

const LOCALES: Record<string, any> = { en, bg, de, mk }
/** What a shell says today, a system's own text, and nothing. */
const CODES = ['installer_ended', 'installer_did_not_start', 'kept_installer_invalid', 'no_rollback_kept', 'back_below_min', 'turn_not_kept', 'called_off', 'Access is denied. (os error 5)', null]
const at = '2026-12-26T18:00:00.000Z'
const nameOf = () => 'TILL-A'

const tOf = (locale: string) => (key: string, named: Record<string, unknown> = {}) => {
  const text = key.split('.').reduce((o, k) => o?.[k], LOCALES[locale])
  if (typeof text !== 'string') throw new Error(`${locale}: no words for ${key}`)
  return text.replace(/\{(\w+)\}/g, (_, k) => String(named[k] ?? `{${k}}`))
}
const ask = (why: string | null) => ({ id: 'i', desktopId: 'a', who: 'Maria', reason: 'slow', at, state: 'ended' as const, ended: 'cannot', endedBy: null, why })

describe('why a till did not go back', () => {
  for (const l of Object.keys(LOCALES)) {
    it(`${l}: every reason in words, with no code and nothing left unfilled`, () => {
      for (const why of CODES) {
        const said = [words.backAskText(tOf(l), ask(why), nameOf), words.notMadeText(tOf(l), { desktopId: 'a', at, reason: why, to: '1.2.2' }, '1.2.3', nameOf), words.notMadeText(tOf(l), { desktopId: 'a', at, reason: why, to: null }, '1.2.3', nameOf)]
        for (const text of said) {
          if (why) expect(text).not.toContain(why)
          expect(text).not.toMatch(/[{}—]|\w_\w/)
        }
      }
    })
  }

  it('one called off is said as that: no installer is blamed, and nobody is sent to install by hand', () => {
    const t = tOf('en')
    for (const text of [words.backAskText(t, ask('called_off'), nameOf), words.notMadeText(t, { desktopId: 'a', at, reason: 'called_off', to: '1.2.2' }, '1.2.3', nameOf)]) {
      expect(text).toContain('called off')
      expect(text).not.toMatch(/install|by hand/i)
    }
  })

  it('an ask whose installer did not do it does not say that the version is not kept', () => {
    expect(words.backAskText(tOf('en'), ask('installer_ended'), nameOf)).not.toContain('not kept')
    expect(words.backAskText(tOf('en'), ask('no_rollback_kept'), nameOf)).toContain('no longer keeps')
  })
})
