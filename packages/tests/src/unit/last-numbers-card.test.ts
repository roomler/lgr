/**
 * FR-20.154 (#1891): what stands on the page while the numbering is unlocked, the card itself run with the client it calls.
 * The client says every answer of 500 and above over the page by itself, until it is closed: over the card's own words stood
 * the server's English "Nothing was changed", after the yes too (the review of #1905).
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { httpClient } from 'ui-shared/composables/useHttpClient'
import { useSnackbar } from 'ui-shared/composables/useSnackbar'
import { createI18nPlugin } from 'ui-shared/plugins/i18n'
import { Pinia, memoryStorage, settle, withSetup } from '../helpers/vue-harness'
import bg from '../../../ui-shared/src/locales/bg.json'

const WEB = join(import.meta.dir, '../../../web')
/** The card's own script, as its file has it. The template is not drawn: there is no DOM here. */
const sfc = await import(Bun.resolveSync('vue/compiler-sfc', join(WEB, 'package.json')))
Bun.plugin({
  name: 'the last numbers card',
  setup(build) {
    build.onLoad({ filter: /[\\/]LastNumbersCard\.vue$/ }, async ({ path }) => ({
      contents: sfc.compileScript(sfc.parse(await Bun.file(path).text()).descriptor, { id: 'card' }).content,
      loader: 'ts',
    }))
  },
})

const storage = memoryStorage()
/** The card asks the page which of its figures is none (#1882): there is no page here, so none. */
const g = globalThis as { document?: unknown }
const documentWas = g.document
g.document = { querySelectorAll: () => [], contains: () => false }
const adapterWas = httpClient.defaults.adapter
afterAll(() => {
  httpClient.defaults.adapter = adapterWas
  storage.restore()
  if (documentWas === undefined) delete g.document
  else g.document = documentWas
})

const { snackbar, hideSnackbar } = useSnackbar()
beforeEach(() => {
  snackbar.queue = []
  hideSnackbar()
})
/** Every message over the page, the one shown and those that wait behind it. */
const over = () => [...(snackbar.visible ? [snackbar.message] : []), ...snackbar.queue.map((m: { message: string }) => m.message)]

type Answer = { status: number; data: Record<string, unknown> } | null
const SERVER = 'The backup drive (E:\\) did not answer. Nothing was changed.'
const silent = (goOn: boolean): Answer => ({ status: 503, data: { code: 'drive_silent', message: SERVER, goOn, folder: 'E:\\', reason: 'no_answer' } })

/** The card as its page opens it, the numbering locked; each unlock is answered by the next of `answers` (null: none came). */
async function card(...answers: Answer[]) {
  const sent: Array<Record<string, unknown>> = []
  httpClient.defaults.adapter = async (config: any) => {
    const answer: Answer = config.method === 'post' ? (sent.push(JSON.parse(config.data)), answers.shift()!) : { status: 200, data: { frozen: true, reason: 'restored', series: [{ prefix: 'SALES_DOC', year: 2026, last: 120 }], mirror: null, mark: [] } }
    const response = answer && { statusText: '', headers: {}, config, ...answer }
    if (response?.status === 200) return response as any
    throw Object.assign(new Error('Network Error'), { config, ...(response ? { response } : {}) })
  }
  localStorage.setItem('lgr_locale', 'bg')
  const { default: Card } = await import(join(WEB, 'src/modules/portal/views/settings/LastNumbersCard.vue'))
  const { useAppStore } = await import('ui-shared/stores/app.store')
  const i18n = createI18nPlugin()
  ;(i18n.global as any).setLocaleMessage('bg', bg)
  ;(i18n.global.locale as any).value = 'bg'
  const { result } = await withSetup<any>(() => Card.setup({ onServer: true }, { expose() {}, emit() {}, attrs: {}, slots: {} }), '/', [i18n], (pinia) => {
    Pinia.setActivePinia(pinia)
    ;(useAppStore() as any).currentOrg = { id: 'a'.repeat(24) }
  })
  await settle()
  return { page: result, sent }
}

describe('the card of the last numbers (FR-20.154)', () => {
  it('a drive that is silent is said by the card alone, and after the yes only that it is saved', async () => {
    const { page, sent } = await card(silent(false), silent(true), { status: 200, data: { series: [] } })
    for (const goOn of [false, true]) {
      await page.saveLastNumbers()
      expect([page.drive.value?.goOn, over()]).toEqual([goOn, []])
      expect(page.drive.value.text).toContain('E:\\')
    }
    await page.saveLastNumbers(true)
    await settle()
    expect([page.drive.value, over()]).toEqual([null, [bg.servers.lastNumbers.saved]])
    expect(sent.map(b => b.withoutDrive)).toEqual([undefined, undefined, true])
  })

  it('every other failure is said over the page, once', async () => {
    for (const [answer, said] of [
      [{ status: 503, data: { code: 'mark_unreadable', message: 'The mark could not be read' } }, 'The mark could not be read'],
      [{ status: 500, data: { message: 'Internal server error (ref 0)' } }, 'Internal server error (ref 0)'],
      [{ status: 409, data: { code: 'not_frozen', message: 'Nothing waits' } }, 'Nothing waits'],
      [null, bg.common.operationFailed],
    ] as Array<[Answer, string]>) {
      const { page } = await card(answer)
      await page.saveLastNumbers()
      await settle()
      expect([page.drive.value, over()]).toEqual([null, [said]])
      snackbar.queue = []
      hideSnackbar()
    }
  })
})
