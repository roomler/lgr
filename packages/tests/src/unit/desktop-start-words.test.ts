import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { busyCounts, errorWords, waitingWords } from '../../../desktop-ui/src/update-words'
import { updateWaitWords } from '../../../web/src/modules/portal/views/settings/update-wait'

/**
 * FR-20.131: a till registered to lgrai.app that installs at its start does so at no other moment. What the Desktops page
 * and the shell's own page say of a waiting version names what ends the wait, in each language: a restart only where one does.
 */
const root = join(import.meta.dir, '../../../..')
const read = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'))
const T0 = Date.parse('2026-12-27T08:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

/** `t` that answers the key and what fills it, and that throws on a key one language does not have. */
const keysOf = (path: string) => {
  const all = ['en', 'bg', 'de', 'mk'].map(l => ({ l, words: read(`${path}/${l}.json`) }))
  return (key: string, named: Record<string, unknown> = {}) => {
    for (const { l, words } of all) {
      const text = key.split('.').reduce((o, k) => o?.[k], words)
      if (typeof text !== 'string') throw new Error(`${l}: no words for ${key}`)
      const filled = text.replace(/\{(\w+)\}/g, (_: string, k: string) => String(named[k] ?? `{${k}}`))
      if (/[{}]/.test(filled)) throw new Error(`${l}: ${key} is not filled: ${filled}`)
    }
    return key.split('.').pop()!
  }
}

describe('the Desktops page', () => {
  const t = keysOf('packages/ui-shared/src/locales')
  const says = (over: { onCloud?: boolean; held?: boolean; startInstall?: boolean; days?: number }) => {
    const { onCloud = true, held = false, startInstall = true, days = 0 } = over
    const w = updateWaitWords(t, { version: '1.2.3', since: new Date(T0 - days * DAY - 1000).toISOString(), startInstall }, { onCloud, held, now: T0 })
    return w && `${w.chip} ${w.advice} ${w.color}`
  }

  it('on lgrai.app a till that installs at its start waits for a restart, and says so at once', () => {
    expect([0, 1, 3].map(days => says({ days }))).toEqual(['start startAdvice info', 'start startAdvice warning', 'start startAdvice error'])
  })

  it('one that does not, and any till of a shop\'s own server, waits for a free moment; a restart is advised only where it installs', () => {
    expect([0, 1, 3].map(days => says({ days, startInstall: false }))).toEqual([null, 'day day warning', 'days adviceFree error'])
    expect([0, 1, 3].map(days => says({ days, onCloud: false }))).toEqual([null, 'day day warning', 'days advice error'])
    expect(says({ days: 3, onCloud: false, startInstall: false })).toBe('days adviceFree error')
  })

  it('a stopped version waits for neither', () => {
    expect([says({ held: true, days: 3 }), says({ held: true, days: 3, onCloud: false })]).toEqual([null, null])
  })

  it('a press of Update now on lgrai.app says what a person does next', () => {
    expect(t('desktops.updateCloudNext')).toBe('updateCloudNext')
    const view = readFileSync(join(root, 'packages/web/src/modules/portal/views/settings/DesktopsView.vue'), 'utf8')
    expect(view.match(/afterCloudNext\(t\('desktops\.update(Sent|AllResult)'/g)).toHaveLength(2)
  })
})

describe('the shell\'s Overview', () => {
  const t = keysOf('packages/desktop-ui/src/locales')
  const status = (next: string | null, pinned: boolean) => ({ serverPin: pinned ? { fingerprint: 'f', words: [] } : null, update: { request: { version: '1.2.3' }, start: next ? { runs: null, next } : null } }) as any

  it('names the next start only where it installs there, and the free moment only where that does it', () => {
    expect(waitingWords(t, status('1.2.3', false))).toBe('updateWaitsNextStart')
    expect(waitingWords(t, status('1.2.3', true))).toBe('updateWaitsFreeOrStart')
    // Not fetched yet, missed by three starts, or a build that installs at none.
    for (const pinned of [true, false]) expect(waitingWords(t, status(null, pinned))).toBe('updateWaiting')
    expect([status('1.2.3', false), status('1.2.3', true), status(null, false)].map(busyCounts)).toEqual([false, true, true])
  })

  it('says a damaged installer, one under way and one that still runs in words', () => {
    expect([errorWords(t, 'installer_damaged: minisign_invalid'), errorWords(t, 'installer_damaged: x', true)]).toEqual(['updateDamaged', 'updateDamagedShort'])
    expect([errorWords(t, 'install_in_progress'), errorWords(t, 'install_panicked: x')]).toEqual(['updateInProgress', 'updateFault'])
    expect(errorWords(t, 'HTTP 502')).toBe('HTTP 502')
    expect(t('shell.overview.updateInstallerRuns', { version: '1.2.3' })).toBe('updateInstallerRuns')
    const rust = readFileSync(join(root, 'packages/desktop/src-tauri/src/update.rs'), 'utf8')
    expect(rust).toContain('INSTALLER_DAMAGED: &str = "installer_damaged"')
    expect(rust).toContain('INSTALL_IN_PROGRESS: &str = "install_in_progress"')
  })
})
