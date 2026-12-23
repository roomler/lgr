import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { contactTaxNumber, withOneTaxNumber } from 'config/contact-tax-number'
import { contactTaxNumber as fill, settledNumber } from 'migrations/migrations/0038-contact-tax-number'
import { contactTaxIdDrop as drop } from 'migrations/migrations/0039-contact-tax-id-drop'

/**
 * #1588: a contact's company number is one field, `taxNumber`. 0038 puts it there while `taxId` still stands for the
 * release before; 0039 removes `taxId`, its mirror and its index. No number is lost, and another node's orgs are not
 * touched.
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const contacts = () => db().collection('contacts')
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const all = async () => (await contacts().find({}).sort({ _id: 1 }).toArray()) as any[]

/** What two fields hold, and the one number they stand for. */
const CASES: Array<[string, Record<string, unknown>, string]> = [
  ['only taxId', { taxId: '999000191' }, '999000191'],
  ['only taxId, the other empty', { taxId: ' 999000191 ', taxNumber: '' }, '999000191'],
  ['only taxNumber', { taxNumber: '999000191' }, '999000191'],
  ['the same', { taxId: '999000191', taxNumber: '999000191' }, '999000191'],
  ['one with spaces', { taxId: '999000191', taxNumber: '999 000 191', vatNumber: 'BG 999 000 191' }, '999000191'],
  ['one with BG', { taxId: '999000191', taxNumber: 'BG999000191', vatNumber: 'BG999000191' }, '999000191'],
  ['a digit missing in taxNumber', { taxId: '999000191', taxNumber: '999 00 191', vatNumber: 'BG999000191' }, '999000191'],
  ['a letter after taxId', { taxId: '999000191Е', taxNumber: '999000191', vatNumber: 'BG999000191' }, '999000191'],
  ['two companies: the VAT number names taxId', { taxId: '999000191', taxNumber: '999000209', vatNumber: 'BG999000191' }, '999000191'],
  ['two companies: the VAT number names taxNumber', { taxId: '999000191', taxNumber: '999000209', vatNumber: 'BG999000209' }, '999000209'],
  ['two companies and no VAT number: the box labelled ЕИК', { taxId: '999000191', taxNumber: '999000209' }, '999000209'],
  ['no VAT number, only taxId is whole', { taxId: '999000191', taxNumber: '99900' }, '999000191'],
  ['a foreign number stays as typed', { taxId: 'atu 123', taxNumber: 'ATU-123' }, 'ATU-123'],
  ['neither', { taxId: '' }, ''],
]

describe('the one number of a contact in the old shape', () => {
  it('the rule, and the migration\'s own copy of it', () => {
    for (const [name, c, want] of CASES) expect([name, contactTaxNumber(c), settledNumber(c)]).toEqual([name, want, want])
  })

  it('a row of an older backup loses taxId and keeps its number; a row of today is the same row', () => {
    expect(withOneTaxNumber({ _id: 1, taxId: '999000191', taxIdLower: '999000191', phone: '5' })).toEqual({ _id: 1, phone: '5', taxNumber: '999000191' } as any)
    expect(withOneTaxNumber({ _id: 1, taxId: '' })).toEqual({ _id: 1 } as any)
    const today = { _id: 1, taxNumber: '999000191' }
    expect(withOneTaxNumber(today)).toBe(today)
  })
})

describe('0038 and 0039', () => {
  async function seed() {
    const org = await createTestOrg()
    const other = await createTestOrg()
    await contacts().insertMany(CASES.map(([companyName, c]) => ({ orgId: org._id, type: 'customer', companyName, ...c, ...(c.taxId ? { taxIdLower: String(c.taxId) } : {}) })))
    await contacts().insertOne({ orgId: other._id, type: 'customer', companyName: 'another node\'s', taxId: '999000191', taxIdLower: '999000191' })
    return { org, other, mine: { orgId: { $in: [org._id] } } }
  }

  it('0038 fills and settles taxNumber, leaves taxId for the release before, and audits only what it changed', async () => {
    const { mine } = await seed()
    const before = await all()
    const preview = await fill.preview!(ctx(mine))
    expect(preview[0]).toBe('contacts whose taxNumber is filled from taxId: 2; settled, the two differ: 5')
    expect(await all()).toEqual(before)

    await fill.up(ctx(mine))
    const after = await all()
    for (const [i, [name, c, want]] of CASES.entries()) {
      expect([name, after[i].taxNumber ?? '', after[i].taxId]).toEqual([name, want, c.taxId])
    }
    expect(after.at(-1)).toEqual(before.at(-1))
    const audit = await db().collection('auditlogs').find({ 'actor.name': 'migration 0038-contact-tax-number' }).toArray()
    expect(audit.map((a: any) => [a.entityName, a.changes[0].oldValue, a.changes[0].newValue]).sort()).toEqual([
      ['a digit missing in taxNumber', '999 00 191', '999000191'],
      ['no VAT number, only taxId is whole', '99900', '999000191'],
      ['one with BG', 'BG999000191', '999000191'],
      ['one with spaces', '999 000 191', '999000191'],
      ['two companies: the VAT number names taxId', '999000209', '999000191'],
    ])

    await fill.up(ctx(mine))
    expect(await all()).toEqual(after)
    expect(await db().collection('auditlogs').countDocuments({ 'actor.name': 'migration 0038-contact-tax-number' })).toBe(5)
  })

  it('0039 removes the old fields and the index, and fills first what the release before wrote since', async () => {
    const { org, mine } = await seed()
    await contacts().createIndex({ orgId: 1, taxId: 1 })
    await fill.up(ctx(mine))
    await contacts().insertOne({ orgId: org._id, type: 'customer', companyName: 'made since', taxId: '999000225', taxIdLower: '999000225' })
    // A person corrected the number since: the old field does not outvote them.
    await contacts().updateOne({ orgId: org._id, companyName: 'the same' }, { $set: { taxNumber: '999000233' } })
    const theirs = await contacts().findOne({ companyName: 'another node\'s' })

    const said: string[] = []
    await drop.up(ctx(mine, m => said.push(m)))
    const after = (await all()).filter(c => String(c.orgId) === String(org._id))
    expect(after.some(c => 'taxId' in c || 'taxIdLower' in c)).toBe(false)
    expect(Object.fromEntries(after.map(c => [c.companyName, c.taxNumber ?? '']))).toEqual({
      ...Object.fromEntries(CASES.map(([name, , want]) => [name, want])), 'the same': '999000233', 'made since': '999000225',
    })
    expect(await contacts().findOne({ companyName: 'another node\'s' })).toEqual(theirs)
    // Two companies, twice; a letter after the number; and the corrected one: each number that goes is said.
    expect(said.filter(l => l.includes('goes')).length).toBe(4)
    const indexes = async () => (await contacts().indexes()).map((i: any) => i.name)
    expect(await indexes()).not.toContain('orgId_1_taxId_1')

    const once = await all()
    await drop.up(ctx(mine))
    expect(await all()).toEqual(once)
    expect((await drop.preview!(ctx(mine)))[0]).toBe('contacts that lose taxId: 0; first filled from it: 0')
  })
})
