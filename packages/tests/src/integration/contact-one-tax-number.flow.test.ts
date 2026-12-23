import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestContact } from '../helpers/factories'
import { Contact } from 'db/models'
import { toExportRows } from 'api/src/invoicing/lib/export-rows'
import { buildContactListFilter } from 'services/biz/contact-list-filter'
import { registerPartnerId } from 'services/biz/vat-files/sales-register'

/**
 * #1588: a contact made in the form (its look-up fills `taxNumber`) showed its ЕИК there and none in the exported
 * invoices, because the export, the print and the search read `taxId`, which only the importers filled.
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

describe('a contact whose ЕИК came from the look-up', () => {
  it('is exported with its ЕИК, and found by it', async () => {
    const org = await createTestOrg()
    const contact = await createTestContact(org._id, { companyName: 'ТЕСТ ЕООД', taxNumber: '999000191', vatNumber: undefined } as any)
    await createTestContact(org._id, { companyName: 'ДРУГА ЕООД', taxNumber: '999000209', vatNumber: undefined } as any)

    const [row] = await toExportRows([{ orgId: org._id, contactId: contact._id, invoiceNumber: 'INV-1', type: 'invoice', direction: 'outgoing', lines: [] }])
    expect([row!.contactName, row!.contactTaxId]).toEqual(['ТЕСТ ЕООД', '999000191'])

    const { filter } = buildContactListFilter(String(org._id), { search: '999000191' })
    expect((await Contact.find(filter).lean()).map(c => c.companyName)).toEqual(['ТЕСТ ЕООД'])
    expect(registerPartnerId({ taxNumber: contact.taxNumber })).toBe('999000191')
  })

  it('has no second field to keep it in', async () => {
    const org = await createTestOrg()
    const made = await Contact.create({ orgId: org._id, type: 'customer', companyName: 'ТЕСТ', taxId: '999000191' } as any)
    expect('taxId' in ((await Contact.findById(made._id).lean()) as object)).toBe(false)
  })
})
