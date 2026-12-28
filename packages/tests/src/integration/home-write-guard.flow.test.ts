import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { Glob } from 'bun'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg, createTestContact } from '../helpers/factories'
import { Contact, Org, OrgHome } from 'db/models'
import { forgetAllHomes, HomeElsewhereError } from 'db/home/home'
import { applyRestore } from 'services/biz/backup/backup-restore.service'
import { getNextNumber } from 'services/biz/sequence.service'
import { captureRejection } from '../helpers/capture-rejection'

/**
 * The write guard below the routes (FR-20.4, plan step P0b-2 part 2; AC 56 in part).
 *
 * A Mongoose plugin installed by `tenantPlugin` refuses a write to an org whose home is elsewhere,
 * however it is made — `save`, an update by `_id` alone, `insertMany`, `bulkWrite`, an update that
 * moves documents INTO that org. Raw driver writes are invisible to it, so the few the application
 * makes are listed below, each guarded or exempt with its reason, and a new one fails the scan.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => {
  await clearCollections()
  forgetAllHomes()
})

/** Make `org`'s home a master: what a move to on-prem leaves on global. */
async function awayFromHome(orgId: unknown) {
  await OrgHome.create({ orgId, home: 'node-shop-1', epoch: 1 })
  await Org.updateOne({ _id: orgId }, { $set: { homeEpochHighWater: 1 } }).exec()
  forgetAllHomes()
}

const refused = (e: unknown) => e instanceof HomeElsewhereError

describe('no home records (every org today): every kind of write works', () => {
  it('save, update by _id, insertMany, bulkWrite, delete', async () => {
    const org = await createTestOrg()
    const c = await createTestContact(org._id, { companyName: 'A' })
    await Contact.updateOne({ _id: c._id }, { $set: { companyName: 'B' } }).exec()
    await Contact.insertMany([{ orgId: org._id, type: 'customer', companyName: 'C' }])
    await Contact.bulkWrite([{ updateOne: { filter: { _id: c._id }, update: { $set: { companyName: 'D' } } } }])
    await Contact.deleteOne({ _id: c._id }).exec()
    expect(await Contact.countDocuments({ orgId: org._id })).toBe(1)
  })
})

describe('an org whose home is elsewhere: refused, whoever writes', () => {
  async function world() {
    const away = await createTestOrg()
    const home = await createTestOrg()
    const theirs = await createTestContact(away._id, { companyName: 'Away Co' })
    const ours = await createTestContact(home._id, { companyName: 'Home Co' })
    await awayFromHome(away._id)
    return { away, home, theirs, ours }
  }

  it('creating, or saving a loaded document', async () => {
    const w = await world()
    expect(refused(await captureRejection(Contact.create({ orgId: w.away._id, type: 'customer', companyName: 'X' })))).toBe(true)
    const doc = await Contact.findById(w.theirs._id).exec()
    doc!.companyName = 'changed'
    expect(refused(await captureRejection(doc!.save()))).toBe(true)
  })

  it('an update or delete naming the org', async () => {
    const w = await world()
    expect(refused(await captureRejection(Contact.updateMany({ orgId: w.away._id }, { $set: { companyName: 'x' } }).exec()))).toBe(true)
    expect(refused(await captureRejection(Contact.deleteMany({ orgId: w.away._id }).exec()))).toBe(true)
  })

  it('an update by _id alone: the org is read from the data', async () => {
    const w = await world()
    expect(refused(await captureRejection(Contact.updateOne({ _id: w.theirs._id }, { $set: { companyName: 'x' } }).exec()))).toBe(true)
    expect(refused(await captureRejection(Contact.findOneAndDelete({ _id: w.theirs._id }).exec()))).toBe(true)
  })

  it('moving a document INTO that org', async () => {
    const w = await world()
    const err = await captureRejection(Contact.updateOne({ _id: w.ours._id }, { $set: { orgId: w.away._id } }).exec())
    expect(refused(err)).toBe(true)
    expect(String((await Contact.findById(w.ours._id).lean() as any).orgId)).toBe(String(w.home._id))
  })

  it('insertMany and bulkWrite', async () => {
    const w = await world()
    expect(refused(await captureRejection(Contact.insertMany([{ orgId: w.away._id, type: 'customer', companyName: 'x' }])))).toBe(true)
    const bulk = await captureRejection(Contact.bulkWrite([{ updateOne: { filter: { _id: w.theirs._id }, update: { $set: { companyName: 'x' } } } }]))
    expect(refused(bulk)).toBe(true)
  })

  it('nothing was changed, and the org at home is written as before', async () => {
    const w = await world()
    await captureRejection(Contact.updateMany({}, { $set: { notes: 'touched' } }).exec())
    expect((await Contact.findById(w.theirs._id).lean() as any).companyName).toBe('Away Co')

    await Contact.updateOne({ _id: w.ours._id }, { $set: { companyName: 'Home Co 2' } }).exec()
    await Contact.create({ orgId: w.home._id, type: 'customer', companyName: 'New' })
    expect(await Contact.countDocuments({ orgId: w.home._id })).toBe(2)
  })

  it('a restore is refused before it reads anything', async () => {
    const w = await world()
    const err = await captureRejection(applyRestore(String(w.away._id), { type: 'run', runId: 'x' } as any, { mode: 'replace' } as any))
    expect(refused(err)).toBe(true)
  })
})

describe('a legal number is never drawn on a cached "active"', () => {
  it('frozen after the home was cached: an ordinary write still passes on the cache, a number draw is refused', async () => {
    const org = await createTestOrg()
    const orgId = String(org._id)
    expect(await getNextNumber(orgId, 'INV', 5)).toMatch(/-00001$/) // the home is now cached as active

    // A move freezes the org — and nothing tells this process's cache.
    await OrgHome.create({ orgId, home: 'global', epoch: 0, state: 'frozen' })

    await Contact.create({ orgId, type: 'customer', companyName: 'within the cache window' })
    const err = await captureRejection(getNextNumber(orgId, 'INV', 5))
    expect(refused(err)).toBe(true)
  })
})

/**
 * Raw driver writes in server code, which the plugin cannot see. Each is guarded by an explicit
 * `assertHomeIsHere`, or is not org data. A new one fails the scan until it is listed here.
 */
const RAW_WRITE_SITES: Record<string, { count: number; why: string }> = {
  'services/src/biz/backup/backup-restore.service.ts': {
    count: 3,
    why: 'applyRestore() calls assertHomeIsHere(orgId) first; 1 of the 3 deletes Identity rows (people, not org data)',
  },
  'services/src/biz/backup/restore-insert.ts': {
    count: 2,
    why: 'the rows of a restore and of its way back: only from applyRestore(), after its assertHomeIsHere(orgId)',
  },
  'services/src/biz/personal-data/restore.ts': {
    count: 1,
    why: 'a lost key row brought back as the bundle has it (FR-25 §3.12): only from applyRestore(), after its assertHomeIsHere(orgId)',
  },
  'services/src/biz/login-throttle.service.ts': { count: 1, why: 'login throttles: not org data' },
  'services/src/biz/org-drop/org-drop.service.ts': {
    count: 2,
    why: 'the drop of an org its owner ordered (FR-25 §7): every row under its orgId, then its Org row; dropOrg() goes through planOrgDrop(), whose namedOrg() calls assertHomeIsHere first, and deletes nothing a verified full bundle of the org does not hold',
  },
  'services/src/biz/org-clone/clone.service.ts': {
    count: 3,
    why: 'a test copy of an org (the Org row of a copy: its finish, its conversion, its marker): assertCloneAllowed, convertToTestOrg and markOrgEnvironment call assertHomeIsHere first, and the copy is written only into an org marked dev; the copy itself, and the purge of the books an earlier copy took, are written through a local handle, after assertCloneAllowed',
  },
  'services/src/biz/cash-register/payment-receipt.service.ts': {
    count: 1,
    why: 'a payment\'s receipt recording its payment (FR-23): the same atomic pipeline update as the route\'s; calls assertHomeIsHere first',
  },
  'api/src/invoicing/controllers/invoice.controller.ts': {
    count: 1,
    why: 'the payment record (P0a-4): one atomic pipeline update; calls assertHomeIsHere(orgId) first',
  },
  'services/src/biz/replication/capture.ts': {
    count: 14,
    why: 'the capture\'s own node-local state (repl_journal, repl_orgs, repl_engine, FR-20.61): never org data',
  },
  'services/src/biz/replication/pages.ts': {
    count: 5,
    why: 'node-local: node_instance, the master\'s own chain records (repl_orgs.pages: the page built, and the anchor kept), rejournal\'s journal rows',
  },
  'services/src/biz/home/home-hold.service.ts': {
    count: 2,
    why: 'a sys-admin settling an org\'s home hold (FR-20.3, P3-8d): Org.homeEpochHighWater, a field global owns, made to agree with the record released or adopted, while the org is on hold and its data is written nowhere here',
  },
  'services/src/biz/home/series-lock.service.ts': {
    count: 1,
    why: 'node-local: the went-back record on the org\'s journal row (repl_orgs.wentBack, FR-20.51), set once',
  },
  'services/src/biz/move/move-worker.service.ts': {
    count: 3,
    why: 'node-local: a re-seed (FR-20.71) clears the org\'s page chain when it freezes the org, and its went-back record when done; an org that arrives by a move clears an earlier tenure\'s went-back record (repl_orgs)',
  },
  'services/src/biz/move/take-over.service.ts': {
    count: 3,
    why: 'node-local: a take-over (FR-20.80, B31) clears the org\'s page chain when it freezes the copy a move back left (repl_orgs), and after its licence removes this server\'s own desktop enrollment keys and codes of the org with that copy, while the org is frozen',
  },
  'services/src/biz/move/old-copy-removal.service.ts': {
    count: 4,
    why: 'node-local: the removal of an old copy on a server (FR-20.80, B42), past its licence and only while the home row here carries the removal\'s own fence: this server\'s own desktop enrollment keys, codes and key uses of the org go, raw because the row is frozen and the write guard refuses its writes, and the org\'s page chain is emptied (repl_orgs); the fence and its lifting are conditional writes on the home row of the org on this server, through the handle the service keeps of the home rows',
  },
  'services/src/biz/move/reseed.service.ts': {
    count: 1,
    why: 'the re-seed\'s flip (FR-20.71), in its transaction: the mirror_state row whose chain it ends',
  },
  'services/src/biz/replication/reconcile.ts': {
    count: 5,
    why: 'the reconcile on global (FR-20.70): the mirror_state row that follows it (where the master stood, and when the copy got there), and the ask of an administrator and its start (B32)',
  },
  'services/src/biz/replication/dead-letters.ts': {
    count: 3,
    why: 'global\'s node state (FR-20.65, P3-2c): the mirror\'s set-aside documents, recorded and resolved in the apply\'s transaction, and re-asked for',
  },
  'services/src/biz/replication/apply.ts': {
    count: 7,
    why: 'THE mirror applier on global (FR-20.65): one is mirror_blobs, global\'s node state (B32): a file a page names is on its way out no more, in the page\'s transaction; writes a master-homed org\'s documents past the home guard by design, only after the isolation checks (FR-20.66); one is mirror_state (a refusal from a sender registered for the org; P3-7f took out the reconcile_required write); one is the sender\'s own registry row (`nodes`, global\'s node state, no org\'s data), which counts a refusal from a sender that is not (#1262); two are bornMembership (FR-20.42, B29): global\'s copy of a membership the org\'s server acknowledged it made for a person who joined, $setOnInsert only from global\'s own rows, and the operator code that acknowledgement names, on that copy only while it has none; one is linkHeld (B40): the copy of a membership its server made before B29, naming no person, linked to the person of a join whose invitation named that membership (`existingMember`), only while it names none; one is the person on a copy a page newly links (B40, `membership`): global\'s own person\'s address and names, set on that one membership copy in the page\'s transaction, only when the page brings a link the copy did not hold and a join global recorded sanctions it, the address only when no other membership of the org has it',
  },
  'services/src/biz/cash-register/copy-org.ts': {
    count: 3,
    why: 'FR-21.21 the copy of an org\'s POS rows (migration 0008 and a restore): the copies, their movement links and the cash sales\' origin; copyPosRows and backfillCashSaleOrigin call assertHomeIsHere(orgId) first',
  },
  'services/src/biz/move/move-back.service.ts': {
    count: 2,
    why: 'the move back\'s flip (FR-20.80 steps 4–6), in its transaction while the org is still homed on its master: Org.homeEpochHighWater (a field global owns) and the mirror_state row the flip ends',
  },
  'services/src/biz/move/fenced-import.service.ts': {
    count: 7,
    why: 'the audited import of a fenced export (FR-20.84) into an org homed HERE (its POST is home-gated, its tick runs on global): the site\'s documents inserted type-exact with their own ids past every hook (Прил. 42: unchanged), the register sale\'s link to the stock movement booked here, and the rollback of a document whose booking failed (its own, by importedFrom)',
  },
  'services/src/biz/move/move-bundle.ts': {
    count: 4,
    why: 'the move\'s import on a master (FR-20.79): only into an EMPTY org the master froze for the move, type-exact past every hook; the documents and the people (insertMany), a held person\'s tokenVersion only ever up, and an aborted import\'s own documents, and by the same delete the documents of an old copy that a server removes on record (FR-20.80)',
  },
  'services/src/biz/move/move.service.ts': {
    count: 4,
    why: 'global\'s own records while the org is frozen, which the write guard would refuse like its data: the desktop enrollment codes and keys a move revokes (FR-20.79 step 2), and in the flip\'s transaction (step 5) Org.homeEpochHighWater (a field global owns) and mirror_state',
  },
}

describe('raw write sites are listed', () => {
  it('every raw driver write in server code is on the list, and the list is current', async () => {
    const root = join(import.meta.dir, '..', '..', '..')
    const dirs = ['services/src', 'fiscal/src', 'reporting/src', 'api/src']
    // A type argument (`.collection<any>(…)`) must not hide one.
    const raw = /\.collection(?:<[^>()]*>)?(?:\([^)]*\))?\.(?:insert\w*|update\w*|delete\w*|replace\w*|findOneAnd\w*|bulkWrite)\(/g
    const found: Record<string, number> = {}
    for (const dir of dirs) {
      if (!existsSync(join(root, dir))) continue
      for await (const f of new Glob('**/*.ts').scan({ cwd: join(root, dir) })) {
        const n = ((await Bun.file(join(root, dir, f)).text()).match(raw) ?? []).length
        if (n) found[`${dir}/${f}`.replace(/\\/g, '/')] = n
      }
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(RAW_WRITE_SITES).map(([k, v]) => [k, v.count])))
  })

  it('the restore guard is really there', async () => {
    const src = await Bun.file(join(import.meta.dir, '..', '..', '..', 'services/src/biz/backup/backup-restore.service.ts')).text()
    expect(src).toContain('await assertHomeIsHere(orgId)')
  })
})
