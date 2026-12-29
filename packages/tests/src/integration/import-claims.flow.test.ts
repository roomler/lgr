import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { readFileSync } from 'node:fs'
import { reconcileMarker, reconcileNote } from 'config/movement-notes'
import { mongoose } from 'db/connection'
import { DocFile, File, Org, StockLevel, StockMovement } from 'db/models'
import { deleteDocFiles } from 'services/biz/files/doc-delete.service'
import { DOC_CLAIM_MS, releaseDocClaims, withDocClaim } from 'services/biz/files/doc-claim'
import { analyzeDocFile, commitDocFile, commitDocFilesBatch } from 'services/biz/files/doc-pipeline.service'
import { storeDocument } from 'services/biz/files/doc-store.service'
import { resolveStored } from 'services/biz/files/stored-path'
import { reconcileDocFile } from 'services/biz/files/doc-reconcile.service'
import { eventBus } from 'services/events/event-bus'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { gracefulStop, resetGracefulStopForTests } from '../../../api/src/front/graceful-stop'
import { captureRejection } from '../helpers/capture-rejection'
import { useTempUploadDir } from '../helpers/upload-path'
import { booked, modelReads, moved, shop, stored, version, type FileLine, type Shop } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'

/**
 * #1602: a document of Files while somebody has it in hand (`doc-claim.ts`), and what happens to its bookings meanwhile: a
 * claim that lapsed, a server that stops, a movement reverted or confirmed by hand between the reading and the booking.
 */
let stopModel: () => void
const undo: Array<() => void> = []
beforeAll(async () => { await setupTestDB(); stopModel = modelReads() }, 60_000)
afterAll(async () => { stopModel(); await teardownTestDB() })
afterEach(async () => { undo.splice(0).forEach(f => f()); setSystemTime(); resetGracefulStopForTests(); await clearCollections() })

const B = 'ТЕСТ БОЛТ', NUMBER = '3000702001'
const start = async (avgCost?: number) => { const s = await shop({ books: true }); await s.article(B, avgCost ?? 0.4); return s }
const reconcile = (s: Shop, id: string, opts: Record<string, unknown> = {}) => reconcileDocFile(s.orgId, s.uid, id, { execute: true, ...opts })
const remove = (s: Shop, id: string, opts: Record<string, unknown> = {}) => deleteDocFiles(s.orgId, s.uid, [id], { rollback: true, execute: true, ...opts })
const state = async (s: Shop) => [await s.level(B), await s.inventory()]
const live = (s: Shop) => StockMovement.find({ orgId: s.orgId, status: 'completed' }).sort({ _id: 1 }).lean() as Promise<any[]>
const row = (id: string) => DocFile.findById(id).lean() as Promise<any>
const v2 = async (s: Shop, second: FileLine[] = [[B, 10, 3]]) => { const id = await booked(s, [[B, 10, 2]]); await version(id, 2, second); return id }
const V1 = [[20, 1.2], 20], V2 = [[20, 1.7], 30], NONE = [[10, 0.4], 0]

/** `act`, once: just before a document is claimed. */
function beforeClaim(act: () => Promise<unknown>) {
  const real = DocFile.findOneAndUpdate
  const back = () => { (DocFile as any).findOneAndUpdate = real }
  undo.push(back)
  ;(DocFile as any).findOneAndUpdate = (...a: any[]) => ({ exec: async () => { back(); await act(); return (DocFile as any).findOneAndUpdate(...a).exec() } })
}
/** `act`, once: when all is read and the transaction that books has not begun. */
function beforeBooking(act: () => Promise<unknown>) {
  const real = mongoose.startSession
  const back = () => { (mongoose as any).startSession = real }
  undo.push(back)
  ;(mongoose as any).startSession = async (...a: any[]) => { back(); await act(); return (real as any).apply(mongoose, a) }
}
const answered = (events: string[]) => { undo.push(eventBus.on('stock.movement.confirmed', (p: any) => { events.push(p.movementId) })) }

describe('a claim that did not hold until the booking', () => {
  const lapse = async () => { setSystemTime(new Date(Date.now() + DOC_CLAIM_MS + 1000)) }
  const LATE = /^3000702001: this took longer than a document is held for one person — nothing was booked$/

  it('a reconcile books nothing once it has lapsed, also where nobody took it since', async () => {
    const s = await start(), id = await v2(s)
    beforeBooking(lapse)
    expect((await captureRejection(reconcile(s, id)) as Error).message).toMatch(LATE)
    setSystemTime()
    expect([await state(s), (await row(id)).committedVersion]).toEqual([V1, 1])
    expect([(await reconcile(s, id)).verified, await state(s)]).toEqual([true, V2])
  })

  it('nor one of a version that books nothing: the document stays as it was', async () => {
    const s = await start(), id = await v2(s, [[B, 10, 2]])
    beforeBooking(lapse)
    expect((await captureRejection(reconcile(s, id)) as Error).message).toMatch(LATE)
    expect((await row(id)).committedVersion).toBe(1)
  })

  it('somebody else took it: nothing is booked, and theirs is not let go', async () => {
    const s = await start(), id = await v2(s), theirs = new Date(Date.now() + 2 * DOC_CLAIM_MS)
    beforeBooking(() => DocFile.updateOne({ _id: id }, { $set: { claimedUntil: theirs } }))
    expect((await captureRejection(reconcile(s, id)) as Error).message).toMatch(LATE)
    expect([await state(s), (await row(id)).claimedUntil]).toEqual([V1, theirs])
  })

  it('a removal: nothing goes back, the document stays, and it is said', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]])
    beforeBooking(lapse)
    const gone = await remove(s, id)
    setSystemTime()
    expect([gone.deleted, gone.reversals, gone.warnings!.length, await state(s), !!await row(id)]).toEqual([[], [], 1, V1, true])
    expect(gone.warnings![0]).toMatch(LATE)
    expect([(await remove(s, id)).deleted, await state(s)]).toEqual([[NUMBER], NONE])
  })
})

describe('a document that is removed while its goods are given back, which takes its time (#1812)', () => {
  const paper = (name: string, text: string) => ({ name, type: 'application/pdf', size: text.length, arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer })
  const text = (path: string) => readFileSync(resolveStored(path), 'utf8')
  /** Booked, and its paper stored. */
  async function withPaper() {
    undo.push(useTempUploadDir())
    const s = await start(), id = await booked(s, [[B, 10, 2]])
    const kept = await storeDocument(s.orgId, s.uid, paper('scan.pdf', 'the one'), { docDate: '2026-08-27' })
    const { currentPath, currentChecksum, fileId, originalName } = kept.docFile
    await DocFile.deleteOne({ _id: kept.docFile._id })
    await DocFile.updateOne({ _id: id }, { $set: { currentPath, currentChecksum, fileId, originalName, committedChecksum: currentChecksum } })
    return { s, id, upload: async () => text((await File.findById(fileId).lean())!.storagePath) }
  }

  it('another paper of its name comes meanwhile: it opens its own, and the removed one is in the trash', async () => {
    const { s, id, upload } = await withPaper()
    let other: any
    beforeBooking(async () => { other = (await storeDocument(s.orgId, s.uid, paper('scan.pdf', 'another'), { docDate: '2026-08-27' })).docFile })
    const gone = await remove(s, id)
    expect([gone.deleted, gone.warnings, await state(s), await row(id)]).toEqual([[NUMBER], [], NONE, null])
    expect([text((await row(String(other._id))).currentPath), await upload()]).toEqual(['another', 'the one'])
  })

  it('a newer version of it comes meanwhile: the goods are back once, and the newer one stays, not booked', async () => {
    const { s, id } = await withPaper()
    beforeBooking(() => version(id, 2, [[B, 10, 3]]))
    const gone = await remove(s, id)
    expect([gone.warnings!.map(w => warningKey(w)?.key), await state(s)]).toEqual([['documentNewer'], NONE])
    expect(await row(id)).toMatchObject({ version: 2, currentChecksum: 'c-2', status: 'uploaded' })
    expect((await row(id)).committedIds).toBeUndefined()
    // Removed in its turn: nothing goes back twice.
    expect([(await remove(s, id)).deleted, await state(s)]).toEqual([[NUMBER], NONE])
  })
})

describe('a document in somebody’s hand', () => {
  it('says until when, on the shop’s clock, with the day where it is another; a batch says that it is busy', async () => {
    const s = await start(), id = await v2(s)
    const until = new Date('2026-12-24T22:03:00Z')
    setSystemTime(new Date('2026-12-24T21:55:00Z'))
    await DocFile.updateOne({ _id: id }, { $set: { claimedUntil: until } })
    await Org.updateOne({ _id: s.org._id }, { $set: { 'settings.timezone': 'Europe/Sofia' } })
    const said = async () => (await captureRejection(reconcile(s, id)) as Error).message
    // 23:55 in Sofia, the next day by the time it ends; 16:55 in New York.
    expect(await said()).toBe(`${NUMBER} is being booked, reconciled or removed right now — it is free again when that is done, by 25.12. 00:03 at the latest`)
    await Org.updateOne({ _id: s.org._id }, { $set: { 'settings.timezone': 'America/New_York' } })
    expect(await said()).toMatch(/, by 17:03 at the latest$/)
    expect((await remove(s, id)).warnings).toEqual([await said()])
    expect((await commitDocFilesBatch(s.orgId, s.uid, [id])).map((r: any) => [r.ok, r.code, r.error])).toEqual([[false, 'document_busy', await said()]])
    expect((await commitDocFile(s.orgId, s.uid, id) as any).code).toBe('document_busy')
  })

  it('let go between the claim and the reading of whose it is: it is taken', async () => {
    const s = await start(), id = await v2(s)
    await DocFile.updateOne({ _id: id }, { $set: { claimedUntil: new Date(Date.now() + 60_000) } })
    const real = DocFile.findOne
    undo.push(() => { (DocFile as any).findOne = real })
    ;(DocFile as any).findOne = (...a: any[]) => {
      (DocFile as any).findOne = real
      return { select: () => ({ lean: async () => { await DocFile.updateOne({ _id: id }, { $unset: { claimedUntil: 1 } }); return (real as any).apply(DocFile, a).select('docNumber claimedUntil').lean() } }) }
    }
    expect((await reconcile(s, id)).verified).toBe(true)
  })

  it('the server stops: it is free at once for the next one, and the work that was left books nothing', async () => {
    const s = await start(), id = await v2(s), done: string[] = []
    beforeBooking(async () => {
      await gracefulStop('test', { server: { pendingRequests: 0, stop: () => {} }, waitMs: 0, closeControl: () => {}, stopCapture: async () => {}, disconnect: async () => { done.push(String((await row(id)).claimedUntil)) }, exit: () => {} } as any)
    })
    expect((await captureRejection(reconcile(s, id)) as Error).message).toMatch(/nothing was booked/)
    expect([done, await state(s)]).toEqual([['undefined'], V1])
    expect([(await reconcile(s, id)).verified, await state(s)]).toEqual([true, V2])
  })

  it('a stop lets go of what this server holds, and of nothing else', async () => {
    const s = await start(), id = await v2(s), other = await stored(s, [[B, 1, 2]], '3000702009'), theirs = new Date(Date.now() + 60_000)
    await DocFile.updateOne({ _id: other }, { $set: { claimedUntil: theirs } })
    await withDocClaim(s.orgId, id, async (_doc, claim) => {
      await claim.hold(); await claim.hold()
      expect((await row(id)).claimedUntil).toBeInstanceOf(Date)
      await releaseDocClaims()
      expect([(await row(id)).claimedUntil, (await row(other)).claimedUntil]).toEqual([undefined, theirs])
    })
  })
})

describe('what happens to the bookings between the reading and the booking', () => {
  it('a sale after the comparison: the new version lands on the stock as it is then', async () => {
    const s = await start(), id = await v2(s, [[B, 14, 2]])
    beforeBooking(() => moved(s, B, 3))
    const r = await reconcile(s, id)
    expect([r.verified, (await s.level(B))[0]]).toEqual([true, 21])
  })

  it('stock that did not land where it should is said, and not verified', async () => {
    const s = await start(), id = await v2(s, [[B, 14, 2]])
    const real = StockLevel.find
    let reads = 0
    undo.push(() => { (StockLevel as any).find = real })
    // The levels are read in the transaction before the booking and after it: the second time somebody's hand is in them.
    ;(StockLevel as any).find = (...a: any[]) => {
      const q = (real as any).apply(StockLevel, a)
      if (!a[2]?.session || ++reads !== 2) return q
      return { lean: async () => (await q.lean()).map((l: any) => ({ ...l, quantity: l.quantity + 1 })) }
    }
    const r = await reconcile(s, id)
    expect([reads >= 2, r.verified, r.warnings![0]]).toEqual([true, false, `${B}: got 25, want 24`])
  })

  it('what a reconcile booked is the document’s own, and the shop hears of every movement once', async () => {
    const s = await start(), id = await v2(s), events: string[] = []
    answered(events)
    await reconcile(s, id)
    const [first, ...since] = (await live(s)).map(m => String(m._id))
    expect(since).toHaveLength(2)
    expect([(await row(id)).committedIds.map(String).sort(), [...events].sort()]).toEqual([[first, ...since].sort(), [...since].sort()])
    events.length = 0
    await remove(s, id)
    expect(events.sort()).toEqual((await live(s)).slice(3).map(m => String(m._id)).sort())
    expect(events).toHaveLength(3)
  })

  it('a removal takes back what is booked once it has the document, not what was before', async () => {
    const s = await start(), id = await v2(s)
    beforeClaim(() => reconcile(s, id))
    expect([(await remove(s, id)).reversals!.length, await state(s)]).toEqual([3, NONE])
  })

  it('a movement reverted by hand a moment before a removal takes it back: nothing is, and that is said', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]]), [m] = await live(s)
    beforeBooking(() => StockMovement.updateOne({ _id: m._id }, { $set: { reversedBy: new mongoose.Types.ObjectId() } }))
    const gone = await remove(s, id)
    expect([gone.deleted, gone.warnings, await s.level(B)]).toEqual([[], [`${NUMBER}: ${m.movementNumber} was reverted a moment ago`], [20, 1.2]])
  })

  it('goods sold without a pause until the driver gives up: a person reads our words, and nothing is booked', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]]), labels = ['TransientTransactionError']
    const conflict = Object.assign(new Error('Caused by :: Write conflict during plan execution and yielding is disabled.'), { code: 112, errorLabels: labels, hasErrorLabel: (l: string) => labels.includes(l) })
    const real = mongoose.startSession
    undo.push(() => { (mongoose as any).startSession = real })
    ;(mongoose as any).startSession = async () => ({ withTransaction: async () => { throw conflict }, endSession: async () => {} })
    const gone = await remove(s, id)
    expect([gone.deleted, gone.warnings!.map(w => warningKey(w)?.key)]).toEqual([[], ['stockBusyOf']])
    await version(id, 2, [[B, 10, 3]])
    expect(warningKey((await captureRejection(reconcile(s, id)) as Error).message)?.key).toBe('stockBusy')
    ;(mongoose as any).startSession = real
    expect(await state(s)).toEqual(V1)
  })

  it('a file the bookings did not come from: none of them is taken back, not even one booked after it', async () => {
    const s = await start(), id = await v2(s, [[B, 12, 2]])
    await reconcile(s, id)
    await version(id, 3, [[B, 1, 2]])
    const [, second] = await live(s)
    await StockMovement.collection.updateOne({ _id: second._id }, { $set: { createdAt: new Date(Date.now() + 60_000) } })
    const gone = await remove(s, id)
    expect([gone.plans[0]!.movements.map(m => m.action), gone.reversals, await s.level(B)]).toEqual([['skip', 'skip'], [], [22, 1.2727]])
  })

  it('a draft somebody confirms right now: neither a removal nor a new version passes it by', async () => {
    const s = await start(), id = await stored(s, [[B, 10, 2]])
    await analyzeDocFile(s.orgId, s.uid, id)
    await commitDocFile(s.orgId, s.uid, id, { adjustStock: false })
    const held = { $set: { claimedUntil: new Date(Date.now() + 60_000) } }
    await StockMovement.updateMany({ orgId: s.orgId }, held)
    const gone = await remove(s, id)
    expect([gone.deleted, gone.warnings!.length, (await StockMovement.find({ orgId: s.orgId }).lean()).map((m: any) => m.status)]).toEqual([[], 1, ['draft']])
    expect(gone.warnings![0]).toMatch(/is being confirmed or deleted right now/)

    const t = await start(), other = await v2(t)
    await reconcile(t, other)
    // As a server that stopped between the two left it: the return a draft.
    const back: any = await StockMovement.findOneAndUpdate({ orgId: t.orgId, type: 'return' }, { $set: { status: 'draft', ...held.$set } })
    await StockLevel.updateOne({ orgId: t.orgId, productId: t.ids[B] }, { $set: { quantity: 30, avgCost: 1.8 } })
    expect((await captureRejection(reconcile(t, other)) as Error).message).toMatch(new RegExp(`^${back.movementNumber} is being confirmed`))
    expect(await t.level(B)).toEqual([30, 1.8])
  })
})

describe('which goods count as the document’s', () => {
  it('goods of a commit left a draft are not on the shelf: another price takes nothing back', async () => {
    const s = await start(), id = await stored(s, [[B, 10, 2]])
    await analyzeDocFile(s.orgId, s.uid, id)
    await commitDocFile(s.orgId, s.uid, id, { adjustStock: false })
    await version(id, 2, [[B, 10, 3]])
    expect([(await reconcile(s, id)).bookedNow, await state(s)]).toEqual([[], NONE])
  })

  it('another document of the same number keeps its own, by its bookings, or by the file they name', async () => {
    for (const by of ['bookings', 'file']) {
      const s = await start(), id = await v2(s)
      await reconcile(s, id)
      const [, ...own] = (await live(s)).map(m => m._id)
      const { _id, committedIds: _ids, ...rest } = await row(id)
      // Its file was renamed since; or an earlier release booked it, which did not keep its bookings.
      if (by === 'bookings') await DocFile.updateOne({ _id: id }, { $set: { originalName: 'renamed.pdf' } })
      else await DocFile.updateOne({ _id: id }, { $pull: { committedIds: { $in: own } } })
      const other: any = await DocFile.create({ ...rest, docType: 'transfer_note', originalName: `sklrazp_${NUMBER}.pdf`, committedChecksum: null })
      expect([by, (await remove(s, String(other._id))).reversals, await state(s)]).toEqual([by, [], V2])
    }
  })

  it('a booking of a new version that was taken back by hand counts no more: the version books it again', async () => {
    const s = await start(), id = await v2(s, [[B, 12, 2]])
    await reconcile(s, id)
    const [, more] = await live(s)
    await StockMovement.updateOne({ _id: more._id }, { $set: { reversedBy: new mongoose.Types.ObjectId() } })
    await StockLevel.updateOne({ orgId: s.orgId, productId: s.ids[B] }, { $set: { quantity: 20, avgCost: 1.2 } })
    const r = await reconcile(s, id)
    expect([r.bookedNow!.length, (await live(s)).at(-1).lines[0].quantity, await s.level(B)]).toEqual([1, 2, [22, 1.2727]])
  })

  it('more taken back than came in, by an earlier release: compared by quantity, and right in the end', async () => {
    const s = await start(), id = await booked(s, [[B, 10, 2]]), { originalName } = await row(id)
    await moved(s, B, 15, { type: 'return', notes: reconcileNote(originalName, 1, reconcileMarker(NUMBER, 1)) }, { unitCost: 2, documentCost: true })
    await version(id, 2, [[B, 12, 2]])
    const r = await reconcile(s, id)
    expect([r.verified, (await live(s)).slice(2).map(m => [m.type, m.lines.map((l: any) => l.quantity)]), (await s.level(B))[0]]).toEqual([true, [['receipt', [17]]], 22])
  })
})

