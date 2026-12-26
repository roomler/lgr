/**
 * FR-20.130 (#1103): what a server's own status page says of its LAN address and of a restart that waits, in each
 * language, as the page itself puts it together.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatDateTime } from 'ui-shared/format'
import { addressLine, restartLine } from '../../../web/src/modules/portal/views/settings/server-lines'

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
