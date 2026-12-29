import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'bun:test'
import ts from 'typescript'
import * as models from 'db/models'

/**
 * #1815: a kept edit is compared with its record by the names the form holds (`kept-record#stampOf`). A field the form names
 * differently than the record was compared with nothing, so a colleague's change of it went unsaid and Save undid it. Read
 * from the code of each form: every field of the record its load puts into the form is compared, under the form's name for it
 * or as `heldAs` says, and every field of the form is the record's, or `heldAs` says whose it is.
 */
const ROOT = resolve(import.meta.dir, '../../..')
const WEB = 'web/src/modules/'
const DOC = `${WEB}invoicing/composables/document-form/parts/`
const ACC = `${WEB}accounting/views/accounting/`

/** Functions the whole record is handed to, with what they read of it. */
const READ_BY: Record<string, string[]> = {
  wholeDiscountOf: ['discountTotal'], recordStateOf: ['status'], showTiers: ['priceTiers'],
  // Nothing for a field of the form.
  noteRead: [], keepStored: [], followInvoiceDiscount: [], figuresByLine: [], bookedLoaded: [],
}

interface Form {
  model: keyof typeof models
  /** Where the guard is made, and where the load is when elsewhere. */
  guard: string
  load?: string
  /** What fills the form beside the load itself: `file#function`, its first parameter being the record. */
  fills?: string[]
  /** Read by the load for the page around the form, not for a field of it. */
  beside?: string[]
}
const forms: Record<string, Form> = {
  document: {
    model: 'Invoice', guard: `${DOC}state.ts`, load: `${DOC}load.ts`, fills: [`${DOC}load.ts#takeRecordState`],
    // The prints' and the deliveries' own marks; the direction and the totals are the server's.
    beside: ['certificateNumber', 'ppProtocolNumber', 'deliveryStatus', 'deliveryCount', 'certificateCount'],
  },
  supplierOrder: { model: 'Order', guard: `${WEB}orders/views/OrderFormView.vue`, beside: ['orderNumber'] },
  customerOrder: { model: 'InternalOrder', guard: `${WEB}orders/views/InternalOrderFormView.vue`, beside: ['orderNumber'] },
  movement: { model: 'StockMovement', guard: `${WEB}inventory/views/MovementFormView.vue` },
  count: { model: 'InventoryCount', guard: `${WEB}inventory/views/InventoryCountFormView.vue` },
  product: { model: 'Product', guard: `${WEB}inventory/views/ProductFormView.vue`, fills: ['ui-shared/src/composables/product-form/useProductForm.ts#fillFrom'] },
  category: { model: 'ProductCategory', guard: `${WEB}inventory/views/CategoryFormView.vue` },
  warehouse: { model: 'Warehouse', guard: `${WEB}inventory/views/WarehouseFormView.vue` },
  contact: { model: 'Contact', guard: `${WEB}invoicing/views/ContactFormView.vue` },
  account: { model: 'Account', guard: `${ACC}AccountFormView.vue` },
  bankAccount: { model: 'BankAccount', guard: `${ACC}BankAccountFormView.vue` },
  exchangeRate: { model: 'ExchangeRate', guard: `${ACC}ExchangeRateFormView.vue` },
  fixedAsset: { model: 'FixedAsset', guard: `${ACC}FixedAssetFormView.vue`, fills: [`${ACC}fixed-asset-form.ts#formOf`] },
  journalEntry: { model: 'JournalEntry', guard: `${ACC}JournalEntryFormView.vue`, fills: [`${ACC}journal-header-form.ts#headerFormOf`] },
  employee: { model: 'Employee', guard: `${WEB}payroll/views/payroll/EmployeeFormView.vue` },
  payrollRun: { model: 'PayrollRun', guard: `${WEB}payroll/views/payroll/PayrollRunFormView.vue` },
  timesheet: { model: 'Timesheet', guard: `${WEB}payroll/views/payroll/TimesheetFormView.vue`, beside: ['overtime'] }, // no field of the model
}

const parsed = new Map<string, ts.SourceFile>()
function sourceOf(file: string): ts.SourceFile {
  let source = parsed.get(file)
  if (!source) {
    const text = readFileSync(join(ROOT, file), 'utf8')
    source = ts.createSourceFile(file, file.endsWith('.vue') ? /<script setup[^>]*>([\s\S]*?)<\/script>/.exec(text)![1]! : text, ts.ScriptTarget.Latest, true)
    parsed.set(file, source)
  }
  return source
}
function every<T extends ts.Node>(root: ts.Node, is: (n: ts.Node) => n is T): T[] {
  const out: T[] = []
  const walk = (n: ts.Node) => { if (is(n)) out.push(n); ts.forEachChild(n, walk) }
  walk(root)
  return out
}
const nameOf = (n: ts.Node) => n.getText().replace(/^['"]|['"]$/g, '')
/** The record's fields `within` reads of the variable `record`. */
const readsOf = (within: ts.Node, record: string) => every(within, ts.isPropertyAccessExpression).filter(p => p.expression.getText() === record).map(p => p.name.text)
/** Functions `within` hands the whole record to. */
const handedTo = (within: ts.Node, record: string) => every(within, ts.isCallExpression).filter(c => c.arguments.some(a => a.getText() === record)).map(c => c.expression.getText().split('.').at(-1)!)
/** The keys of an object literal, spread literals of the file's own functions aside. */
const keysOf = (o: ts.ObjectLiteralExpression) => o.properties.filter(p => p.name).map(p => nameOf(p.name!))

function functionOf(file: string, name: string): { body: ts.Node; param: string } {
  const source = sourceOf(file)
  const fn = every(source, ts.isFunctionDeclaration).find(f => f.name?.text === name)
    ?? every(source, ts.isVariableDeclaration).find(v => v.name.getText() === name)!.initializer as ts.ArrowFunction
  return { body: fn.body!, param: fn.parameters[0]?.name.getText() ?? '' }
}

/** What a form's load does with the record: from `noteRead(record)` to the end of its function. */
function loadOf(form: Form) {
  const call = every(sourceOf(form.load ?? form.guard), ts.isCallExpression)
    .filter(c => c.expression.getText() === 'noteRead' && ts.isExpressionStatement(c.parent))
    .find(c => every(c.parent.parent, ts.isCallExpression).some(x => /markLoaded|snapshotPending/.test(x.expression.getText())))!
  const block = call.parent.parent as ts.Block
  const loaded = every(block, ts.isCallExpression).find(c => c.expression.getText() === 'markLoaded')
  const record = /^\w+$/.test(call.arguments[0]!.getText()) ? call.arguments[0]!.getText()
    : every(block, ts.isVariableDeclaration).find(v => v.initializer?.getText() === call.arguments[0]!.getText())!.name.getText()
  return { within: loaded ?? block, record }
}

/** The form's own top fields: of the literal it starts with, and what `getFormData` adds. */
function fieldsOf(form: Form): string[] {
  const source = sourceOf(form.guard)
  const out = new Set<string>()
  const data = every(source, ts.isPropertyAssignment).find(p => nameOf(p.name) === 'getFormData')!
  for (const o of every(data, ts.isObjectLiteralExpression).slice(0, 1)) keysOf(o).forEach(k => out.add(k))
  const start = every(source, ts.isVariableDeclaration).filter(v => ['form', 'emptyForm'].includes(v.name.getText()) && v.initializer)
  for (const v of start) for (const o of every(v.initializer!, ts.isObjectLiteralExpression).slice(0, 1)) keysOf(o).forEach(k => out.add(k))
  for (const fill of form.fills ?? []) {
    const { body } = functionOf(...fill.split('#') as [string, string])
    if (fill.endsWith('#formOf') || fill.endsWith('#fillFrom')) keysOf(every(body, ts.isObjectLiteralExpression)[0]!).forEach(k => out.add(k))
  }
  return [...out].filter(k => k !== '_id' && !k.startsWith('_'))
}

/** `heldAs` as the guard is given it. */
function heldAsOf(form: Form): Record<string, string[]> {
  const given = every(sourceOf(form.guard), ts.isPropertyAssignment).find(p => nameOf(p.name) === 'heldAs')
  if (!given) return {}
  return Object.fromEntries((given.initializer as ts.ObjectLiteralExpression).properties.map((p) => {
    const value = (p as ts.PropertyAssignment).initializer
    if (value.getText() === 'Object.keys(emptyHeaderForm())') {
      const { body } = functionOf(`${ACC}journal-header-form.ts`, 'emptyHeaderForm')
      return [nameOf(p.name!), keysOf(every(body, ts.isObjectLiteralExpression)[0]!)]
    }
    return [nameOf(p.name!), value.kind === ts.SyntaxKind.NullKeyword ? [] : every(value, ts.isStringLiteral).map(s => s.text)]
  }))
}
const pathsOf = (form: Form) => new Set(Object.keys((models[form.model] as { schema: { paths: object } }).schema.paths).map(p => p.split('.')[0]!))

describe('#1815: what a form names differently than its record', () => {
  it('every form whose guard reads its record is held here', () => {
    const { Glob } = Bun
    const guards = [...new Glob('**/*.{vue,ts}').scanSync({ cwd: join(ROOT, WEB) })].map(f => WEB + f.replace(/\\/g, '/'))
      .filter(f => /^\s*record: \{ load:/m.test(readFileSync(join(ROOT, f), 'utf8')))
    expect(guards.sort()).toEqual(Object.values(forms).map(f => f.guard).sort())
  })

  for (const [name, form] of Object.entries(forms)) {
    it(`${name}: a field of the form is the record's, or says whose it is`, () => {
      const paths = pathsOf(form)
      const held = heldAsOf(form)
      expect(fieldsOf(form).filter(k => !paths.has(k) && !(k in held))).toEqual([])
      expect(Object.values(held).flat().filter(n => !paths.has(n))).toEqual([])
    })

    it(`${name}: what its load reads into it is compared`, () => {
      const { within, record } = loadOf(form)
      const reads = new Set(readsOf(within, record))
      const fills = (form.fills ?? []).map(f => f.split('#')[1]!)
      const handed = handedTo(within, record).filter(f => !fills.includes(f))
      for (const fill of form.fills ?? []) {
        const { body, param } = functionOf(...fill.split('#') as [string, string])
        readsOf(body, param).forEach(r => reads.add(r))
        handed.push(...handedTo(body, param))
      }
      // A function the whole record goes to fills the form as well: what it reads is known here.
      expect(handed.filter(f => !(f in READ_BY))).toEqual([])
      handed.flatMap(f => READ_BY[f]!).forEach(r => reads.add(r))
      const compared = new Set(['_id', 'status', ...fieldsOf(form), ...Object.values(heldAsOf(form)).flat(), ...(form.beside ?? [])])
      expect([...reads].filter(r => !compared.has(r))).toEqual([])
    })
  }
})
