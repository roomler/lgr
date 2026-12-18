import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TILL_SELLS_REASONS } from 'services/biz/desktop/till-sells.service'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

/**
 * #1286: every reason the hub gives for a till that sells (`TillSells.why`) has its sentence in every language, since
 * the Desktops page shows each by its key (`desktops.till.why.<reason>`): a new reason cannot reach that page as a key.
 */
describe('the reasons a till sells, in every language', () => {
  it('the list is the type\'s own, and names the reasons the hub gives', () => {
    expect(TILL_SELLS_REASONS).toContain('home_frozen')
    expect(TILL_SELLS_REASONS).toContain('home_thawed')
    expect(TILL_SELLS_REASONS).toContain('key_rotated')
    // Every reason the answer pushes is in the list (the type keeps the list whole; this keeps the type whole).
    const service = readFileSync(join(import.meta.dir, '../../../services/src/biz/desktop/till-sells.service.ts'), 'utf8')
    const pushed = [...service.matchAll(/why\.push\('([a-z_]+)'\)/g)].map(m => m[1])
    expect(pushed.length).toBeGreaterThan(0)
    for (const reason of pushed) expect(TILL_SELLS_REASONS as string[]).toContain(reason)
  })

  for (const [lang, messages] of Object.entries({ en, bg, de, mk }) as Array<[string, any]>) {
    it(`${lang}: a sentence for each`, () => {
      const why = messages.desktops?.till?.why ?? {}
      const missing = TILL_SELLS_REASONS.filter(r => typeof why[r] !== 'string' || !why[r].trim())
      expect(missing).toEqual([])
    })
  }

  it('the Desktops page shows each by that key', () => {
    const view = readFileSync(join(import.meta.dir, '../../../web/src/modules/portal/views/settings/DesktopsView.vue'), 'utf8')
    expect(view).toContain('$t(`desktops.till.why.${why}`)')
  })
})
