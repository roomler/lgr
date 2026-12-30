import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { settle, Vue, withSetup } from '../helpers/vue-harness'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import en from '../../../ui-shared/src/locales/en.json'
import mk from '../../../ui-shared/src/locales/mk.json'
import { refusalWords } from '../../../ui-shared/src/composables/refusal-words'
import { useLongWait } from '../../../ui-shared/src/composables/useLongWait'

/** #1758: a large request may wait its turn on the server, or be refused there: the page says so, in each language. */
const LANGUAGES: Record<string, any> = { en, bg, de, mk }
const page = (path: string) => readFileSync(join(import.meta.dir, '../../..', path), 'utf8')

describe('a request that takes long', () => {
  it('is said once it has lasted, until it ends, and anew for the next one', async () => {
    const busy = Vue.ref(false)
    const { result: long, unmount } = await withSetup(() => useLongWait(() => busy.value, 40))
    const seen: boolean[] = []
    const at = async (ms: number) => { await settle(ms); seen.push(long.value) }
    await at(60)
    busy.value = true
    await at(10)
    await at(50)
    busy.value = false
    await at(0)
    busy.value = true
    await at(10)
    busy.value = false // quick enough: nothing is said, then or later
    await at(60)
    expect(seen).toEqual([false, false, true, false, false, false])
    unmount()
  })

  it('has its words in each language, and so has one the server did not take', () => {
    const words = (cat: any) => ({ t: (key: string) => String(key.split('.').reduce((o: any, k) => o?.[k], cat) ?? key), te: () => true })
    const said = Object.values(LANGUAGES).flatMap(cat => [cat.common.longWait, cat.common.longSave, ...['server_busy', 'body_too_large', 'body_too_complex'].map(code => refusalWords(words(cat), code))])
    expect(said.every(w => typeof w === 'string' && w.includes(' '))).toBe(true)
    expect(new Set(said).size).toBe(4 * 4)
  })

  it('is shown on the upload page, and where a product is saved, which never waits its turn (#1765)', () => {
    expect(page('web/src/modules/files/views/FileUploadView.vue')).toContain('<LongWait :busy="uploading" takes-turn />')
    expect(page('web/src/modules/inventory/views/ProductFormView.vue')).toContain('<LongWait :busy="loading" />')
    expect(page('ui-shared/src/components/product-form/NewProductDialog.vue')).toContain('<LongWait :busy="saving"')
  })
})
