import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { memoryStorage } from '../helpers/vue-harness'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'

// The time is written as the stored language writes it, which the formatter reads as it loads.
memoryStorage()
localStorage.setItem('lgr_locale', 'en')
const { firstLineText, keptAt, keptKindKey, keptName } = await import('ui-shared/composables/kept-preview')

/** #1801: two kept documents of a kind stand side by side in the panel, told apart by what the person knows each by. */
const named = (...values: unknown[]) => ({ previewFields: values.map((value) => ({ label: 'x', value: value as string })) })

describe('what a kept entry is known by', () => {
  it('its first article, and how many more', () => {
    expect(firstLineText([{ description: 'Bolt M8' }, { description: '' }, { productName: 'Nut' }, { productName: 'Washer', description: 'other words' }])).toBe('Bolt M8 +2')
    expect(firstLineText([{ description: '' }, { productName: 'Nut' }])).toBe('Nut')
    expect([firstLineText([{}]), firstLineText([]), firstLineText(undefined)]).toEqual(['', '', ''])
  })

  it('at most three of its values, the empty ones left out, a day in the person\'s own writing', () => {
    expect(keptName(named('', 'Acme', 'Bolt', 'EUR', 'more'))).toBe('Acme · Bolt · EUR')
    expect(keptName(named('Acme', '2026-12-29'))).not.toContain('2026-12-29')
    expect(keptName(named(undefined, null, '  '))).toBe('')
    // Kept before #1801: the day and the currency.
    expect(keptName(named('2026-12-29', 'EUR'))).toEndWith(' · EUR')
  })

  it('the time alone today, after the day otherwise', () => {
    const now = new Date(2026, 11, 29, 18, 0)
    expect(keptAt({ capturedAt: new Date(2026, 11, 29, 9, 5).toISOString() }, now)).toBe('09:05')
    const before = keptAt({ capturedAt: new Date(2026, 11, 28, 9, 5).toISOString() }, now)
    expect(before).toEndWith('09:05')
    expect(before.length).toBeGreaterThan(5)
  })
})

describe('its kind has a word in each language', () => {
  const PACKAGES = resolve(import.meta.dir, '../../..')
  function* sources(dir: string): Generator<string> {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist') continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) yield* sources(path)
      else if (/\.(ts|vue)$/.test(name)) yield path
    }
  }
  it('of every form that keeps one', () => {
    const kinds = new Set<string>()
    for (const root of ['web/src/modules', 'ui-shell/src', 'ui-shared/src']) {
      for (const file of sources(join(PACKAGES, root))) {
        const text = readFileSync(file, 'utf8')
        const configs = /document-form[\\/]configs/.test(file)
        if (!configs && !/usePendingChanges\(\{/.test(text)) continue
        for (const m of text.matchAll(/(?:entityType|pendingEntityType)\s*:\s*'([A-Za-z_]+)'/g)) kinds.add(m[1]!)
      }
    }
    expect(kinds.size).toBeGreaterThan(20)
    const words = (l: unknown) => (l as { pendingChanges: { kinds: Record<string, string> } }).pendingChanges.kinds
    for (const [lang, l] of Object.entries({ bg, de, en, mk })) {
      expect([lang, [...kinds].filter((k) => !words(l)[k])]).toEqual([lang, []])
    }
    expect(keptKindKey({ entityType: 'salesInvoice' })).toBe('pendingChanges.kinds.salesInvoice')
  })
})
