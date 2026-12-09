import { describe, it, expect } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { AUDIT_ACTIONS, AUDIT_ENTITY_TYPES, AUDIT_FIELDS, AUDIT_MODULES } from '../../../web/src/modules/portal/views/admin/audit-labels'
import { auditItems, auditLabel, auditLabelKey, readableValue, type AuditI18n, type AuditLabelKind } from 'ui-shared/audit/audit-labels'
import { isSearchMirror, isShownChange } from 'config/audit-changes'
import { BOOKKEEPING_FIELDS, CREATED_RECORDS } from 'services/biz/audit-create-values'
import { createdRecordFields } from '../helpers/created-fields'

/**
 * The audit page in the person's language (2026-12-09): every action, module, entity type and common changed field the
 * trail holds has a label in en, bg, de and mk (`admin.audit.<kind>.<value>`), and a value without one reads as a
 * readable form of itself, never as its key. The lists below are the values the live trail held when the page was
 * translated; the source scan adds every one an audit write in the code names, so a new action cannot ship unnamed.
 */

const PACKAGES = join(import.meta.dir, '..', '..', '..')
const LOCALES = ['en', 'bg', 'de', 'mk'] as const
type Json = Record<string, unknown>
const catalogues = Object.fromEntries(LOCALES.map(l => [l, JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8')) as Json]))
const valueAt = (obj: Json, key: string): unknown => key.split('.').reduce<unknown>((o, part) => (o as Json | undefined)?.[part], obj)

/** What the live trail held (the owner's request of 2026-12-09). */
const LIVE = {
  action: [
    'analyze', 'billed', 'cancel', 'close', 'commit', 'compare', 'confirm', 'convert', 'create', 'deactivate', 'delete', 'email',
    'execute', 'export', 'generate_external', 'import', 'invoiced', 'login', 'logout', 'ocr', 'overwrite', 'print_session_report',
    'receive', 'receive_overlap_acknowledged', 'reconcile', 'record_payment', 'reveal', 'revert', 'revoke', 'send', 'sent',
    'service_cash_in', 'supersede', 'update', 'upload', 'view', 'void', 'x_report', 'z_report',
  ],
  module: ['accounting', 'admin', 'auth', 'files', 'fiscal', 'invoicing', 'payroll', 'pos', 'settings', 'trade', 'warehouse'],
  entityType: [
    'DocFile', 'accounting_import', 'backup', 'cash_order', 'contact', 'desktop', 'employee', 'employment_contract', 'exchange_rate',
    'fiscal_device', 'fiscal_year', 'fixed_asset', 'internal_order', 'inventory_count', 'invite', 'invoice', 'journal_entry', 'node',
    'order', 'org', 'organization', 'organization-logo', 'payment_order', 'payroll_month', 'payroll_run', 'permission_set',
    'pos_session', 'pos_transaction', 'posting_rule', 'product', 'product_group_map', 'reservation', 'restore', 'role', 'sequence',
    'stock_movement', 'user', 'warehouse',
  ],
} as const

/**
 * Every field name a change of the live trail held when the page's changes table was checked (2026-12-09): each is
 * shown under a label in four languages, a path by its head's label, and a search mirror not at all.
 */
const LIVE_FIELDS = [
  'accounts', 'added', 'address.city', 'addresses', 'aliases', 'aliasesLower', 'amount', 'amountDue', 'amountPaid', 'analytics',
  'barcode', 'barcodeLower', 'billingAddress', 'caps', 'cardOnIssue', 'cashOnIssue', 'cashSale', 'changed', 'chars', 'checksum',
  'cleared', 'code', 'codeLower', 'companionNote', 'companyName', 'companyNameLower', 'contactId', 'continuous', 'created',
  'deactivatedProducts', 'declaration.empl', 'declaration.nra', 'deleted', 'description', 'descriptionLower', 'docDate', 'docKind',
  'docNumber', 'docType', 'documents', 'draftNumber', 'email', 'emailLower', 'enrollmentCode', 'enrollmentKey', 'entries', 'firstName',
  'firstNameLower', 'from', 'gone', 'id', 'invoice', 'invoiceNumber', 'invoices', 'isActive', 'isExternal', 'issueDate', 'items', 'kept',
  'lastName', 'lastNameLower', 'lines', 'lines.5.product', 'links', 'matched', 'maxStockLevel', 'method', 'minStockLevel',
  'missingFromLgr', 'mobile', 'moved', 'movements', 'name', 'new', 'notes', 'number', 'openingBalance', 'outcome', 'pairs', 'paymentCode',
  'paymentMethod', 'payments.0.amount', 'personal.address', 'personal.iban', 'personal.nationalId', 'phone', 'placeOfTransaction',
  'priceMismatches', 'priceTiers', 'printNote', 'purchasePrice', 'qtyMismatches', 'reExport', 'reason', 'receipt', 'receipts',
  'recordedSupplier', 'registrationCode', 'registrationNumber', 'relays.documents', 'relays.mail', 'removed', 'representative',
  'representativeLower', 'repricedProducts', 'result', 'reversals', 'reversedMovements', 'role', 'sellingPrice', 'settings.access.model',
  'settings.payroll.engine', 'snapshotRows', 'source', 'standardCost', 'startPath', 'state', 'status', 'stockSource', 'subtotal',
  'supersededBy', 'supplierGroups', 'target', 'tariffCode', 'tariffCodeLower', 'taxDepreciationRate', 'taxId', 'taxIdLower', 'taxNumber',
  'taxTotal', 'terms', 'to', 'total', 'totalBase', 'twins', 'type', 'unlinked', 'updated', 'vatNumber', 'vatNumberLower', 'vatRows',
  'version', 'voidedInvoices', 'website', 'written',
] as const

const LISTED: Record<AuditLabelKind, readonly string[]> = {
  action: AUDIT_ACTIONS,
  module: AUDIT_MODULES,
  entityType: AUDIT_ENTITY_TYPES,
  field: AUDIT_FIELDS,
}

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* sources(path)
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) yield path
  }
}

/** The argument text of each `createAuditEntry(…)` / `recordAuditEntry(…)` call, to its closing parenthesis. */
function auditCalls(src: string): string[] {
  const out: string[] = []
  const re = /\b(?:createAuditEntry|recordAuditEntry)\(/g
  for (const m of src.matchAll(re)) {
    let depth = 1
    let i = m.index! + m[0].length
    let quote = ''
    for (; i < src.length && depth > 0; i++) {
      const c = src[i]
      if (quote) {
        if (c === '\\') i++
        else if (c === quote) quote = ''
        continue
      }
      if (c === "'" || c === '"' || c === '`') quote = c
      else if (c === '(' || c === '{' || c === '[') depth++
      else if (c === ')' || c === '}' || c === ']') depth--
    }
    out.push(src.slice(m.index! + m[0].length, i))
  }
  return out
}

/** Every literal a property of the calls is given: `action: 'x'`, and both sides of `action: a ? 'x' : 'y'`. */
function literalsOf(calls: string[], prop: string): Set<string> {
  const out = new Set<string>()
  const re = new RegExp(`\\b${prop}:\\s*([^,\\n}]+)`, 'g')
  for (const call of calls) {
    for (const m of call.matchAll(re)) {
      for (const lit of m[1]!.matchAll(/'([^']+)'/g)) out.add(lit[1]!)
    }
  }
  return out
}

describe('the audit page names every value in four languages', () => {
  it('lists every value the live trail holds', () => {
    for (const kind of ['action', 'module', 'entityType'] as const) {
      const missing = LIVE[kind].filter(v => !LISTED[kind].includes(v))
      expect({ kind, missing }).toEqual({ kind, missing: [] })
    }
  })

  it('has a label for every listed value, in en, bg, de and mk', () => {
    for (const [kind, values] of Object.entries(LISTED) as Array<[AuditLabelKind, readonly string[]]>) {
      for (const locale of LOCALES) {
        const missing = values.filter(v => {
          const text = valueAt(catalogues[locale]!, auditLabelKey(kind, v))
          return typeof text !== 'string' || !text.trim()
        })
        expect({ kind, locale, missing }).toEqual({ kind, locale, missing: [] })
      }
    }
  })

  it('lists every action, module and entity type an audit write in the code names', () => {
    const calls: string[] = []
    for (const root of ['api/src', 'services/src']) {
      for (const file of sources(join(PACKAGES, root))) calls.push(...auditCalls(readFileSync(file, 'utf8')))
    }
    // The scan reads the writes: there are hundreds, and the one the owner named among them.
    expect(calls.length).toBeGreaterThan(200)
    const found = { action: literalsOf(calls, 'action'), module: literalsOf(calls, 'module'), entityType: literalsOf(calls, 'entityType') }
    expect(found.action.has('record_payment')).toBe(true)
    for (const kind of ['action', 'module', 'entityType'] as const) {
      const unlisted = [...found[kind]].filter(v => !LISTED[kind].includes(v)).sort()
      expect({ kind, unlisted }).toEqual({ kind, unlisted: [] })
    }
  })

  it('shows every field name the live trail holds under a label in each language, a path by its head, a search mirror never', () => {
    expect(LIVE_FIELDS.length).toBe(145)
    const mirrors = LIVE_FIELDS.filter(isSearchMirror)
    expect(mirrors.length).toBe(12)
    expect(mirrors.every(f => !isShownChange({ field: f, oldValue: 'a', newValue: 'b' }))).toBe(true)
    for (const locale of LOCALES) {
      const unnamed = LIVE_FIELDS.filter(f => !isSearchMirror(f)).filter(f => {
        const text = valueAt(catalogues[locale]!, auditLabelKey('field', f.split('.')[0]!))
        return typeof text !== 'string' || !text.trim()
      })
      expect({ locale, unnamed }).toEqual({ locale, unnamed: [] })
      const i18n: AuditI18n = { t: key => String(valueAt(catalogues[locale]!, key)), te: key => typeof valueAt(catalogues[locale]!, key) === 'string' }
      // A path never reads as itself.
      const raw = LIVE_FIELDS.filter(f => f.includes('.') && auditLabel(i18n, 'field', f).includes('.'))
      expect({ locale, raw }).toEqual({ locale, raw: [] })
    }
  })

  it('shows every field a create entry can hold under a label in each language', () => {
    const created = createdRecordFields()
    // The walk reads every model a create looks its record up in, and what the trail writes from it.
    expect(Object.keys(CREATED_RECORDS).length).toBeGreaterThan(30)
    expect(created.size).toBeGreaterThan(350)
    expect(created.get('paymentTermsDays')).toEqual(['contact'])
    expect(created.get('isActive')?.includes('contact')).toBe(true)
    // What the trail never shows is not asked a label for: the same code leaves it out.
    for (const hidden of ['_id', 'orgId', 'createdAt', 'updatedAt', '__v', 'companyNameLower', ...BOOKKEEPING_FIELDS]) {
      expect({ hidden, shown: created.has(hidden) }).toEqual({ hidden, shown: false })
    }
    for (const locale of LOCALES) {
      const unnamed = [...created.keys()].filter(f => {
        const text = valueAt(catalogues[locale]!, auditLabelKey('field', f))
        return typeof text !== 'string' || !text.trim()
      }).sort()
      expect({ locale, count: unnamed.length, unnamed }).toEqual({ locale, count: 0, unnamed: [] })
    }
  })

  it('keeps no label nobody lists (a key under admin.audit.<kind> is a listed value, or a field a create entry holds)', () => {
    const created = [...createdRecordFields().keys()]
    for (const kind of Object.keys(LISTED) as AuditLabelKind[]) {
      const keys = Object.keys((valueAt(catalogues.en!, `admin.audit.${kind}`) ?? {}) as Json)
      const values = kind === 'field' ? [...LISTED[kind], ...created] : LISTED[kind]
      const listed = new Set(values.map(v => auditLabelKey(kind, v).split('.').pop()))
      expect({ kind, stray: keys.filter(k => !listed.has(k)) }).toEqual({ kind, stray: [] })
    }
  })
})

describe('a label in the person\'s language, and a value without one', () => {
  const i18nOf = (locale: (typeof LOCALES)[number]): AuditI18n => ({
    t: key => String(valueAt(catalogues[locale]!, key)),
    te: key => typeof valueAt(catalogues[locale]!, key) === 'string',
  })

  it('reads record_payment in each language, and never as its key', () => {
    const said = LOCALES.map(l => auditLabel(i18nOf(l), 'action', 'record_payment'))
    expect(said[0]).toBe('Payment recorded')
    expect(new Set(said).size).toBe(4)
    for (const s of said) expect(s.includes('record_payment')).toBe(false)
  })

  it('a value no catalogue names reads as words; a field as its own name', () => {
    const en = i18nOf('en')
    expect(auditLabel(en, 'action', 'stage_change')).toBe('Stage change')
    expect(auditLabel(en, 'entityType', 'goods_receipt_note')).toBe('Goods receipt note')
    expect(auditLabel(en, 'module', 'hr')).toBe('Hr')
    // A field's path is never shown raw: its head's label, then each part, an index counted from 1.
    expect(auditLabel(en, 'field', 'settings.node.mirrorFiles')).toBe('Settings › Node › Mirror files')
    expect(auditLabel(en, 'field', 'payments.0.amount')).toBe('Payments › 1 › Amount')
    expect(auditLabel(i18nOf('bg'), 'field', 'payments.0.amount')).toBe('Плащания › 1 › Сума')
    expect(auditLabel(en, 'field', 'sellingPrice')).toBe('Selling price')
    expect(auditLabel(en, 'entityType', 'organization-logo')).toBe('Organization logo')
    expect(auditLabel(en, 'action', undefined)).toBe('')
    expect(readableValue('DocFile')).toBe('Doc file')
    expect(readableValue('z_report_failed')).toBe('Z report failed')
  })

  it('a filter offers each value under its label and sends the value itself', () => {
    const items = auditItems(i18nOf('bg'), 'module', ['warehouse', 'accounting'])
    expect(items).toEqual([
      { title: 'Склад', value: 'warehouse' },
      { title: 'Счетоводство', value: 'accounting' },
    ])
  })
})

describe('the page says nothing in English it would not say in Bulgarian', () => {
  it('has no English literal left between its tags', () => {
    const view = readFileSync(join(PACKAGES, 'web', 'src', 'modules', 'portal', 'views', 'admin', 'AuditLogView.vue'), 'utf8')
    const template = view.slice(0, view.indexOf('<script'))
    for (const literal of ['Related Entries', '>Load<', '<th>Name</th>', '<th>Action</th>', '<th>Changes</th>', ' more</span>', 'Select exactly one', "'Entity Type'", "'Search Objects'"]) {
      expect({ literal, found: template.includes(literal) }).toEqual({ literal, found: false })
    }
  })
})
