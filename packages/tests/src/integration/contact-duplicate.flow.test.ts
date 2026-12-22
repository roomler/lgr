import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { AuditLog, Contact } from 'db/models'
import { sessionFor } from 'services/biz/auth.service'
import { companyNumbers } from 'services/biz/contact-duplicate.service'
import { matchContact, settleMappedContact } from 'services/biz/doc-import/matching'
import { createApiApp } from '../../../api/src/api.js'
import { clearCollections, setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'

/** #1502 (owner, 2026-12-22): one company is one contact. The numbers here are made up. */
const EIK = '204856684'

describe('the numbers a company is known by', () => {
  it('reads one number however it is written, and never a placeholder', () => {
    for (const c of [{ taxId: EIK }, { taxNumber: '204 856 684' }, { vatNumber: 'BG204856684' }, { vatNumber: 'bg 204-856-684' }, { taxId: 'BG204856684', taxNumber: EIK, vatNumber: `BG${EIK}` }]) {
      expect(companyNumbers(c)).toEqual([EIK])
    }
    for (const c of [{}, { taxId: '' }, { taxId: '-' }, { taxId: 'няма' }, { taxId: '999999999' }, { taxNumber: '9999999999' }, { taxId: '123456789' }, { taxId: '0' }]) {
      expect(companyNumbers(c)).toEqual([])
    }
  })

  it('keeps the country of a foreign number, and a branch apart from its company', () => {
    expect(companyNumbers({ taxNumber: EIK, vatNumber: `DE${EIK}` })).toEqual([`DE${EIK}`])
    expect(companyNumbers({ taxNumber: 'U66280133', vatNumber: 'ATU66280133' })).toEqual(['ATU66280133'])
    expect(companyNumbers({ taxId: `${EIK}0011`, vatNumber: `BG${EIK}` })).toEqual([`${EIK}0011`])
  })
})

describe('a contact of a company already on file', () => {
  let orgId: string
  let userId: string
  let post: (body: Record<string, unknown>) => Promise<{ status: number; body: any }>

  beforeAll(async () => {
    await setupTestDB()
  })
  afterAll(async () => {
    await teardownTestDB()
  })
  beforeEach(async () => {
    await clearCollections()
    const org = await createTestOrg()
    const user = await createTestUser(org._id, { role: 'admin' })
    orgId = String(org._id)
    userId = String(user._id)
    const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret })).decorator.jwt
    const token = await signer.sign({ ...(await sessionFor(user)), exp: Math.floor(Date.now() / 1000) + 3600 })
    const app = new Elysia().use(createApiApp())
    post = async (body) => {
      const r = await app.handle(new Request(`http://localhost/api/org/${orgId}/invoicing/contact`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      }))
      return { status: r.status, body: await r.json() }
    }
  })
  const count = () => Contact.countDocuments({ orgId })

  it('is refused, and the answer names the one on file', async () => {
    const first = await post({
      type: 'supplier', companyName: 'Тест ЕООД', taxNumber: '204 856 684', vatNumber: 'BG204856684', notes: 'private',
      addresses: [{ type: 'billing', street: 'ул. Тестова 1', city: 'София', country: 'BG', isDefault: true }],
    })
    expect(first.status).toBe(200)
    for (const again of [{ taxNumber: EIK }, { taxId: EIK }, { vatNumber: ' bg 204856684' }]) {
      const r = await post({ type: 'customer', companyName: 'Тест ООД', ...again })
      expect([r.status, r.body.code, r.body.number]).toEqual([409, 'contact_exists', EIK])
      expect(r.body.contact).toMatchObject({ _id: String(first.body.contact._id ?? first.body.contact.id), name: 'Тест ЕООД', type: 'supplier', taxNumber: '204 856 684', vatNumber: 'BG204856684' })
      expect(r.body.contact.addresses[0]).toMatchObject({ street: 'ул. Тестова 1', city: 'София' })
      expect(r.body.contact.notes).toBeUndefined()
      expect(r.body.message).toContain('Тест ЕООД')
    }
    expect(await count()).toBe(1)
  })

  it('names one in use before a deactivated one, and a deactivated one when it is alone', async () => {
    await Contact.create({ orgId, type: 'customer', companyName: 'Стара', taxId: EIK, isActive: false })
    const alone = await post({ type: 'customer', companyName: 'Нова', taxNumber: EIK })
    expect([alone.status, alone.body.contact.name, alone.body.contact.isActive]).toEqual([409, 'Стара', false])
    await Contact.create({ orgId, type: 'customer', companyName: 'Действаща', vatNumber: `BG${EIK}` })
    expect((await post({ type: 'customer', companyName: 'Нова', taxNumber: EIK })).body.contact.name).toBe('Действаща')
  })

  it('lets through another company, a person without a number, a placeholder, a branch and another org', async () => {
    const other = await createTestOrg()
    await Contact.create({ orgId: other._id, type: 'customer', companyName: 'Чужда', taxId: '204856691' })
    await Contact.create({ orgId, type: 'customer', companyName: 'Тест', taxId: EIK, vatNumber: `BG${EIK}` })
    await Contact.create({ orgId, type: 'customer', companyName: 'Без номер', taxId: '999999999' })
    for (const body of [
      { taxNumber: '204856691' }, {}, { taxNumber: '999999999' }, { taxNumber: `${EIK}0011`, vatNumber: `BG${EIK}` },
      { taxNumber: EIK, vatNumber: `DE${EIK}` }, { taxNumber: `1${EIK}` },
    ]) {
      const r = await post({ type: 'customer', companyName: 'Друга', ...body })
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 200])
    }
  })

  it('a document import takes the supplier on file for its customer and marks it both, and creates none', async () => {
    const supplier = await Contact.create({ orgId, type: 'supplier', companyName: 'Тест ЕООД', taxId: EIK })
    const party = { name: 'ТЕСТ', company_id: EIK, vat_id: `BG${EIK}`, address: 'ул. Нова 2' } as Parameters<typeof matchContact>[1]
    // An analysis writes nothing.
    expect(await matchContact(orgId, party, 'customer', { create: false, enrich: false })).toBeNull()
    expect((await Contact.findById(supplier._id).lean())?.type).toBe('supplier')

    const mapped: Parameters<typeof settleMappedContact>[1] = { newContact: { type: 'customer', name: 'ТЕСТ', eik: EIK, vat: `BG${EIK}` } }
    await settleMappedContact(orgId, mapped, userId)
    expect([mapped.contactId, mapped.contactName]).toEqual([String(supplier._id), 'Тест ЕООД'])
    const hit = await matchContact(orgId, party, 'customer')
    expect([hit?.contactId, hit?.created, hit?.name]).toEqual([String(supplier._id), false, 'Тест ЕООД'])
    expect((await Contact.findById(supplier._id).lean())?.type).toBe('both')
    expect(await count()).toBe(1)
    const trail = await AuditLog.find({ orgId, entityType: 'contact', action: 'update' }).lean()
    expect(trail.map(e => [String(e.entityId), String(e.userId), e.changes?.[0]?.newValue])).toEqual([[String(supplier._id), userId, 'both']])
  })
})
