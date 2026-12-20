import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { bulgarianOrgsKeepSofiaTime, isBulgarianEik, isBulgarianOrg } from 'migrations/migrations/0033-bulgarian-orgs-keep-sofia-time'

/**
 * 0033 — a Bulgarian org on the old default zone keeps Bulgarian time (#1402). An org whose zone is Europe/Berlin (the
 * model's default until this release) and which is Bulgarian by what it stores moves to Europe/Sofia, with an audit row
 * that says how to undo it. An org that is not Bulgarian, one whose zone a person set (an audit row whose changes name
 * `timezone` or `settings.timezone`), one in another zone and one outside the node's `orgFilter` are left alone, and a
 * second run is a no-op. A save of the settings page names no field and never sends the zone: it moves all the same.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const zoneOf = async (id: unknown) => ((await db().collection('orgs').findOne({ _id: id as any })) as any).settings.timezone

/** A 9-digit EIK whose check digit holds: 2·1 + 0·2 + 4·3 + 1·4 + 2·5 + 3·6 + 4·7 + 5·8 = 114, and 114 mod 11 = 4. */
const EIK = '204123454'

async function org(zone: string, fields: Record<string, unknown> = {}) {
  const o = await createTestOrg()
  await db().collection('orgs').updateOne({ _id: o._id as any }, { $unset: { taxNumber: 1, vatNumber: 1 } })
  await db().collection('orgs').updateOne({ _id: o._id as any }, { $set: { 'settings.timezone': zone, addresses: [], ...fields } })
  return o._id
}

async function seed() {
  return {
    byCountry: await org('Europe/Berlin', { addresses: [{ street: 'бул. Витоша 1', city: 'София', postalCode: '1000', country: 'България' }] }),
    byCode: await org('Europe/Berlin', { addresses: [{ street: 'x', city: 'Sofia', postalCode: '1000', country: 'BG' }] }),
    byEik: await org('Europe/Berlin', { taxNumber: EIK }),
    byVat: await org('Europe/Berlin', { vatNumber: 'BG123456789' }),
    byAddress: await org('Europe/Berlin', { addresses: [{ street: 'ул. Шипка 3', city: 'Пловдив', postalCode: '4000' }] }),
    german: await org('Europe/Berlin', { addresses: [{ street: 'Hauptstr. 1', city: 'Berlin', postalCode: '10115', country: 'DE' }], vatNumber: 'BG123456789' }),
    plain: await org('Europe/Berlin'),
    setByPerson: await org('Europe/Berlin', { vatNumber: 'BG123456789' }),
    setByPersonAsTimezone: await org('Europe/Berlin', { vatNumber: 'BG123456789' }),
    savedSettings: await org('Europe/Berlin', { vatNumber: 'BG123456789' }),
    newYork: await org('America/New_York', { vatNumber: 'BG123456789' }),
  }
}

describe('0033-bulgarian-orgs-keep-sofia-time', () => {
  it('tells a Bulgarian org by its country, its EIK, its VAT number or its address', () => {
    expect(isBulgarianEik(EIK)).toBe(true)
    expect(isBulgarianEik('204123455')).toBe(false)
    expect(isBulgarianEik('12345')).toBe(false)
    expect(isBulgarianOrg({ addresses: [{ country: 'Bulgaria' }] })).toBe(true)
    expect(isBulgarianOrg({ addresses: [{ country: 'DE' }], vatNumber: 'BG123456789' })).toBe(false)
    expect(isBulgarianOrg({ vatNumber: 'BG 123456789' })).toBe(true)
    expect(isBulgarianOrg({ addresses: [{ city: 'Варна', postalCode: '9000' }] })).toBe(true)
    expect(isBulgarianOrg({ addresses: [{ city: 'Berlin', postalCode: '10115' }] })).toBe(false)
    expect(isBulgarianOrg({})).toBe(false)
  })

  it('moves the Bulgarian Berlin orgs to Sofia, records each move, and leaves every other org alone', async () => {
    const s = await seed()
    // A person set the zone of these two: a row whose changes name it, as `settings.timezone` or `timezone`.
    const row = (orgId: unknown, changes?: unknown[]) => ({
      orgId, userId: orgId, action: 'update', module: 'admin', entityType: 'organization', entityId: orgId, timestamp: new Date(), ...(changes ? { changes } : {}),
    })
    await db().collection('auditlogs').insertMany([
      row(s.setByPerson, [{ field: 'settings.timezone', oldValue: 'Europe/Sofia', newValue: 'Europe/Berlin' }]),
      row(s.setByPersonAsTimezone, [{ field: 'name', oldValue: 'a', newValue: 'b' }, { field: 'timezone', oldValue: 'Europe/Sofia', newValue: 'Europe/Berlin' }]),
      // A save of the settings page: its row names no field, and the page never sends a zone. It says nothing of the zone.
      row(s.savedSettings),
      // Another field changed by a person: nothing of the zone either.
      row(s.savedSettings, [{ field: 'name', oldValue: 'a', newValue: 'b' }]),
    ])

    const preview = await bulgarianOrgsKeepSofiaTime.preview!(ctx())
    expect(preview).toHaveLength(6)
    const logged: string[] = []
    await bulgarianOrgsKeepSofiaTime.up(ctx({}, m => logged.push(m)))

    for (const id of [s.byCountry, s.byCode, s.byEik, s.byVat, s.byAddress, s.savedSettings]) expect(await zoneOf(id)).toBe('Europe/Sofia')
    for (const id of [s.german, s.plain, s.setByPerson, s.setByPersonAsTimezone]) expect(await zoneOf(id)).toBe('Europe/Berlin')
    expect(await zoneOf(s.newYork)).toBe('America/New_York')
    expect(logged.at(-1)).toBe('orgs moved from Europe/Berlin to Europe/Sofia: 6 of 6')

    // Each move is in the audit log, by the system, with what it was: enough to undo it.
    const rows = await db().collection('auditlogs').find({ 'actor.kind': 'system' }).toArray()
    expect(rows.map(r => String(r.orgId)).sort()).toEqual([s.byCountry, s.byCode, s.byEik, s.byVat, s.byAddress, s.savedSettings].map(String).sort())
    expect(rows[0].changes).toEqual([{ field: 'settings.timezone', oldValue: 'Europe/Berlin', newValue: 'Europe/Sofia' }])

    // A second run finds nothing.
    expect(await bulgarianOrgsKeepSofiaTime.preview!(ctx())).toEqual(['nothing to change'])
    const again: string[] = []
    await bulgarianOrgsKeepSofiaTime.up(ctx({}, m => again.push(m)))
    expect(again).toEqual(['orgs moved from Europe/Berlin to Europe/Sofia: 0 of 0'])
  })

  it("an org outside the node's orgFilter is left alone", async () => {
    const s = await seed()
    await bulgarianOrgsKeepSofiaTime.up(ctx({ orgId: s.byVat }))
    expect(await zoneOf(s.byVat)).toBe('Europe/Sofia')
    expect(await zoneOf(s.byCountry)).toBe('Europe/Berlin')
  })
})
