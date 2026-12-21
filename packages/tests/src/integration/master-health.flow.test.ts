import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestUser } from '../helpers/factories'
import { config } from 'config'
import { BackupRun, Identity, OrgHome, Outbox, Role, User } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { masterHealth } from 'services/biz/node/master-health'

/**
 * FR-20.98–20.101 (plan step P3-8): what a master's health frame says of its orgs, beside the
 * machine: the newest backup of an org written here, the orgs it is fenced for, and what waits to go
 * to the internet. Read by the supervisor through the control socket, once a minute.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const NODE = 'master-healthtest0000000'
/** The language and zone `createTestOrg` gave an org, as the account says them. */
const localeAndZone = (org: any) => ({
  ...(org.settings?.locale ? { locale: org.settings.locale } : {}),
  ...(org.settings?.timezone ? { timezone: org.settings.timezone } : {}),
})
const saved = { role: config.node.role, id: (config.node as any).id }

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  await clearCollections()
}, 60_000)

describe('a master\'s account of its orgs (P3-8)', () => {
  it('the newest completed backup of an org written here, the fenced ones, and the outbox', async () => {
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = NODE
    const here = await createTestOrg({ slug: 'mh-here' } as any)
    const fenced = await createTestOrg({ slug: 'mh-fenced' } as any)
    const elsewhere = await createTestOrg({ slug: 'mh-elsewhere' } as any)
    await OrgHome.collection.insertMany([
      { orgId: here._id, home: NODE, epoch: 1, state: 'active', since: new Date() },
      { orgId: fenced._id, home: NODE, epoch: 1, state: 'fenced', since: new Date() },
      { orgId: elsewhere._id, home: 'global', epoch: 2, state: 'active', since: new Date() },
    ] as any[])
    // Nothing backed up yet, nothing queued. #1445: the org homed here (no admin linked to an identity), never the
    // fenced one (its home is lgrai.app now) nor the one elsewhere.
    expect(await masterHealth()).toEqual({ lastBackupAt: null, fenced: 1, outboxQueued: 0, orgAdmins: [{ orgId: String(here._id), identityIds: [], name: here.name, ...localeAndZone(here) }] })
    const older = new Date('2026-10-25T02:00:00Z')
    const newer = new Date('2026-10-26T02:00:00Z')
    await BackupRun.collection.insertMany([
      { orgId: here._id, kind: 'full', date: '2026-10-25', status: 'completed', completedAt: older },
      { orgId: here._id, kind: 'full', date: '2026-10-26', status: 'completed', completedAt: newer },
      // A run that failed, and another org's newer one: neither counts.
      { orgId: here._id, kind: 'full', date: '2026-10-27', status: 'failed' },
      { orgId: elsewhere._id, kind: 'full', date: '2026-10-27', status: 'completed', completedAt: new Date('2026-10-27T02:00:00Z') },
    ] as any[])
    await Outbox.collection.insertMany([
      { _id: 'm1', orgId: here._id, kind: 'mail', payload: {}, state: 'queued', nextAt: new Date() },
      { _id: 'm2', orgId: here._id, kind: 'mail', payload: {}, state: 'sending', nextAt: new Date() },
      { _id: 'm3', orgId: here._id, kind: 'mail', payload: {}, state: 'sent', nextAt: new Date() },
    ] as any[])
    expect(await masterHealth()).toMatchObject({ lastBackupAt: newer.toISOString(), fenced: 1, outboxQueued: 2 })
  })

  it('#1445: the identity ids of each homed org\'s active Administrators, and its name, language and zone; nothing else of a person', async () => {
    // The people are made first (an org with no home row is global's, which a master does not write), then homed.
    const here = await createTestOrg({ slug: 'mh-admins', name: 'Магазин ООД', settings: { locale: 'bg', timezone: 'Europe/Sofia' } } as any)
    const other = await createTestOrg({ slug: 'mh-admins-2', name: 'Laden GmbH', settings: { locale: 'de', timezone: 'Europe/Berlin' } } as any)
    const elsewhere = await createTestOrg({ slug: 'mh-admins-away' } as any)
    /** A person of `org` with an identity of lgrai.app, by role. */
    const person = async (org: any, role: string, email: string, extra: Record<string, unknown> = {}) => {
      const identity = await Identity.create({ email, firstName: 'Ann', lastName: 'Secretname' })
      const u = await createTestUser(org._id, { role, email, firstName: 'Ann', lastName: 'Secretname', ...extra } as any)
      await User.updateOne({ _id: u._id }, { $set: { identityId: identity._id } })
      return String(identity._id)
    }
    const owner = await person(here, 'admin', 'owner@mh.test')
    const second = await person(here, 'admin', 'second@mh.test')
    await person(here, 'manager', 'manager@mh.test')
    await person(here, 'admin', 'gone@mh.test', { isActive: false })
    // An admin of here with no identity (not linked to lgrai.app): lgrai.app could not reach them, so not listed.
    await createTestUser(here._id as any, { role: 'admin', email: 'local@mh.test' } as any)
    const berlin = await person(other, 'admin', 'chef@mh.test')
    await person(elsewhere, 'admin', 'away@mh.test')
    await OrgHome.collection.insertMany([
      { orgId: here._id, home: NODE, epoch: 1, state: 'active', since: new Date() },
      { orgId: other._id, home: NODE, epoch: 1, state: 'active', since: new Date() },
      { orgId: elsewhere._id, home: 'global', epoch: 2, state: 'active', since: new Date() },
    ] as any[])
    forgetAllHomes()
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = NODE

    const orgAdmins = (await masterHealth())!.orgAdmins!
    expect(orgAdmins).toEqual([
      { orgId: String(here._id), identityIds: [owner, second].sort(), name: 'Магазин ООД', locale: 'bg', timezone: 'Europe/Sofia' },
      { orgId: String(other._id), identityIds: [berlin], name: 'Laden GmbH', locale: 'de', timezone: 'Europe/Berlin' },
    ].sort((a, b) => a.orgId.localeCompare(b.orgId)))
    // ⚠ Identity ids only of the people: no address, no name, no user id crosses.
    const said = JSON.stringify(orgAdmins)
    for (const word of ['@', 'Ann', 'Secretname', 'email', 'firstName']) expect(said.includes(word)).toBe(false)
    for (const e of orgAdmins) for (const id of e.identityIds) expect(id).toMatch(/^[0-9a-f]{24}$/)
    // Past 50 admins an org, the first 50 by id.
    for (let i = 0; i < 52; i++) await person(other, 'admin', `many-${i}@mh.test`)
    const capped = (await masterHealth())!.orgAdmins!.find(o => o.orgId === String(other._id))!
    expect(capped.identityIds.length).toBe(50)
  }, 60_000)

  it('#1456 mend 1: the admins fail alone: the backup, fencing and outbox figures still go, and the frame has no list (global keeps the last)', async () => {
    ;(config.node as any).role = 'master'
    ;(config.node as any).id = NODE
    const here = await createTestOrg({ slug: 'mh-alone' } as any)
    const fenced = await createTestOrg({ slug: 'mh-alone-fenced' } as any)
    await OrgHome.collection.insertMany([
      { orgId: here._id, home: NODE, epoch: 1, state: 'active', since: new Date() },
      { orgId: fenced._id, home: NODE, epoch: 1, state: 'fenced', since: new Date() },
    ] as any[])
    const at = new Date('2026-12-20T02:00:00Z')
    await BackupRun.collection.insertOne({ orgId: here._id, status: 'completed', completedAt: at, startedAt: at } as any)
    await Outbox.collection.insertOne({ _id: 'q1', orgId: here._id, kind: 'mail', payload: {}, state: 'queued', nextAt: new Date() } as any)
    forgetAllHomes()
    // The roles cannot be read this time (the database refused the query).
    const realFind = Role.find
    ;(Role as any).find = () => { throw new Error('roles unreadable') }
    try {
      const h = await masterHealth()
      expect(h).toEqual({ lastBackupAt: at.toISOString(), fenced: 1, outboxQueued: 1 })
      expect(h && 'orgAdmins' in h).toBe(false)
    } finally {
      ;(Role as any).find = realFind
    }
    // Readable again: the list is back.
    expect((await masterHealth())!.orgAdmins).toEqual([expect.objectContaining({ orgId: String(here._id), identityIds: [] })])
  })

  it('on lgrai.app, nothing: it is not a master', async () => {
    ;(config.node as any).role = 'global'
    expect(await masterHealth()).toBeNull()
  })
})
