import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AUDIT_REDACTED, auditValue } from 'ui-shared/audit/audit-values'
import type { AuditI18n } from 'ui-shared/audit/audit-labels'
import { recordValues } from 'services/biz/audit-create-values'

/**
 * A changed or created value of the audit trail in the person's language (2026-12-09): yes/no, a date in the app's
 * format (its time only when it is not midnight), a status, a type or a method under the name the app gives it, a
 * hidden value as "hidden", anything else as it is. One formatter, for the audit page and a record's history alike.
 */

const PACKAGES = join(import.meta.dir, '..', '..', '..')
const LOCALES = ['en', 'bg', 'de', 'mk'] as const
type Locale = (typeof LOCALES)[number]
type Json = Record<string, unknown>
const catalogues = Object.fromEntries(LOCALES.map(l => [l, JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8')) as Json]))
const valueAt = (obj: Json, key: string): unknown => key.split('.').reduce<unknown>((o, part) => (o as Json | undefined)?.[part], obj)
const i18nOf = (locale: Locale): AuditI18n => ({
  t: key => String(valueAt(catalogues[locale]!, key)),
  te: key => typeof valueAt(catalogues[locale]!, key) === 'string',
})
const en = i18nOf('en')
const bg = i18nOf('bg')

describe('a value in the person\'s language', () => {
  it('a boolean is yes or no, in each language', () => {
    expect(LOCALES.map(l => auditValue(i18nOf(l), true))).toEqual(['Yes', 'Да', 'Ja', 'Да'])
    expect(LOCALES.map(l => auditValue(i18nOf(l), false))).toEqual(['No', 'Не', 'Nein', 'Не'])
  })

  it('a date in the app\'s format, its time only when it is not midnight', () => {
    // A day: as such, or stored at midnight UTC (a document's date), wherever the browser is.
    expect(auditValue(en, '2026-12-09', { lang: 'en' })).toBe('09/12/2026')
    expect(auditValue(bg, '2026-12-09', { lang: 'bg' })).toBe('09.12.2026')
    expect(auditValue(bg, '2026-12-09T00:00:00.000Z', { lang: 'bg' })).toBe('09.12.2026')
    expect(auditValue(bg, new Date('2026-12-09T00:00:00.000Z'), { lang: 'bg' })).toBe('09.12.2026')
    // A moment: with its time, in the zone it is read in, without seconds.
    expect(auditValue(en, '2026-12-09T10:30:15.000Z', { lang: 'en', timeZone: 'UTC' })).toBe('09/12/2026 10:30')
    expect(auditValue(bg, '2026-12-09T10:30:00.000Z', { lang: 'bg', timeZone: 'Europe/Sofia' })).toBe('09.12.2026 12:30')
    // Midnight where the person is: that day.
    expect(auditValue(bg, '2026-12-08T22:00:00.000Z', { lang: 'bg', timeZone: 'Europe/Sofia' })).toBe('09.12.2026')
    // Not a date: as it is.
    expect(auditValue(bg, '202612', { field: 'periodCode' })).toBe('202612')
    expect(auditValue(bg, 'INV-2026-00001', { field: 'invoiceNumber' })).toBe('INV-2026-00001')
  })

  it('a status, a type, a method, a direction under the name the app gives it', () => {
    const said = (value: string, field: string, entityType?: string, i18n = bg) => auditValue(i18n, value, { field, entityType })
    expect(said('paid', 'status', 'invoice')).toBe('Платена')
    expect(said('draft', 'status', 'order')).toBe('Чернова')
    expect(said('open', 'status', 'pos_session')).toBe('отворена')
    expect(said('filed', 'status', 'tax_return')).toBe('Подадена')
    expect(said('open', 'status', 'fiscal_year')).toBe('Отворена')
    expect(said('customer', 'type', 'contact')).toBe('Клиент')
    expect(said('both', 'type', 'contact')).toBe('И двете')
    expect(said('receipt', 'type', 'stock_movement')).toBe('Заприходяване')
    expect(said('credit_note', 'type', 'invoice')).toBe('Кредитно известие')
    expect(said('goods', 'type', 'product')).toBe('Стока')
    expect(said('bank_transfer', 'paymentMethod', 'invoice')).toBe('Банков превод')
    expect(said('cash_on_delivery', 'paymentMethod', 'invoice')).toBe('Наложен платеж')
    // A path's last named part decides: a payment's method.
    expect(said('card', 'payments.0.method', 'invoice')).toBe('С карта')
    expect(said('incoming', 'direction', 'invoice')).toBe('Входяща')
    expect(said('urgent', 'priority', 'internal_order')).toBe('Спешен')
    expect(said('admin', 'role', 'user')).toBe('Администратор')
    expect(said('straight_line', 'depreciationMethod', 'fixed_asset')).toBe('Линеен')
    expect(said('wac', 'costingMethod', 'product')).toBe('Средна претеглена цена (WAC)')
    // The same in each language.
    expect(LOCALES.map(l => auditValue(i18nOf(l), 'customer', { field: 'type', entityType: 'contact' }))).toEqual(['Customer', 'Клиент', 'Kunde', 'Купувач'])
    expect(LOCALES.map(l => auditValue(i18nOf(l), 'paid', { field: 'status', entityType: 'invoice' }))).toEqual(['Paid', 'Платена', 'Bezahlt', 'Платена'])
  })

  it('a value the app does not name, or a word in a field it is no name of, stays as it is', () => {
    expect(auditValue(bg, 'weird_state', { field: 'status', entityType: 'invoice' })).toBe('weird_state')
    expect(auditValue(bg, 'paid', { field: 'name', entityType: 'contact' })).toBe('paid')
    expect(auditValue(bg, 'customer', { field: 'type', entityType: 'product' })).toBe('customer')
    expect(auditValue(bg, 'label', { field: 'priority', entityType: 'internal_order' })).toBe('label')
    expect(auditValue(bg, 'customer')).toBe('customer')
  })

  it('a hidden value reads as hidden: the marker the trail stores for a secret', () => {
    // The marker is the one the server writes.
    expect(recordValues({ password: 'x' }).password).toBe(AUDIT_REDACTED)
    expect(LOCALES.map(l => auditValue(i18nOf(l), AUDIT_REDACTED, { field: 'pay' }))).toEqual(['Hidden', 'Скрито', 'Verborgen', 'Скриено'])
  })

  it('nothing is "-"; a number, a text as they are; a list of plain values one after another; a record as JSON', () => {
    expect(auditValue(en, null)).toBe('-')
    expect(auditValue(en, undefined)).toBe('-')
    expect(auditValue(en, 30, { field: 'paymentTermsDays' })).toBe('30')
    expect(auditValue(en, 0)).toBe('0')
    expect(auditValue(en, 'Acme Corp')).toBe('Acme Corp')
    expect(auditValue(bg, ['a@example.com', 'b@example.com'], { field: 'emailedTo' })).toBe('a@example.com, b@example.com')
    expect(auditValue(bg, [true, false])).toBe('Да, Не')
    expect(auditValue(en, { city: 'Sofia', postalCode: '1000' })).toBe('{"city":"Sofia","postalCode":"1000"}')
    expect(auditValue(en, [{ a: 1 }, { b: 2 }])).toBe('[{"a":1},{"b":2}]')
  })

  it('a list or a record is cut at 200; a text only when asked', () => {
    const long = 'x'.repeat(500)
    expect(auditValue(en, long)).toBe(long)
    expect(auditValue(en, long, { max: 120 })).toBe(`${'x'.repeat(120)}…`)
    const record = auditValue(en, { text: long })
    expect(record.length).toBe(201)
    expect(record.endsWith('…')).toBe(true)
    expect(auditValue(en, { text: long }, { max: 50 }).length).toBe(51)
  })
})

describe('one formatter wherever a change is shown', () => {
  const read = (...parts: string[]) => readFileSync(join(PACKAGES, ...parts), 'utf8')

  it('the audit page and a record\'s history both show values through it, and labels through the shared labels', () => {
    const page = read('web', 'src', 'modules', 'portal', 'views', 'admin', 'AuditLogView.vue')
    const panel = read('ui-shared', 'src', 'components', 'EntityNotesPanel.vue')
    for (const [name, src, shows] of [['AuditLogView.vue', page, 'formatValue'], ['EntityNotesPanel.vue', panel, 'shortValue']] as const) {
      expect({ name, formatter: /audit\/audit-values'/.test(src), labels: /audit\/audit-labels'/.test(src) }).toEqual({ name, formatter: true, labels: true })
      // Every value of a change the template shows goes through the screen's one function, and that is the formatter.
      const template = src.slice(0, src.indexOf('<script'))
      const raw = (template.match(/\{\{[^}]*\}\}/g) ?? []).filter(m => /(?:^|[^'\w.])[A-Za-z_]\w*\.(?:old|new)Value\b/.test(m) && !m.trimStart().startsWith(`{{ ${shows}(`))
      expect({ name, raw }).toEqual({ name, raw: [] })
      expect({ name, via: new RegExp(`function ${shows}\\([^)]*\\)[^{]*\\{\\s*return auditValue\\(`).test(src) }).toEqual({ name, via: true })
    }
    // The panel shows the action and the field by their labels, never raw.
    expect(panel.includes('{{ entry.action }}')).toBe(false)
    expect(panel.includes('{{ change.field }}')).toBe(false)
    // Nor in English only: how long ago comes from the catalogue.
    expect(panel.includes("'just now'")).toBe(false)
  })
})
