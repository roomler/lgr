import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CONTACT_REQUIRED, contactRequiredKey, missingParty, partyOf } from 'config/document-party'
import en from '../../../ui-shared/src/locales/en.json'
import bg from '../../../ui-shared/src/locales/bg.json'
import de from '../../../ui-shared/src/locales/de.json'
import mk from '../../../ui-shared/src/locales/mk.json'

/**
 * #1263 (owner, 2026-12-15): a document is issued only with its party. One rule (`config/document-party`) for the
 * issue routes, the lists' and the form's issue path, and the app shell's words for the server's refusal.
 */
const PACKAGES = resolve(import.meta.dir, '../../..')
const read = (rel: string) => readFileSync(join(PACKAGES, rel), 'utf8').replace(/\r\n/g, '\n')
const at = (cat: any, key: string) => key.split('.').reduce((o, k) => o?.[k], cat)

describe('the party a document is issued with (#1263)', () => {
  it('a document with no contact needs its customer, an incoming one its supplier', () => {
    for (const type of ['invoice', 'credit_note', 'debit_note', 'proforma', 'offer']) {
      expect({ type, party: missingParty({ type, direction: 'outgoing' }) }).toEqual({ type, party: 'customer' })
    }
    for (const type of ['invoice', 'credit_note', 'debit_note']) {
      expect({ type, party: missingParty({ type, direction: 'incoming', contactId: null }) }).toEqual({ type, party: 'supplier' })
    }
    expect(partyOf(undefined)).toBe('customer')
  })

  it('one with a contact needs nothing, the read\'s named contact or the stored id alike', () => {
    expect(missingParty({ type: 'invoice', direction: 'outgoing', contactId: 'c1' })).toBeNull()
    expect(missingParty({ type: 'invoice', direction: 'incoming', contactId: { _id: 'c1', companyName: 'Доставчик' } })).toBeNull()
  })

  it('a cash sale and an invoice made for one are not asked: they are issued as the sale is', () => {
    expect(missingParty({ type: 'cash_sale', direction: 'outgoing' })).toBeNull()
    expect(missingParty({ type: 'invoice', direction: 'outgoing', cashSaleRef: { cashSaleId: 'cs1' } })).toBeNull()
    expect(missingParty({ type: 'invoice', direction: 'outgoing', cashSaleRef: null })).toBe('customer')
  })

  it('the words name the party the refusal names, the customer when it names none', () => {
    expect(contactRequiredKey('supplier')).toBe('invoicing.contactRequired.supplier')
    expect(contactRequiredKey('customer')).toBe('invoicing.contactRequired.customer')
    expect(contactRequiredKey(undefined)).toBe('invoicing.contactRequired.customer')
  })

  it('each of its words is a string in every locale: a missing key would show as its own name', () => {
    const keys = ['customer', 'supplier', 'chooseCustomer', 'chooseSupplier'].map(k => `invoicing.contactRequired.${k}`)
    for (const [lang, cat] of Object.entries({ en, bg, de, mk })) {
      for (const key of keys) expect({ lang, key, type: typeof at(cat, key) }).toEqual({ lang, key, type: 'string' })
    }
    expect(at(bg, 'invoicing.contactRequired.chooseCustomer')).toBe('Изберете клиент')
    expect(at(bg, 'invoicing.contactRequired.chooseSupplier')).toBe('Изберете доставчик')
  })

  it('the shell says the refusal by its code, on every path that meets it', () => {
    const banner = read('ui-shell/src/components/HomeBanner.vue')
    expect(banner).toContain('if (code === CONTACT_REQUIRED) return t(contactRequiredKey(data?.party))')
    expect(CONTACT_REQUIRED).toBe('contact_required')
    // The two routes that make a document from stock notes name their party too.
    expect(read('api/src/invoicing/controllers/dispatch-invoice.controller.ts')).toContain("code: 'contact_required', party: 'customer'")
    expect(read('api/src/invoicing/controllers/receipt-bill.controller.ts')).toContain("code: 'contact_required', party: 'supplier'")
  })

  it('the form asks for the party before an issue or a receive does anything, and a save never does', () => {
    const composable = read('web/src/modules/invoicing/composables/document-form/useDocumentForm.ts')
    const saving = read('web/src/modules/invoicing/composables/document-form/parts/saving.ts')
    const body = (text: string, from: string) => text.slice(text.indexOf(from), text.indexOf('\n  }\n', text.indexOf(from)))
    // Before the Print dialog opens, and before anything is saved or issued.
    const issuePrint = body(composable, 'async function onIssueAndPrint()')
    expect(issuePrint.indexOf('if (!partyChosen()) return')).toBeGreaterThan(-1)
    expect(issuePrint.indexOf('if (!partyChosen()) return')).toBeLessThan(issuePrint.indexOf('showExportDialog.value = true'))
    const issue = body(composable, 'async function issueFromForm(')
    expect(issue.indexOf('if (!partyChosen()) return')).toBeGreaterThan(-1)
    expect(issue.indexOf('if (!partyChosen()) return')).toBeLessThan(issue.indexOf('saveIfNeeded()'))
    const receive = body(saving, 'async function onSaveAndReceive()')
    expect(receive.indexOf('if (!partyChosen()) return')).toBeGreaterThan(-1)
    expect(receive.indexOf('if (!partyChosen()) return')).toBeLessThan(receive.indexOf('persist('))
    // A save asks no party: a draft is saved without one.
    expect(body(saving, 'async function onSave()')).not.toContain('partyChosen')
    expect(body(saving, 'async function saveIfNeeded(')).not.toContain('partyChosen')
  })
})
