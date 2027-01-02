/**
 * #1882: what each kind of number field tells its form of a typed text, the field's own script run without a page. One reader for all of
 * them: a figure in any usual spelling is told, a text that is none is told as nothing, held, and marked once the field is left.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { createI18nPlugin } from 'ui-shared/plugins/i18n'
import { memoryStorage, settle, Vue, withSetup } from '../helpers/vue-harness'

const SHARED = join(import.meta.dir, '../../../ui-shared')
const sfc = await import(Bun.resolveSync('vue/compiler-sfc', SHARED))
Bun.plugin({
  name: 'the number field',
  setup(build) {
    build.onLoad({ filter: /[\\/]components[\\/]DecimalField\.vue$/ }, async ({ path }) => ({
      contents: sfc.compileScript(sfc.parse(await Bun.file(path).text()).descriptor, { id: 'field' }).content,
      loader: 'ts',
    }))
  },
})
const { default: Field } = await import(join(SHARED, 'src/components/DecimalField.vue'))
const storage = memoryStorage()
afterAll(() => storage.restore())

/** The field over a form that takes what it is told, as `v-model` does. */
async function field(given: Record<string, unknown>) {
  const props = Vue.reactive({ ...given })
  const told: unknown[] = []
  const emit = (name: string, value: unknown) => {
    if (name !== 'update:modelValue') return
    told.push(value)
    props.modelValue = value
  }
  const { result, unmount } = await withSetup<any>(() => Field.setup(props, { expose() {}, emit, attrs: {}, slots: {} }), '/', [createI18nPlugin()])
  /** The whole text typed over what stood there, and the field left. */
  const type = async (text: string) => {
    result.onFocused(true)
    for (let i = text ? 1 : 0; i <= text.length; i++) result.onType(text.slice(0, i))
    await settle()
    const marked = result.wrong.marked.value
    result.onFocused(false)
    await settle()
    return { holds: props.modelValue, shows: result.text.value, marked: result.wrong.marked.value, markedWhileTyped: marked }
  }
  return { props, told, result, type, unmount }
}

const MONEY = { modelValue: 0, decimals: 2, blank: true }
const ENTRY = { modelValue: 0, minDecimals: 2, blank: true }
const PLAIN = { modelValue: 0, blank: true }
const SALARY = { modelValue: 0, decimals: 2 }

describe('a typed figure in every kind of number field (#1882)', () => {
  it('is read in the usual spellings, and 1.234 stays what it was', async () => {
    for (const [kind, shown] of [[MONEY, '1234.50'], [ENTRY, '1234.50'], [PLAIN, '1234.5'], [SALARY, '1234.50']] as const) {
      const f = await field(kind)
      for (const text of ['1 234,50', '1.234,50', '1,234.50', '1234,5', "1'234.50"]) {
        expect({ text, ...(await f.type(text)) }).toEqual({ text, holds: 1234.5, shows: shown, marked: false, markedWhileTyped: false })
      }
    }
    expect(await (await field(PLAIN)).type('1.234')).toMatchObject({ holds: 1.234, shows: '1.234', marked: false })
  })

  it('a text that is no figure stays and is marked when the field is left, and the next figure clears it', async () => {
    for (const kind of [MONEY, ENTRY, PLAIN, SALARY]) {
      const f = await field(kind)
      for (const text of ['3,,50', '12.50лв', '1.234.567', '-']) {
        const said = f.told.length
        expect(await f.type(text)).toMatchObject({ shows: text, marked: true, markedWhileTyped: false })
        expect(f.told.slice(said)).not.toContain(Number.NaN)
        expect(await f.type('7')).toMatchObject({ holds: 7, marked: false })
      }
    }
  })

  it('a zero, a negative, a percentage and three places are figures', async () => {
    const f = await field(PLAIN)
    for (const [text, holds] of [['0', 0], ['-12,5', -12.5], ['33,333', 33.333], ['0,125', 0.125]] as const) {
      expect(await f.type(text)).toEqual({ holds, shows: String(holds), marked: false, markedWhileTyped: false })
    }
  })

  it('emptied, an asked or optional figure is none, and a salary is 0', async () => {
    expect(await (await field({ ...MONEY, modelValue: 5 })).type('')).toMatchObject({ holds: '', shows: '', marked: false })
    expect(await (await field({ ...PLAIN, modelValue: 5 })).type('')).toMatchObject({ holds: '', shows: '', marked: false })
    expect(await (await field({ ...SALARY, modelValue: 5 })).type('')).toMatchObject({ holds: 0, shows: '0.00', marked: false })
  })

  it('a code scanned over a figure is the figure on the screen, never the digit it began with', async () => {
    const f = await field(PLAIN)
    expect(await f.type('103809958169491')).toMatchObject({ holds: 103809958169491, shows: '103809958169491', marked: false })
  })

  it('a zero is shown plain and selected when the cursor comes, and stays so when it is clicked again; nothing else is', async () => {
    /** The field with an input of its own: how often its text was selected. */
    const over = async (given: Record<string, unknown>, more = {}) => {
      const f = await field(given)
      const el = { value: f.result.text.value, readOnly: false, type: 'number', validity: { badInput: false }, picks: 0, select() { this.picks++ }, dispatchEvent() {}, ...more }
      f.result.field.value = { $el: { querySelector: () => el } }
      const click = async () => { const picks = el.picks; f.result.onClick(); await Bun.sleep(1); return el.picks - picks }
      return { ...f, el, click }
    }
    for (const kind of [MONEY, ENTRY, SALARY, { modelValue: 0, decimals: 8, minDecimals: 4 }]) {
      const { result, el, click, told } = await over(kind)
      expect(await click(), 'a click that leaves no cursor in it').toBe(0)
      result.onFocused(true)
      expect([el.value, result.text.value, el.picks]).toEqual(['0', '0', 1])
      expect(await click()).toBe(1)
      result.onType('0.')
      expect(await click(), 'a zero the person goes on from is theirs').toBe(0)
      result.onType('0')
      result.onFocused(false)
      expect(Number(result.text.value)).toBe(0)
      expect(told.every((n) => n === 0)).toBe(true)
    }
    for (const [given, more] of [[{ ...MONEY, modelValue: 5 }, {}], [{ ...PLAIN, modelValue: '' }, {}], [MONEY, { readOnly: true }]] as const) {
      const { result, el, click } = await over(given, more)
      const stood = result.text.value
      result.onFocused(true)
      expect([await click(), el.picks, result.text.value]).toEqual([0, 0, stood])
    }
  })

  it('a figure filled in by the program clears a mark, and is never told back', async () => {
    const f = await field(MONEY)
    await f.type('3,,50')
    const said = f.told.length
    f.props.modelValue = 12.345
    await settle()
    expect([f.result.text.value, f.result.wrong.marked.value, f.props.modelValue, f.told.length]).toEqual(['12.35', false, 12.345, said])
  })

  it('rules are asked of the figure, '+"''"+' for none, and not at all of a text that is none', async () => {
    const asked: unknown[] = []
    const f = await field({ ...MONEY, rules: [(v: unknown) => { asked.push(v); return Number(v) <= 2000 || 'too much' }] })
    const [rule] = f.result.checks.value
    expect([rule('1 234,50'), rule('0.00'), rule(''), rule('2.500,00')]).toEqual([true, true, true, 'too much'])
    expect(asked).toEqual([1234.5, 0, '', 2500])
    f.result.onFocused(true)
    f.result.onType('3,,50')
    expect([rule('3,,50'), asked.length]).toEqual([true, 4])
  })
})
