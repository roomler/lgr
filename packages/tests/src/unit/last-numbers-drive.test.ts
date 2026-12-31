/** FR-20.154 (#1891): what the page says when the numbering is not unlocked for want of the backup drive's numbers, in each language. */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { driveRefusal, shopTime } from '../../../web/src/modules/portal/views/settings/last-numbers-drive'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

const words = (cat: unknown) => ((key: string, params: Record<string, unknown> = {}) => {
  const text = key.split('.').reduce<any>((o, k) => o?.[k], cat)
  if (typeof text !== 'string') throw new Error(`no words for ${key}`)
  return text.replace(/\{(\w+)\}/g, (_, name) => String(params[name]))
}) as unknown as Parameters<typeof driveRefusal>[1]
const FOLDER = 'E:\\LGR backup'

describe('the backup drive\'s numbers are not known (FR-20.154)', () => {
  it('each refusal has words of its own in each language, with the folder, and that nothing was changed', () => {
    for (const [cat, minute, nothing] of [[en, 'in a minute', 'Nothing was changed'], [bg, 'след минута', 'Нищо не е променено'], [de, 'in einer Minute', 'Es wurde nichts geändert'], [mk, 'за една минута', 'Ништо не е променето']] as const) {
      const t = words(cat)
      const silent = driveRefusal({ code: 'drive_silent', goOn: false, folder: FOLDER }, t)!
      const still = driveRefusal({ code: 'drive_silent', goOn: true, folder: FOLDER }, t)!
      const missing = driveRefusal({ code: 'drive_missing', goOn: true, folder: FOLDER }, t)!
      expect([silent.goOn, still.goOn, missing.goOn]).toEqual([false, true, true])
      expect(new Set([silent.text, still.text, missing.text]).size).toBe(3)
      for (const { text } of [silent, still, missing]) expect([text.includes(FOLDER), text.includes(nothing)]).toEqual([true, true])
      expect(silent.text).toContain(minute)
      // Past the minute too: a healthy drive may be busy with a long copy.
      expect(still.text).toMatch(/backup may be running|записва архив|eine Sicherung darauf|запишува бекап/)
      const reasons = ['no_answer', 'no_rights', 'not_found', 'no_numbers'].map(reason => driveRefusal({ code: 'drive_silent', goOn: true, folder: FOLDER, reason, ...{ detail: 'EPERM: raw' } }, t)!.reason!)
      expect([new Set(reasons).size, reasons.some(r => r.includes('raw'))]).toEqual([4, false])
      for (const key of ['risk', 'yes', 'goOn']) expect(t(`servers.lastNumbers.drive.${key}`).length).toBeGreaterThan(10)
    }
  })

  it('numbers there that may not be the last ones: since when they are kept, and since when it was away (FR-20.155)', () => {
    for (const cat of [en, bg, de, mk]) {
      const t = words(cat)
      const data = { code: 'drive_unsure', goOn: true, folder: FOLDER, begun: '2026-03-05T08:00:00.000Z', reason: undefined, detail: 'raw' }
      const kept = driveRefusal(data, t)!
      expect([kept.goOn, kept.reason, kept.text.includes(FOLDER), /5/.test(kept.text), kept.text.includes('raw')]).toEqual([true, null, true, true, false])
      const away = driveRefusal({ ...data, until: '2026-04-17T08:00:00.000Z', again: '2026-06-28T08:00:00.000Z' }, t)!
      expect([/17/.test(away.reason!), /28/.test(away.reason!)]).toEqual([true, true])
      expect(driveRefusal({ code: 'drive_missing', reason: 'no_org', folder: FOLDER }, t)!.reason).toBe(t('servers.lastNumbers.drive.reason.no_org'))
      // A copy that an older server wrote does not say when.
      expect(driveRefusal({ ...data, begun: undefined }, t)!.text).toContain('—')
    }
  })

  it('its times are the organisation\'s, wherever the browser is; Bulgarian time where it names no zone, as the server counts (#1918)', () => {
    const at = '2026-12-30T22:30:00.000Z'
    for (const [zone, day] of [['Europe/Sofia', '31/12/2026 00:30'], ['America/New_York', '30/12/2026 17:30'], ['Pacific/Auckland', '31/12/2026 11:30'], [undefined, '31/12/2026 00:30'], ['No/Such_Zone', '31/12/2026 00:30']] as const) {
      expect(shopTime(at, zone).replace(/\./g, '/')).toBe(day)
      const { text, reason } = driveRefusal({ code: 'drive_unsure', goOn: true, folder: FOLDER, begun: at, until: at, again: at }, words(en), zone)!
      expect([text, reason!].map(w => w.replace(/(\d\d)\.(\d\d)\./g, '$1/$2/').includes(day))).toEqual([true, true])
    }
    expect([shopTime(null, 'Europe/Sofia'), shopTime(undefined, undefined)]).toEqual(['—', '—'])
  })

  it('the card shows no time but in the organisation\'s zone (#1918)', () => {
    const card = readFileSync(join(import.meta.dir, '../../../web/src/modules/portal/views/settings/LastNumbersCard.vue'), 'utf8')
    expect(card).not.toMatch(/formatDate|toLocale/)
    expect(card).toContain('const zone = () => appStore.currentOrg?.settings?.timezone')
    expect(card).toContain('driveRefusal(e?.response?.data, t, zone())')
  })

  it('any other answer is none of the drive\'s: an older server\'s, and one that says nothing of going on', () => {
    const t = words(en)
    for (const data of [null, undefined, {}, { code: 'mark_unreadable' }, { code: 'not_frozen', goOn: true }]) expect(driveRefusal(data, t)).toBeNull()
    expect(driveRefusal({ code: 'drive_missing', folder: FOLDER }, t)).toMatchObject({ goOn: false, reason: null })
    expect(driveRefusal({ code: 'drive_silent', reason: 'of a newer server' }, t)!.reason).toBeNull()
  })

  it('the page sends the yes only from its own button, once it was ticked', () => {
    const card = readFileSync(join(import.meta.dir, '../../../web/src/modules/portal/views/settings/LastNumbersCard.vue'), 'utf8')
    expect(card).toContain('data-test="last-numbers-save" @click="saveLastNumbers()"')
    expect(card.match(/saveLastNumbers\(true\)/g)).toHaveLength(1)
    expect(card).toMatch(/:disabled="!lastNumbersConfirmed \|\| !withoutDriveYes"[^>]*@click="saveLastNumbers\(true\)"/)
  })
})
