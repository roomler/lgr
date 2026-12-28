/**
 * FR-20 B47 (FR-20.126, the design's row 30): the API's answer to the update gate names the desktop app each till
 * registered to this server and not revoked runs (`desktopApps` in the control socket's status), which the
 * supervisor's gate holds a release's fifth line against and `lgr-server update apply` judges, naming the till
 * (`packages/server/src/updates.rs#tills_below`, its tests hold the gate's side). And after a way back it names the
 * steps of the version gone back from (`misread`), which `lgr-server update status` lists.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { config } from 'config'
import { Desktop, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { DESKTOP_APPS_MAX, desktopAppsHere } from 'services/biz/node/desktop-apps'
import { stepsMisread, versionsGoneBackFrom } from 'services/biz/node/misread-steps'
import { mongoose } from 'db/connection'

const NODE = 'node-b47-test'

beforeAll(async () => {
  await setupTestDB()
}, 60_000)
afterAll(async () => {
  ;(config.node as { role: string }).role = 'global'
  ;(config.node as { id?: string }).id = undefined
  forgetAllHomes()
  await teardownTestDB()
}, 60_000)
afterEach(async () => {
  await clearCollections()
  forgetAllHomes()
}, 30_000)

function asMaster() {
  ;(config.node as { role: string }).role = 'master'
  ;(config.node as { id?: string }).id = NODE
  forgetAllHomes()
}

let n = 0
async function till(orgId: unknown, name: string, appVersion: string | undefined, status: 'active' | 'revoked' = 'active') {
  n++
  return Desktop.create({
    orgId,
    name,
    machineId: `m-${n}`,
    installationId: `inst-${n}`,
    publicKey: 'x'.repeat(60),
    keyEpoch: 1,
    status,
    ...(appVersion === undefined ? {} : { appVersion }),
  })
}

describe('the tills the update gate waits for', () => {
  test('a master names the desktop app of each till of an org homed here, oldest first; a revoked one, and another server\'s, are not counted', async () => {
    const here = await createTestOrg()
    const away = await createTestOrg()
    // Written before either org has a home record: a node writes only the orgs homed on it.
    await till(here._id, 'Каса 1', '0.2.1')
    await till(here._id, 'Каса 2', '0.1.9')
    await till(here._id, 'Каса 3', undefined)
    await till(here._id, 'Стара каса', '0.0.1', 'revoked')
    await till(away._id, 'Чужда каса', '0.0.5')
    await OrgHome.create({ orgId: here._id, home: NODE, state: 'active', epoch: 1 })
    await OrgHome.create({ orgId: away._id, home: 'global', state: 'active', epoch: 0 })
    asMaster()

    const apps = await desktopAppsHere()
    // A till that never said its version sorts first: the gate counts it as below any line.
    expect(apps).toEqual([
      { name: 'Каса 3', version: null },
      { name: 'Каса 2', version: '0.1.9' },
      { name: 'Каса 1', version: '0.2.1' },
    ])
  })

  test('a revoked till counts no more, and the list is bounded', async () => {
    const here = await createTestOrg()
    await OrgHome.create({ orgId: here._id, home: NODE, state: 'active', epoch: 1 })
    asMaster()
    const old = await till(here._id, 'Каса 1', '0.1.0')
    expect((await desktopAppsHere()).map(a => a.name)).toEqual(['Каса 1'])
    await Desktop.updateOne({ _id: old._id }, { $set: { status: 'revoked', revokedAt: new Date() } })
    expect(await desktopAppsHere()).toEqual([])

    for (let i = 0; i < DESKTOP_APPS_MAX + 5; i++) await till(here._id, `Каса ${i}`, `0.1.${i}`)
    const apps = await desktopAppsHere()
    expect(apps.length).toBe(DESKTOP_APPS_MAX)
    expect(apps[0]).toEqual({ name: 'Каса 0', version: '0.1.0' })
  })

  test('after a way back the status names the steps the version gone back from applied, and none otherwise', async () => {
    const coll = mongoose.connection.db!.collection<{ _id: string }>('_migrations')
    await coll.insertMany([
      { _id: '0029-old', description: 'confirmed long ago', appVersion: '0.1.15', appliedAt: new Date(1) },
      { _id: '0031-second', description: 'second', appVersion: '0.1.17', appliedAt: new Date(3) },
      { _id: '0030-line-totals', description: 'line totals carry VAT', appVersion: '0.1.17', appliedAt: new Date(2) },
    ] as never[])
    try {
      expect(versionsGoneBackFrom({ LGR_MIGRATIONS_FAILED_VERSIONS: ' 0.1.17, ,0.1.18' })).toEqual(['0.1.17', '0.1.18'])
      expect(versionsGoneBackFrom({})).toEqual([])
      // B47 mend (N4): after a return, the version that runs is named so its own steps are applied again: not misread.
      expect(versionsGoneBackFrom({ LGR_MIGRATIONS_FAILED_VERSIONS: '0.1.17,0.1.18', LGR_SERVER_VERSION: '0.1.17' })).toEqual(['0.1.18'])
      // FR-20.139 (row 16): and one that may have served before a power cut, which did not fail.
      expect(versionsGoneBackFrom({ LGR_MIGRATIONS_FAILED_VERSIONS: '0.1.17', LGR_MIGRATIONS_LEFT_VERSION: '0.1.18' })).toEqual(['0.1.17', '0.1.18'])
      expect(versionsGoneBackFrom({ LGR_MIGRATIONS_LEFT_VERSION: '0.1.18' })).toEqual(['0.1.18'])
      expect(await stepsMisread([])).toEqual([])
      expect(await stepsMisread(['0.1.17'])).toEqual([
        { id: '0030-line-totals', description: 'line totals carry VAT', appVersion: '0.1.17' },
        { id: '0031-second', description: 'second', appVersion: '0.1.17' },
      ])
    } finally {
      await coll.deleteMany({})
    }
  })
})
