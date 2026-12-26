import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TILL_SELLS_REASONS } from 'services/biz/desktop/till-sells.service'

/**
 * FR-20.128, step 3: the shell's page says what a way back waits for, and why it was not made, in a cashier's words.
 * ⚠ A code with no words of its own falls to "other", which says that the till sells meanwhile: it hides the cure.
 */
const root = join(import.meta.dir, '../../../..')
const rust = readFileSync(join(root, 'packages/desktop/src-tauri/src/way_back.rs'), 'utf8')
const words = (lang: string) => JSON.parse(readFileSync(join(root, `packages/desktop-ui/src/locales/${lang}.json`), 'utf8')).shell.goBack

/** The codes of one `matches!` or list in `way_back.rs`, its constants read. */
function codes(after: string): string[] {
  const from = rust.indexOf(after)
  expect(from).toBeGreaterThan(-1)
  const list = rust.slice(from + after.length, rust.indexOf('\n', from + after.length + 1))
  return [...list.matchAll(/"([a-z_]+)"|\b([A-Z][A-Z_]+)\b/g)].map(m => m[1] ?? constant(m[2]!)).filter(c => c !== 'turn_kept' && c !== 'stopping')
}
function constant(name: string): string {
  if (name === 'TURN_NOT_KEPT') return 'turn_not_kept'
  return rust.match(new RegExp(`const ${name}: &str = "([a-z_]+)"`))![1]!
}

describe('the words of a way back on the shell’s page', () => {
  const waits = [...codes('let known = ['), ...codes('fn untold(waits: &str) -> bool {\n    ').filter(Boolean), ...codes('fn own_wait(waits: &str) -> bool {\n    '), 'turn_held', 'not_now']
  const alone = [...codes('if matches!(waits, '), 'cannot_tell']

  for (const lang of ['en', 'bg', 'de', 'mk']) {
    it(`${lang}: every wait, every reason to go alone and every failure has its own`, () => {
      const w = words(lang)
      expect(waits.length).toBeGreaterThan(10)
      expect(waits.filter(c => !w.waits[c])).toEqual([])
      expect(alone.length).toBe(5)
      expect(alone.filter(c => !w.aloneState[c] || !w.aloneWhy[c])).toEqual([])
      expect(['installer_not_started', 'installer_ended', 'kept_installer_invalid', 'back_below_min', 'turn_not_kept', 'no_rollback_kept'].filter(c => !w.failed[c])).toEqual([])
    })
  }

  it('the second press on the LGR window says what it loses, in every language', () => {
    const says = ['en', 'bg', 'de', 'mk'].map(l => [words(l).closeAsking, words(l).closeLoses, words(l).closeAnyway])
    expect(says.flat().filter(w => !w)).toEqual([])
    expect(new Set(says.flat()).size).toBe(12)
    const card = readFileSync(join(root, 'packages/desktop-ui/src/components/GoBackCard.vue'), 'utf8')
    expect(card).toContain('goBackCloseWindow(unheard)')
    expect(card.indexOf("'shell.goBack.closeLoses'")).toBeLessThan(card.indexOf("'shell.goBack.closeAnyway'"))
  })

  it('what a person can end is one of the hub’s own reasons', () => {
    expect(codes('let known = [').filter(c => !(TILL_SELLS_REASONS as string[]).includes(c))).toEqual([])
  })
})
