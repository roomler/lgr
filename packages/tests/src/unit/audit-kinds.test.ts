import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AUDIT_APPS, AUDIT_DOCUMENT_ENTITY, AUDIT_DOCUMENT_KINDS, AUDIT_JOURNAL_ENTITY, AUDIT_ORDER_KINDS, AUDIT_PLAIN_TYPES, auditKindOf,
} from 'config/audit-kinds'
import { auditLabelKey } from 'ui-shared/audit/audit-labels'
import { searchableKinds } from 'services/biz/audit-log-kinds'
import { ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX } from 'services/biz/accounting-books/registry'
import { INVOICING_SEQUENCE_KEYS, LEGACY_DISPLAY_ALIASES, sequenceDefFor, sequenceGroupFor, type SequenceGroup } from 'services/biz/sequence-registry'
import { auditKindKey } from '../../../web/src/modules/portal/views/admin/audit-type-items'

/**
 * The audit page's type filter (owner, 2026-12-10): every value it can offer is labelled in en, bg, de and mk, each app
 * has its header, a series has a draft kind exactly where the sequence registry gives it drafts, and every prefix a
 * label shows is the registry's, read for the org by the server (`audit-log-kinds.ts`): none is written into a label.
 * The org's own prefixes (one shop's cash sales are CSR, another's CS) are `integration/audit-log-kinds.flow`'s.
 */

const PACKAGES = join(import.meta.dir, '..', '..', '..')
const LOCALES = ['en', 'bg', 'de', 'mk'] as const
type Json = Record<string, unknown>
const catalogues = Object.fromEntries(LOCALES.map(l => [l, JSON.parse(readFileSync(join(PACKAGES, 'ui-shared', 'src', 'locales', `${l}.json`), 'utf8')) as Json]))
const textOf = (locale: string, key: string): string | null => {
  const value = key.split('.').reduce<unknown>((o, part) => (o as Json | undefined)?.[part], catalogues[locale])
  return typeof value === 'string' && value.trim() ? value : null
}

/** Every kind the filter offers some org: each series' issued kind, its draft kind where the registry has drafts. */
const KINDS = searchableKinds([AUDIT_DOCUMENT_ENTITY, ...AUDIT_ORDER_KINDS.map(k => k.entityType), AUDIT_JOURNAL_ENTITY])
const PLAIN = Object.values(AUDIT_PLAIN_TYPES).flat()

describe('the type filter\'s catalog', () => {
  it('splits every document and order series into its drafts and the rest exactly where the registry has a draft series', () => {
    expect(KINDS.filter(k => k.endsWith(':draft')).sort()).toEqual([
      'internal_order:customer_order:draft', 'invoice:bill:draft', 'invoice:offer:draft', 'invoice:proforma:draft',
      'invoice:purchase_credit_note:draft', 'invoice:purchase_debit_note:draft', 'invoice:sales_credit_note:draft',
      'invoice:sales_debit_note:draft', 'invoice:sales_invoice:draft', 'order:supplier_order:draft',
    ])
    // Every document kind and order is numbered in a series of the registry: the prefix its label shows is that series'.
    for (const kind of AUDIT_DOCUMENT_KINDS) expect(sequenceDefFor(sequenceGroupFor(kind.type, kind.direction), 'issued')).not.toBeNull()
    for (const kind of AUDIT_ORDER_KINDS) expect(sequenceDefFor(kind.group as SequenceGroup, 'issued')).not.toBeNull()
    expect(KINDS).toContain('journal_entry:imported')
    expect(KINDS).toContain('journal_entry:shadow')
    expect(KINDS).toContain('journal_entry:other')
    for (const value of KINDS) expect(auditKindOf(value)).not.toBeNull()
  })

  it('labels every kind with its own words, and every plain type, in four languages', () => {
    const missing: string[] = []
    for (const locale of LOCALES) {
      // A kind never falls back to its entity type's label: "Invoice" for a draft bill is the problem the owner named.
      for (const value of KINDS) if (!textOf(locale, auditKindKey(value))) missing.push(`${locale}: ${value}`)
      for (const value of PLAIN) {
        if (!textOf(locale, auditKindKey(value)) && !textOf(locale, auditLabelKey('entityType', value))) missing.push(`${locale}: ${value}`)
      }
      for (const app of AUDIT_APPS) if (!textOf(locale, `admin.audit.app.${app}`)) missing.push(`${locale}: app ${app}`)
    }
    expect(missing).toEqual([])
  })

  it('writes no prefix into a label: each is the registry\'s, read for the org', () => {
    const prefixes = [
      ...INVOICING_SEQUENCE_KEYS.map(d => d.defaultDisplay), ...Object.values(LEGACY_DISPLAY_ALIASES).flat(), ENTRY_NUMBER_PREFIX, SHADOW_ENTRY_NUMBER_PREFIX,
    ]
    const asWord = (prefix: string) => new RegExp(`(^|[^\\p{L}\\p{N}-])${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}-])`, 'u')
    const found: string[] = []
    for (const locale of LOCALES) {
      for (const value of [...KINDS, ...PLAIN]) {
        const label = textOf(locale, auditKindKey(value)) ?? ''
        for (const prefix of prefixes) if (asWord(prefix).test(label)) found.push(`${locale}: ${value} "${label}" holds ${prefix}`)
      }
    }
    expect(found).toEqual([])
  })
})
