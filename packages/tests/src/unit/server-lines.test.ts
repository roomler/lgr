/**
 * FR-20.130 (#1103): what a server's own status page says of its LAN address and of a restart that waits, in each
 * language, as the page itself puts it together.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatDateTime } from 'ui-shared/format'
import { updateAlarmed, updateLine } from '../../../web/src/modules/portal/views/settings/update-line'
import { addressIsWrong, addressLine, errorsLine, restartLine } from '../../../web/src/modules/portal/views/settings/server-lines'

const LANGUAGES = ['en', 'bg', 'de', 'mk'] as const

/** The words of `locale`, as vue-i18n puts them; a key that is missing fails. */
function wordsOf(locale: string): any {
  const all = JSON.parse(readFileSync(join(import.meta.dir, '../../../ui-shared/src/locales', `${locale}.json`), 'utf8'))
  return (key: string, params: Record<string, unknown> = {}) => {
    const text = key.split('.').reduce((o: any, k) => o?.[k], all)
    if (typeof text !== 'string') throw new Error(`${locale} has no ${key}`)
    return text.replace(/\{(\w+)\}/g, (_, name) => {
      if (!(name in params)) throw new Error(`${key} got no ${name}`)
      return String(params[name])
    })
  }
}

const old = { address: '192.0.2.10', otherMac: '02:00:00:ab:cd:ef', firstSeen: '2026-12-01T10:00:00Z', at: '2026-12-01T11:00:00Z', probableClone: false }

describe('a server\'s own status page (FR-20.130)', () => {
  it('says that the address is not watched, whatever conflict it recorded before', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const off = t('serverStatus.addressOff', { reason: 'the log is shut' })
      expect(addressLine({ on: false, reason: 'the log is shut', address: null, conflict: null }, t)).toBe(off)
      for (const probableClone of [false, true]) {
        const line = addressLine({ on: false, reason: 'the log is shut', address: null, conflict: { ...old, probableClone } }, t)
        expect(line).toContain(off)
        expect(line).toContain(old.otherMac)
        expect(line).toContain(formatDateTime(old.at))
        // Watched: the conflict alone.
        expect(addressLine({ on: true, reason: null, address: '192.0.2.10', conflict: { ...old, probableClone } }, t)).not.toContain(t('serverStatus.addressOff', { reason: '' }).trim())
      }
    }
  })

  it('says on Windows what Windows looked for, and never that the address is watched', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const quiet = { on: true, reason: null, address: '192.0.2.10', conflict: null }
      const windows = addressLine({ ...quiet, byWindows: true }, t)
      expect(windows).toBe(t('serverStatus.addressByWindows', { address: '192.0.2.10' }))
      expect(windows).toContain('Windows')
      expect(windows).not.toContain(t('serverStatus.addressWatched', { address: '' }).trim())
      expect(addressLine({ ...quiet, byWindows: false }, t)).toBe(t('serverStatus.addressWatched', { address: '192.0.2.10' }))
      // No address in use (the cable is out): that, and nothing of what Windows found.
      const none = addressLine({ ...quiet, address: null, byWindows: true, notLookedAt: 'the log' }, t)
      expect(none).toBe(t('serverStatus.addressNone'))
      expect(none).not.toContain('Windows')
      expect(addressLine({ ...quiet, address: null, byWindows: false }, t)).toBe(t('serverStatus.addressWatched', { address: '—' }))
      // A conflict it found is said in the same words as on Linux.
      expect(addressLine({ ...quiet, conflict: old, byWindows: true }, t)).toBe(addressLine({ ...quiet, conflict: old }, t))
    }
  })

  it('says which part Windows does not have to look at, beside what it found', () => {
    const quiet = { on: true, reason: null, address: '192.0.2.10', conflict: null, byWindows: true }
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const part = t('serverStatus.addressPart', { part: 'the log' })
      for (const check of [quiet, { ...quiet, conflict: old }, { ...quiet, on: false, reason: 'shut' }]) {
        expect(addressLine({ ...check, notLookedAt: 'the log' }, t)).toBe(`${addressLine(check, t)} · ${part}`)
        expect(addressLine({ ...check, notLookedAt: null }, t)).not.toContain(t('serverStatus.addressPart', { part: '' }).trim())
      }
    }
  })

  it('names another machine in words when nothing says its MAC', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      for (const otherMac of ['00:00:00:00:00:00', null]) {
        for (const probableClone of [false, true]) {
          const line = addressLine({ on: true, reason: null, address: '192.0.2.10', conflict: { ...old, otherMac, probableClone } }, t)
          expect(line).toContain(t('serverStatus.anotherMachine'))
          expect(line).not.toMatch(/00:00|—/)
        }
      }
    }
  })

  it('says of a fixed address Windows does not use what brings it back, and nothing that the other device may have ended (#1701)', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const refused = { on: true, reason: null, address: '192.0.2.10', byWindows: true, notUsed: '192.0.2.10' }
      const line = addressLine({ ...refused, conflict: old }, t)
      expect(line).toBe(`${t('serverStatus.addressNotUsed', { address: '192.0.2.10' })} ${t('serverStatus.addressNotUsedBy', { mac: old.otherMac, since: formatDateTime(old.firstSeen), last: formatDateTime(old.at) })}`)
      expect(line).toContain('Windows')
      // "Also used by … (last seen …)": the other device may be gone.
      expect(line).not.toBe(addressLine({ ...refused, notUsed: null, conflict: old }, t))
      // A copy of this server is said to be one, before the same advice.
      const copy = addressLine({ ...refused, conflict: { ...old, probableClone: true } }, t)
      expect(copy).toBe(`${t('serverStatus.addressNotUsedClone')} ${line}`)
      // Windows named nobody.
      expect(addressLine({ ...refused, conflict: { ...old, otherMac: '00:00:00:00:00:00' } }, t)).toContain(t('serverStatus.anotherMachine'))
      // The record could not be written, or is of another address: the advice alone, and nobody named.
      for (const conflict of [null, { ...old, address: '192.0.2.77', probableClone: true }]) {
        expect(addressLine({ ...refused, conflict }, t)).toBe(t('serverStatus.addressNotUsed', { address: '192.0.2.10' }))
      }
      // Beside what cannot be read.
      const off = addressLine({ ...refused, on: false, reason: 'the log is shut', address: null, conflict: old, notLookedAt: 'the log' }, t)
      expect(off).toBe(`${t('serverStatus.addressOff', { reason: 'the log is shut' })} · ${line} · ${t('serverStatus.addressPart', { part: 'the log' })}`)
    }
  })

  it('shows in red an address Windows does not use, whatever was recorded of it (#1701)', () => {
    expect(addressIsWrong({ on: true, notUsed: '192.0.2.10', conflict: null })).toBe(true)
    expect(addressIsWrong({ on: true, notUsed: null, conflict: { ...old, current: true } })).toBe(true)
    expect(addressIsWrong({ on: true, notUsed: null, conflict: { ...old, current: false } })).toBe(false)
    expect(addressIsWrong({ on: true, conflict: null })).toBe(false)
    expect(addressIsWrong(null)).toBe(false)
  })

  it('says the errors since an update of how many answers, beside the version before, and its exits; nothing of nothing (FR-20.140)', () => {
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const whole = { errors: 31, answers: 12400, secs: 7201, exits: 4, before: { errors: 17, answers: 9000 } }
      const line = errorsLine(whole, t)!
      for (const n of ['31', '12400', '3', '17', '9000', '4']) expect(line).toContain(n)
      expect(line).not.toContain('{')
      // What the count leaves out, in every language.
      expect(line).toContain('503')
      // Nothing known of before, no exit: neither is said.
      expect(errorsLine({ ...whole, secs: 0, exits: 0, before: undefined }, t)).toBe(`${t('servers.errorAnswers', { n: 31, answers: 12400, hours: 1 })} (${t('servers.errorAnswersNote')})`)
      // One that ends again and again before it answers is no zero.
      expect(errorsLine({ errors: 0, answers: 0, secs: 60, exits: 3 }, t)).toContain(t('servers.errorAnswersExits', { n: 3 }))
      expect(errorsLine({ errors: 0, answers: 0, secs: 60, exits: 0 }, t)).toBeNull()
      expect(errorsLine(undefined, t)).toBeNull()
    }
  })

  it('says in red that a way back and its return both failed, whatever is said of an update, and what a person does (FR-20.140)', () => {
    const returnFailed = { version: '0.1.19', from: '0.1.18' }
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      const line = updateLine({ state: 'up-to-date', returnFailed }, t)
      for (const version of ['0.1.19', '0.1.18']) expect(line).toContain(version)
      expect(updateLine({ state: 'installing', available: '0.1.20', returnFailed }, t)).toBe(`${line} · ${t('servers.updateInstalling', { version: '0.1.20' })}`)
      expect(updateLine({ state: 'up-to-date', returnFailed: null }, t)).toBe('')
    }
    expect(updateAlarmed({ state: 'up-to-date', returnFailed })).toBe(true)
    expect(updateAlarmed({ state: 'up-to-date', returnFailed: null })).toBe(false)
  })

  it('says that the last step of an update waits, never that the version does or that tills alone keep it out (FR-20.146)', () => {
    for (const lang of LANGUAGES) {
      const t = wordsOf(lang)
      const u = { state: 'deferred', available: '0.1.20', reason: 'a till is updating in its turn', lastStep: true, blockedWindows: 7 }
      const line = updateLine(u, t)
      expect(line).toBe(t('servers.updateLastStep', { version: '0.1.20', reason: u.reason }))
      expect(line).not.toBe(updateLine({ ...u, lastStep: false }, t))
      expect(updateLine({ ...u, alarm: true }, t)).toBe(`${line} · ${t('servers.updateLastStepAlarm', { n: 7 })}`)
      expect(updateAlarmed({ ...u, alarm: true })).toBe(true)
    }
  })

  it('says with the alarm what was in the way at night, whatever the gate says by day, and what to do, in every language (FR-20.146)', () => {
    const why = 'no backup: the disk is full'
    for (const lang of LANGUAGES) {
      const t = wordsOf(lang)
      for (const lastStep of [true, false]) {
        const u = { state: 'deferred', available: '0.1.20', reason: 'outside the maintenance window', lastStep, blockedWindows: 7, alarm: true }
        const lines = ['tills', 'desktop', 'backup', 'off', 'other', 'backupRuns', 'backupHangs', 'backupFolder'].map(by => updateLine({ ...u, inTheWay: { by, why } }, t))
        expect(new Set(lines).size).toBe(8)
        for (const [i, line] of lines.entries()) {
          expect(line).toContain('7')
          expect(line).not.toContain('servers.')
          expect(line).not.toContain('{')
          expect(line.includes(why)).toBe([1, 2, 4, 7].includes(i))
          // Never that tills alone kept it out, where the server says what did.
          expect(line).not.toContain(t('servers.updateAlarm', { n: 7 }))
        }
        // A restart is the last step itself; an update that waits is installed by none, and comes by itself at night.
        expect(lines[4]!.endsWith(t('servers.updateInTheWay.other', { why }))).toBe(lastStep)
        // A word of a newer server; and an older one that says none.
        expect(updateLine({ ...u, inTheWay: { by: 'moon', why } }, t)).toBe(lines[4])
        expect(updateLine({ ...u, inTheWay: null }, t).endsWith(t(lastStep ? 'servers.updateLastStepAlarm' : 'servers.updateAlarm', { n: 7 }))).toBe(true)
        // FR-20.150: a switch that is called off each night fails each time: the nights and what to do stand beside the failure.
        const failing = { ...u, state: 'failing', error: 'was not handed over to', nextTryAt: null, inTheWay: { by: 'backupRuns', why } }
        const quiet = updateLine({ ...failing, alarm: false }, t).split(' · ')
        expect(updateLine(failing, t).split(' · ')).toEqual([quiet[0]!, ...lines[5]!.split(' · ').slice(1), quiet[1]!])
        // #1883: a folder that does not answer is said with what to do from the first night, in this language.
        const folder = updateLine({ ...failing, alarm: false, inTheWay: { by: 'backupFolder', why } }, t)
        expect(folder.split(' · ')).toEqual([quiet[0]!, t('servers.updateInTheWay.backupFolder', { why }), quiet[1]!])
        // Before the alarm the line is what it was.
        expect(updateLine({ ...u, alarm: false, inTheWay: { by: 'tills', why } }, t)).toBe(updateLine({ ...u, alarm: false }, t))
      }
    }
  })

  it('says since when a restart waits only where that is known', () => {
    const cannot = 'this server cannot tell whether Windows waits to restart the machine: the key is shut'
    for (const locale of LANGUAGES) {
      const t = wordsOf(locale)
      expect(restartLine({ since: null, waiting: cannot, blockedNights: 0, alarm: false, byWindows: true }, t)).toBe(cannot)
      expect(restartLine({ since: null, waiting: cannot, blockedNights: 7, alarm: true, byWindows: true }, t)).toBe(`${cannot} · ${t('servers.restartAlarmWindows', { n: 7 })}`)
      for (const byWindows of [true, false]) {
        const line = restartLine({ since: old.at, waiting: 'waits', blockedNights: 0, alarm: false, byWindows }, t)
        expect(line).toBe(t(byWindows ? 'serverStatus.restartWaitsWindows' : 'serverStatus.restartWaits', { since: formatDateTime(old.at), reason: 'waits' }))
      }
    }
  })
})
