import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Vue, settle } from '../helpers/vue-harness'
import { checkForm } from 'ui-shared/composables/check-form'

/**
 * #1802: the check of a form with lines reads its fields in proportion to their number.
 *
 * Vuetify's own form and its own validation run here, as installed: `VForm`, and fields that are `useValidation` and
 * nothing else. Two promises are held: how often the form's fields are read during one check (a count, so a busy PC
 * changes nothing), and that `checkForm` answers, shows and leaves behind what the form's own `validate()` does. A later
 * version of the library that breaks either fails here, not at a shop's counter.
 */
const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const web = join(ROOT, 'packages', 'web', 'package.json')
const { useValidation, makeValidationProps } = await import(Bun.resolveSync('vuetify/lib/composables/validation.js', web))
const { VForm } = await import(Bun.resolveSync('vuetify/components/VForm', web))
const { createVuetify } = await import(Bun.resolveSync('vuetify', web))

const noop = () => {}
const renderer = Vue.createRenderer<any, any>({
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText: noop, setElementText: noop,
  insert: noop, remove: noop, parentNode: () => null, nextSibling: () => null, patchProp: noop,
})

type Rule = (v: unknown) => boolean | string | Promise<boolean | string>
interface FieldSpec { key: string; value: unknown; rules?: Rule[]; errorMessages?: string; disabled?: boolean; readonly?: boolean }

/** A `<v-form>` of these fields; `shown` says what each drawn field shows under itself. */
async function openForm(specs: FieldSpec[]) {
  const fields = Vue.ref(specs)
  const form = Vue.ref<any>()
  const shows = new Map<string, () => string[]>()
  const Field = Vue.defineComponent({
    name: 'TestField',
    props: { ...makeValidationProps(), at: { type: String, required: true } },
    setup(props: any) {
      const v = useValidation(props, 'test-field', Vue.useId())
      shows.set(props.at, () => (v.isValid.value === false ? [...v.errorMessages.value] : []))
      Vue.onBeforeUnmount(() => shows.delete(props.at))
      return () => (v.isValid.value === false ? v.errorMessages.value[0] : '')
    },
  })
  const app = renderer.createApp({
    render: () => Vue.h(VForm, { ref: form }, {
      default: () => fields.value.map(f => Vue.h(Field, { key: f.key, at: f.key, modelValue: f.value, rules: f.rules ?? [], errorMessages: f.errorMessages ?? [], disabled: f.disabled ?? null, readonly: f.readonly ?? null })),
    }),
  })
  app.use(createVuetify())
  app.mount({})
  await settle()
  opened.push(() => app.unmount())
  return { form: form.value, fields, shown: () => Object.fromEntries([...shows].map(([k, s]) => [k, s()]).filter(([, m]) => m!.length)) }
}
const opened: (() => void)[] = []
afterEach(() => { for (const close of opened.splice(0)) close() })

/** How often one check reads a field's verdict, for each field of the form. */
async function readsPerField(count: number, check: (form: any) => Promise<unknown>): Promise<number> {
  const { form } = await openForm(Array.from({ length: count }, (_, i) => ({ key: `f${i}`, value: 'x', rules: i % 4 ? [] : [required] })))
  let reads = 0
  for (const item of form.items) {
    const raw = Vue.toRaw(item)
    let verdict = raw.isValid
    Object.defineProperty(raw, 'isValid', { enumerable: true, configurable: true, get: () => { reads++; return verdict }, set: (v) => { verdict = v } })
  }
  await check(form)
  await settle()
  return reads / count
}

const required: Rule = v => !!v || 'required'
const short: Rule = v => String(v).length < 4 || 'too long'

describe('the reads of one check (#1802)', () => {
  it('are as many for each field in a form of 800 as in a form of 100', async () => {
    const few = await readsPerField(100, checkForm)
    const many = await readsPerField(800, checkForm)
    // At least one: the verdicts are what the count counts.
    expect(few).toBeGreaterThanOrEqual(1)
    expect(many).toBeLessThanOrEqual(few)
    expect(many).toBeLessThan(20)
  })
})

/** The two checks, and what each leaves: its answer, what stands under each field, and what the form says of itself. */
const CHECKS = { 'the form\'s own validate()': (form: any) => form.validate(), checkForm: (form: any) => checkForm(form) }
async function acts(check: (form: any) => Promise<any>, specs: () => FieldSpec[], then: (f: Awaited<ReturnType<typeof openForm>>, press: (what: string) => Promise<void>) => Promise<void>) {
  const f = await openForm(specs())
  const log: unknown[] = []
  const look = (what: string, answer?: any) => log.push({
    what, ...(answer ? { valid: answer.valid, wrong: answer.errors.map((e: any) => [f.form.items.findIndex((i: any) => i.id === e.id), [...e.errorMessages]]) } : {}),
    shown: f.shown(), formIsValid: f.form.isValid, formErrors: f.form.errors.map((e: any) => [f.form.items.findIndex((i: any) => i.id === e.id), [...e.errorMessages]]),
  })
  look('opened')
  await then(f, async (what) => { const answer = await check(f.form); await settle(); look(what, answer) })
  look('left')
  return log
}
const lines = (n: number, wrong: number[] = []): FieldSpec[] => Array.from({ length: n }, (_, i) => ({ key: `l${i}`, value: wrong.includes(i) ? '' : 'x', rules: [required, short] }))

describe('checkForm answers, shows and leaves what the form\'s own validate() does', () => {
  const CASES: Record<string, { specs: () => FieldSpec[]; then: Parameters<typeof acts>[2]; holds: unknown; errorsAside?: true }> = {
    'every field right': { specs: () => lines(6), then: async (_, press) => press('save'), holds: { valid: true, wrong: [] } },
    'the first field and the last are wrong': { specs: () => lines(6, [0, 5]), then: async (_, press) => press('save'), holds: { valid: false, wrong: [[0, ['required']], [5, ['required']]] } },
    'one mended, and wrong again': {
      specs: () => lines(6, [0]),
      then: async (f, press) => {
        await press('save')
        f.fields.value[0]!.value = 'x'; await settle(); await press('mended')
        f.fields.value[0]!.value = 'far too long'; await settle(); await press('wrong again')
      },
      holds: { valid: false, wrong: [[0, ['too long']]] },
    },
    'a line added after a refusal, and the refused one removed': {
      specs: () => lines(4, [1]),
      then: async (f, press) => {
        await press('save')
        f.fields.value.push({ key: 'new', value: '', rules: [required] }); await settle(); await press('added')
        f.fields.value.splice(1, 1); await settle(); await press('removed')
      },
      holds: { valid: false, wrong: [[3, ['required']]] },
    },
    'a rule that waits, beside rules that do not': {
      specs: () => [...lines(3, [2]), { key: 'slow', value: 'x', rules: [async () => { await settle(5); return 'taken' }] }],
      then: async (_, press) => press('save'),
      holds: { valid: false, wrong: [[2, ['required']], [3, ['taken']]] },
    },
    'a field whose message is given to it, not found by a rule': {
      specs: () => [...lines(2), { key: 'given', value: 'x', errorMessages: 'refused by the server' }],
      then: async (_, press) => press('save'),
      holds: { valid: true, wrong: [] },
      // The one difference: `validate()` leaves such a field out of the form's `errors` until the next change of any
      // field, though its watcher counts it before and after; here it stays in. No screen reads a form's `errors`.
      errorsAside: true,
    },
    // The library asks both, and refuses the form for them. A version that does not is to be looked at, not found out.
    'a field that is off, and one that is only read': {
      specs: () => [...lines(2), { key: 'off', value: '', rules: [required], disabled: true }, { key: 'read', value: '', rules: [required], readonly: true }],
      then: async (_, press) => press('save'),
      holds: { valid: false, wrong: [[2, ['required']], [3, ['required']]] },
    },
    'no field at all': { specs: () => [], then: async (_, press) => press('save'), holds: { valid: true, wrong: [] } },
    'two presses of Save at once': {
      specs: () => lines(5, [3]),
      then: async (_, press) => { await Promise.all([press('save'), press('save')]) },
      holds: { valid: false, wrong: [[3, ['required']]] },
    },
  }
  const aside = (log: any[]) => log.map(({ formErrors: _, ...rest }) => rest)
  for (const [name, { specs, then, holds, errorsAside }] of Object.entries(CASES)) {
    it(name, async () => {
      const [own, ours] = [await acts(CHECKS['the form\'s own validate()'], specs, then), await acts(CHECKS.checkForm, specs, then)]
      expect(errorsAside ? aside(ours) : ours).toEqual(errorsAside ? aside(own) : own)
      expect(ours.at(-2)).toMatchObject(holds as object)
    })
  }
})

it('a value that is set in the same step as the check is the one that is judged', async () => {
  const f = await openForm(lines(3))
  for (const [value, valid] of [['', false], ['x', true], ['far too long', false]] as const) {
    f.fields.value[1]!.value = value
    expect((await checkForm(f.form)).valid).toBe(valid)
  }
})

describe('every form with lines asks through checkForm', () => {
  const sources = ['web', 'ui-shared', 'ui-shell', 'desktop-ui'].flatMap((pkg) => {
    const src = join(ROOT, 'packages', pkg, 'src')
    return existsSync(src) ? readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => /\.(vue|ts)$/.test(f)).map(f => join(src, f)) : []
  })
  const where = (file: string) => relative(ROOT, file).replaceAll('\\', '/')

  it('no file that has lines calls a form\'s validate() itself', () => {
    const own = sources.filter((file) => {
      const text = readFileSync(file, 'utf8')
      return /\w*(?:form|ask|confirm)\w*\.value\??\.validate\(/i.test(text) && /\.lines\b/.test(text)
    })
    expect(own.map(where)).toEqual([])
  })

  it('and the forms that have them call it', () => {
    expect(sources.filter(file => /\bcheckForm\(\w+\.value\)/.test(readFileSync(file, 'utf8'))).map(where).sort()).toEqual([
      'packages/web/src/modules/accounting/views/accounting/JournalEntriesView.vue',
      'packages/web/src/modules/accounting/views/accounting/JournalEntryFormView.vue',
      'packages/web/src/modules/inventory/views/InventoryCountFormView.vue',
      'packages/web/src/modules/inventory/views/MovementFormView.vue',
      'packages/web/src/modules/invoicing/composables/document-form/parts/saving.ts',
      'packages/web/src/modules/orders/views/InternalOrderFormView.vue',
      'packages/web/src/modules/orders/views/OrderFormView.vue',
    ])
  })
})
