import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestContact, createTestOrg } from '../helpers/factories'
import { captureRejection } from '../helpers/capture-rejection'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NodeState, Org, OrgHome } from 'db/models'
import { forgetAllHomes } from 'db/home/home'
import { oldCopyHere, requestOldCopyRemoval } from 'services/biz/move/old-copy-removal.service'

/**
 * An administrator removes an organisation's old copy from a server (FR-20, block B42). The server's
 * half: the request, refused at once by what the server can check itself.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const saved = { role: config.node.role, id: (config.node as any).id }
const SERVER = new mongoose.Types.ObjectId().toHexString()
const ASKER = { id: new mongoose.Types.ObjectId().toHexString(), iid: new mongoose.Types.ObjectId().toHexString(), username: 'ana', firstName: 'Ana', lastName: 'Petrova' }
let n = 0

beforeAll(async () => {
  await setupTestDB()
}, 60_000)

afterAll(async () => {
  await teardownTestDB()
}, 60_000)

beforeEach(() => {
  ;(config.node as any).role = 'master'
  ;(config.node as any).id = SERVER
})

afterEach(async () => {
  ;(config.node as any).role = saved.role
  ;(config.node as any).id = saved.id
  forgetAllHomes()
  await clearCollections()
}, 60_000)

/** The org's home row on this server. */
async function homeRow(orgId: string, home: string, state: string, epoch = 3) {
  await OrgHome.updateOne({ orgId: new mongoose.Types.ObjectId(orgId) }, { $set: { home, state, epoch } }, { upsert: true })
}

/** An org that moved back to lgrai.app at epoch 3 and left its data here: an old copy. */
async function oldCopy(name = 'Old Copy Ltd') {
  // Its data is written as lgrai.app writes an org's data; then this node is the server it left.
  ;(config.node as any).role = 'global'
  let orgId = ''
  try {
    const org = await createTestOrg({ slug: `old-copy-${++n}` } as any)
    orgId = String(org._id)
    await Org.updateOne({ _id: org._id }, { $set: { name } })
    await createTestContact(org._id as any, { companyName: 'Kept Ltd' })
  } finally {
    ;(config.node as any).role = 'master'
  }
  forgetAllHomes()
  await homeRow(orgId, 'global', 'active')
  return orgId
}

const records = () => NodeState.find({ _id: { $regex: '^old-copy:' } }).lean() as Promise<any[]>

async function refused(p: Promise<unknown>) {
  const e: any = await captureRejection(p)
  return { status: e?.statusCode, code: e?.code, message: e?.message }
}

describe('an administrator asks to remove an old copy (requestOldCopyRemoval)', () => {
  it('refuses on lgrai.app as for an organisation that does not exist, and writes nothing', async () => {
    const orgId = await oldCopy()
    ;(config.node as any).role = 'global'
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 404, code: 'not_found' })
    ;(config.node as any).role = 'master'
    expect(await refused(requestOldCopyRemoval('not-an-id', 'Old Copy Ltd', ASKER))).toMatchObject({ status: 404, code: 'not_found' })
    expect(await records()).toEqual([])
  })

  it('refuses lives_here while the organisation lives on this server, and writes nothing', async () => {
    const orgId = await oldCopy()
    await homeRow(orgId, SERVER, 'active', 2)
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toEqual({
      status: 409,
      code: 'lives_here',
      message: 'This organization lives on this server; this action removes only the copy it left when it moved away.',
    })
    expect(await records()).toEqual([])
  })

  it('refuses moving while a move freezes the home row, and writes nothing', async () => {
    const orgId = await oldCopy()
    for (const [home, state] of [[SERVER, 'frozen'], ['global', 'freezing'], ['global', 'hold']]) {
      await homeRow(orgId, home, state)
      expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toEqual({
        status: 409,
        code: 'moving',
        message: 'A move of the organization is under way; nothing was removed.',
      })
    }
    expect(await records()).toEqual([])
  })

  it('refuses nothing_here when this server holds no data of the organisation, and writes nothing', async () => {
    const orgId = new mongoose.Types.ObjectId().toHexString()
    await homeRow(orgId, 'global', 'active')
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 409, code: 'nothing_here' })
    expect(await records()).toEqual([])
  })

  it('refuses name_differs unless the typed name, trimmed and NFC, is exactly the copy\'s name', async () => {
    const orgId = await oldCopy('Café Ltd')
    for (const typed of ['café ltd', 'Cafe Ltd', 'Café Ltd.', '']) {
      expect(await refused(requestOldCopyRemoval(orgId, typed, ASKER))).toMatchObject({ status: 422, code: 'name_differs' })
    }
    expect(await records()).toEqual([])
    const asked = await requestOldCopyRemoval(orgId, '  Café Ltd \n', ASKER)
    expect(asked.typedName).toBe('Café Ltd')
  })

  it('writes the request with who asked, when, and the name typed', async () => {
    const orgId = await oldCopy()
    const before = Date.now()
    const asked = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    const rows = await records()
    expect(rows).toHaveLength(1)
    expect(rows[0]._id).toBe(`old-copy:${orgId}:${asked.requestId}`)
    expect(rows[0]._id.length).toBeLessThanOrEqual(80)
    expect(rows[0].value).toMatchObject({
      orgId,
      requestId: asked.requestId,
      phase: 'requested',
      requestedBy: { userId: ASKER.id, identityId: ASKER.iid, name: 'Ana Petrova', username: 'ana' },
      typedName: 'Old Copy Ltd',
    })
    expect(new Date(rows[0].value.requestedAt).getTime()).toBeGreaterThanOrEqual(before)
    expect(new Date(rows[0].value.requestedAt).getTime()).toBeLessThanOrEqual(Date.now())
    expect(await oldCopyHere(orgId)).toMatchObject({ open: { requestId: asked.requestId, phase: 'requested' }, last: null })
  })

  it('refuses a second request while the first is open, and allows one after a refusal', async () => {
    const orgId = await oldCopy()
    const first = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 409, code: 'already_requested' })
    const key = `old-copy:${orgId}:${first.requestId}`
    await NodeState.updateOne({ _id: key }, { $set: { 'value.phase': 'confirmed' } })
    expect(await refused(requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER))).toMatchObject({ status: 409, code: 'already_requested' })
    expect(await records()).toHaveLength(1)

    await NodeState.updateOne({ _id: key }, { $set: { 'value.phase': 'refused', 'value.refusal': { code: 'cloud_unreachable', message: 'x' } } })
    const second = await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    expect(second.requestId).not.toBe(first.requestId)
    expect(await records()).toHaveLength(2)
    expect(await oldCopyHere(orgId)).toMatchObject({ open: { requestId: second.requestId, phase: 'requested' }, last: { requestId: first.requestId, phase: 'refused' } })
  })

  it('answers nothing on lgrai.app or for an id that is not one', async () => {
    const orgId = await oldCopy()
    await requestOldCopyRemoval(orgId, 'Old Copy Ltd', ASKER)
    expect(await oldCopyHere('not-an-id')).toEqual({ open: null, last: null })
    ;(config.node as any).role = 'global'
    expect(await oldCopyHere(orgId)).toEqual({ open: null, last: null })
  })
})
