import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, resolve } from 'path'
import { answerConfirm, askConfirm, confirmState } from 'ui-shared/composables/confirm'

/**
 * FR-31.16 / .17 (#796): decimal fields in the daily grids, and the app's own confirm dialog.
 *
 * - UI source calls no `confirm`, `alert` or `prompt` of the browser: their „OK" / „Отказ" both read as cancelling, and
 *   they speak the browser's language, not the session's.
 * - No raw `type="number"` input: a figure is a `DecimalField` (#1882; 92 raw ones when FR-31 counted them).
 * - What saves a `DecimalField` asks first whether every figure is one.
 * - The four daily grids type their quantities, prices and discounts into `DecimalField`s.
 */

const PACKAGES = resolve(import.meta.dir, '../../..')
/** Forms whose figures are a parent's to ask about: the parent that saves them, by a gate of its own. */
const ASKED_BY_THE_PARENT: Record<string, string> = {
  'ui-shared/src/components/CurrencyInput.vue': 'web/src/modules/payroll/views/payroll/EmployeeFormView.vue',
  'ui-shared/src/components/GRProductUpdateCell.vue': 'web/src/modules/inventory/views/MovementFormView.vue',
  'ui-shared/src/components/cash-register/RegisterTerminal.vue': 'web/src/modules/invoicing/pos/views/PosTerminalView.vue',
  'ui-shared/src/components/product-form/ProductFormTabs.vue': 'ui-shared/src/components/product-form/NewProductDialog.vue',
  'web/src/modules/accounting/components/JournalDocumentCard.vue': 'web/src/modules/accounting/views/accounting/JournalEntryFormView.vue',
  'web/src/modules/inventory/components/MovementCostField.vue': 'web/src/modules/inventory/views/MovementFormView.vue',
  'web/src/modules/invoicing/components/deliveries/DeliveryLinesEditor.vue': 'web/src/modules/invoicing/components/deliveries/DeliveryCreateDialog.vue',
  'web/src/modules/invoicing/components/document-form/CashSaleTerminal.vue': 'web/src/modules/invoicing/components/document-form/DocumentForm.vue',
  'web/src/modules/invoicing/components/document-form/DocumentLineTable.vue': 'web/src/modules/invoicing/components/document-form/DocumentForm.vue',
  'web/src/modules/invoicing/components/document-form/DocumentTotalsCard.vue': 'web/src/modules/invoicing/components/document-form/DocumentForm.vue',
  'web/src/modules/invoicing/components/document-form/DocumentUpperSection.vue': 'web/src/modules/invoicing/components/document-form/DocumentForm.vue',
}
/** A filter of a list: nothing is saved by it. */
const SAVES_NOTHING = ['ui-shared/src/components/product-list/ProductFilterBar.vue']
/** A write of a form with figures that sends none of them. */
const SENDS_NO_FIGURE: Record<string, string[]> = {
  // The preview of what would be ordered: a read, by POST.
  'ui-shared/src/components/product-list/OrderFromProductsDialog.vue': ['open'],
  'web/src/modules/accounting/views/accounting/ReconciliationView.vue': ['importFile', 'matchSelected', 'unmatch'],
  'web/src/modules/portal/views/settings/LastNumbersCard.vue': ['lock'],
  'web/src/modules/portal/views/settings/OrganizationView.vue': ['sendTestDigest'],
}
/** What asks in each form that asks for itself: one gone is seen here, and one that is new. */
const ASKING = [
  'StockTransferDialog: confirmTransfers',
  'StornoDialog: submit',
  'OrderFromProductsDialog: submit',
  'GroupCostsView: save',
  'JournalEntriesView: save, saveAndPost',
  'ReconciliationView: addLine, completeReconciliation',
  'ProductSuppliersTab: save',
  'CashSaleInvoiceDialog: submit',
  'RecordPaymentDialog: save',
  'ReservationCreateDialog: submit',
  'ReservationQuantityDialog: save',
  'ReservationReleaseDialog: release',
  'ClientChangeDialog: (template)',
  'ShortageDialogs: reserveFromStock, reserveFromOrder, preempt, submitGenerate',
  'CloseSessionDialog: submit',
  'PosDeviceDetailView: (template)',
  'PosSessionsView: printDeviceReport',
  'PosTerminalView: doOpenSession, completeSale',
  'InternalOrderFormView: onSave',
  'OrderFormView: onSave',
  'EmployeeFormView: save',
  'EmployeesView: save',
  'InvitesView: handleCreate',
  'LastNumbersCard: saveLastNumbers',
  'LinkedInviteDialog: send',
  'OrganizationView: save',
]
const asks = (text: string) => /<EntityFormShell|useAfterScans\(|figuresRead\(\)/.test(text)

function* sources(dir: string, ext: RegExp): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* sources(path, ext)
    else if (ext.test(name)) yield path
  }
}

function uiFiles(ext: RegExp): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = []
  for (const pkg of readdirSync(PACKAGES).filter(p => p.endsWith('-ui') || ['ui-shared', 'ui-shell', 'web'].includes(p))) {
    for (const file of sources(join(PACKAGES, pkg, 'src'), ext)) out.push({ rel: relative(PACKAGES, file).replace(/\\/g, '/'), text: readFileSync(file, 'utf8') })
  }
  return out
}

/** A call of the browser's dialog: `confirm(`, `window.alert(`, … — not a method, and not a function of the file's own. */
export function browserDialogCalls(text: string): string[] {
  const own = new Set([...text.matchAll(/(?:function\s+|const\s+|let\s+)(confirm|alert|prompt)\b/g)].map(m => m[1]))
  const code = text.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '')
  return [...code.matchAll(/(^|[^\w.$])(window\.)?(confirm|alert|prompt)\s*\(/g)]
    .filter(m => m[2] || !own.has(m[3]))
    .map(m => `${m[2] ?? ''}${m[3]}(`)
}

describe('no browser dialogs (FR-31.17)', () => {
  it('the check sees a call and lets a function of the file’s own through', () => {
    expect(browserDialogCalls("if (!confirm(t('x'))) return")).toEqual(['confirm('])
    expect(browserDialogCalls("window.alert('x')")).toEqual(['window.alert('])
    expect(browserDialogCalls('function confirm() {}\nconfirm()')).toEqual([])
    expect(browserDialogCalls('await askConfirm({})')).toEqual([])
    expect(browserDialogCalls('dialog.confirm()')).toEqual([])
  })

  it('UI source calls no confirm, alert or prompt of the browser', () => {
    const offenders = uiFiles(/\.(ts|vue)$/).flatMap(f => browserDialogCalls(f.text).map(c => `${f.rel}: ${c}`))
    expect(offenders).toEqual([])
  })

  it('askConfirm answers what the person chose, and a second question answers the first No', async () => {
    const yes = askConfirm({ text: 'Delete this order?', confirm: 'Delete', danger: true })
    expect(confirmState.open).toBe(true)
    expect(confirmState.ask?.confirm).toBe('Delete')
    answerConfirm(true)
    expect(await yes).toBe(true)
    expect(confirmState.open).toBe(false)

    const first = askConfirm({ text: 'A', confirm: 'Do A' })
    const second = askConfirm({ text: 'B', confirm: 'Do B' })
    expect(await first).toBe(false)
    answerConfirm(false)
    expect(await second).toBe(false)
  })
})

/** The functions of a component, each: does it ask whether the figures are read, and does it send anything to the server. */
function savesOf(text: string) {
  const script = text.match(/<script setup[^>]*>([\s\S]*?)<\/script>/)?.[1].replace(/\r/g, '') ?? ''
  const asksHere = /\b(?:figuresRead|apartRead)\(\)/g
  const functions = [...script.matchAll(/^(?:async )?function (\w+)[^\n]*\n[\s\S]*?^\}/gm)].map(([body, name]) => ({
    name, asks: new RegExp(asksHere).test(body), writes: /\bhttpClient\.(post|put|patch)\b/.test(body),
  }))
  return { inTemplate: (text.slice(0, text.indexOf('<script setup')).match(asksHere) ?? []).length, functions }
}

describe('decimal fields (FR-31.16)', () => {
  it('no raw number input, on any page', () => {
    const raw = uiFiles(/\.vue$/).filter(f => /<v-text-field\b(?:"[^"]*"|[^">])*\stype="number"/.test(f.text)).map(f => f.rel)
    expect(raw).toEqual([])
  })

  it('a form with a figure does not act over a text that is none', () => {
    const files = uiFiles(/\.vue$/)
    const text = (rel: string) => files.find(f => f.rel === rel)?.text ?? ''
    const typed = files.filter(f => /<(DecimalField|CurrencyInput)\b/.test(f.text)).map(f => f.rel)
    expect(typed.length).toBeGreaterThan(40)
    expect(typed.filter(rel => !asks(text(rel)) && !SAVES_NOTHING.includes(rel) && !asks(text(ASKED_BY_THE_PARENT[rel] ?? '')))).toEqual([])
  })

  // Per save, not per file: a reconciliation is completed by one function and a line of it added by another (#1882).
  it('each save of such a form asks, and one that sends a figure is not left out', () => {
    const asking: string[] = []
    const silent: string[] = []
    for (const f of uiFiles(/\.vue$/).filter(f => /<(DecimalField|CurrencyInput|PriceCombobox|TaxRateCombobox)\b/.test(f.text))) {
      const { inTemplate, functions } = savesOf(f.text)
      const names = [...Array(inTemplate).fill('(template)'), ...functions.filter(fn => fn.asks).map(fn => fn.name)]
      if (names.length) asking.push(`${f.rel.match(/(\w+)\.vue$/)![1]}: ${names.join(', ')}`)
      if (/<EntityFormShell/.test(f.text)) continue
      silent.push(...functions.filter(fn => fn.writes && !fn.asks && !SENDS_NO_FIGURE[f.rel]?.includes(fn.name)).map(fn => `${f.rel}: ${fn.name}`))
    }
    expect(silent).toEqual([])
    expect(asking.sort()).toEqual([...ASKING].sort())
  })

  it('the four daily grids type quantities, prices and discounts into DecimalFields', () => {
    // [file, the fields, the component each is typed into: a DecimalField, or the one that holds it]
    const grids: [string, string[], string?][] = [
      ['web/src/modules/invoicing/components/document-form/DocumentLineTable.vue', ['v-model="line.quantity"', 'v-model="line.unitPrice"', 'v-model="line.discount"']],
      ['web/src/modules/inventory/views/MovementFormView.vue', ['v-model="line.quantity"']],
      // A movement's Unit Cost cell is `MovementCostField`: the discharge-price picker of a dispatch or a transfer, and
      // the DecimalField the cost is typed into.
      ['web/src/modules/inventory/views/MovementFormView.vue', ['v-model="line.unitCost"'], 'MovementCostField'],
      ['web/src/modules/inventory/components/MovementCostField.vue', [':model-value="modelValue"']],
      // FR-33.1: the count's lines are a data table, its Counted cell a DecimalField in the `qty` column's slot.
      ['web/src/modules/inventory/views/InventoryCountFormView.vue', [':model-value="item.countedQuantity"']],
      // The till's line discount (owner, 2026-12-13), as the cash-sale form's.
      ['ui-shared/src/components/cash-register/RegisterTerminal.vue', ['data-testid="cart-qty"', 'data-testid="cart-discount"']],
      ['web/src/modules/invoicing/components/document-form/CashSaleTerminal.vue', ['v-model="line.discount"']],
    ]
    for (const [file, fields, component = 'DecimalField'] of grids) {
      const text = readFileSync(join(PACKAGES, file), 'utf8')
      for (const field of fields) {
        const at = text.indexOf(field)
        expect(at, `${file}: ${field}`).toBeGreaterThan(-1)
        const tag = text.slice(text.lastIndexOf('<', at), at)
        expect(tag.startsWith(`<${component}`), `${file}: ${field} is a ${component}`).toBe(true)
      }
    }
  })
})
