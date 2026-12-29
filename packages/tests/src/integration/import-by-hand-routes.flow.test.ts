import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import jwt from '@elysiajs/jwt'
import { Elysia } from 'elysia'
import { config } from 'config'
import type { CapabilityId } from 'config/access'
import { AuditLog, BackgroundTask, DocFile, Org, Role, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { createTestUser } from '../helpers/factories'
import { next, world, type World } from '../helpers/import-papers'
import { moved, stored, version } from '../helpers/import-shop'
import { setupTestDB, teardownTestDB } from '../setup'

/**
 * FR-20.133, #1763, over HTTP: „the same delivery", „another one" and their undo, as a page sends them. An id of another
 * organisation is never found, and a role that does not read movements is told of no delivery entered by hand.
 */
let app: Elysia, mine: World, theirs: World
const tokens: Record<string, string> = {}
const ROLES: Record<string, CapabilityId[]> = {
  store: ['files.view', 'files.manage', 'movements.view', 'movements.create', 'doc-import.read'],
  // Books deliveries and does not read them; keeps files and books nothing.
  blind: ['files.view', 'files.manage', 'movements.create', 'doc-import.read'],
  filing: ['files.view', 'files.manage', 'movements.view'],
}
beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp()) as any
  mine = await world(); theirs = await world()
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  for (const [w, who] of [[mine, 'store'], [mine, 'blind'], [mine, 'filing'], [theirs, 'neighbour']] as const) {
    const person = await createTestUser(w.org._id, { role: who === 'neighbour' ? 'admin' : 'member', username: `byhand-${who}`, email: `${who}@byhand.test` } as any)
    if (ROLES[who]) await User.updateOne({ _id: person._id }, { $set: { roleId: (await Role.create({ orgId: w.orgId, name: who, caps: ROLES[who], isBuiltin: false, edited: true, version: 1 } as any) as any)._id } })
    tokens[who] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)
afterAll(async () => { await Bun.sleep(200); await teardownTestDB() })

async function call(w: World, who: string, path: string, body?: unknown): Promise<[number, any]> {
  const res = await app.handle(new Request(`http://localhost/api/org/${w.orgId}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
  return [res.status, await res.json().catch(() => null)]
}
async function job(w: World, who: string, path: string, body: unknown): Promise<any> {
  const [status, started] = await call(w, who, path, body)
  if (status !== 200) return { status, ...started }
  for (let i = 0; i < 400; i++) {
    const [, task] = await call(w, who, `/files/task/${started.taskId}`)
    if (task.status === 'completed' && await BackgroundTask.exists({ _id: started.taskId, status: 'completed' })) return task.result
    if (task.status === 'failed') return { failed: task.error }
    await Bun.sleep(25)
  }
  throw new Error('the job did not settle')
}
const number = () => String(3000830000 + Number(next()))
const byHand = async (w: World, reference: string, quantity = 10) =>
  String((await moved(w, 'Болт', quantity, { type: 'receipt', fromWarehouseId: undefined, toWarehouseId: w.warehouseId, date: new Date('2026-08-27'), reference }, { unitCost: 2, totalCost: quantity * 2 }) as any).id)
/** A paper of the number in Files, read, beside a delivery entered by hand. */
async function pair(w: World, who = 'store', quantity = 10) {
  const n = number(), hand = await byHand(w, n, quantity), id = await stored(w, [['Болт', 10, 2]], n)
  const { results: [row] } = await job(w, who, '/files/analyze-batch', { docFileIds: [id] })
  return { n, hand, id, row }
}
const rowOf = (id: string) => DocFile.findById(id).lean() as Promise<any>
const notesOf = async (id: string) => String((await StockMovement.findById(id).lean() as any).notes ?? '')

describe('one document', () => {
  it('asked, naming the delivery; „the same" keeps the file with it and books nothing; let go of, both are as they were', async () => {
    const { n, hand, id, row } = await pair(mine), before = await mine.level()
    const known = { id: hand, quantity: 10, articles: 1, warehouse: 'Main' }
    expect([row.hand.length, row.hand[0]]).toEqual([1, expect.objectContaining(known)])
    const asked = await job(mine, 'store', `/files/${id}/commit`, {})
    expect([asked.ok, asked.code, asked.hand[0].id]).toEqual([false, 'import_supplier_unsure', hand])
    const kept = await job(mine, 'store', `/files/${id}/commit`, { same: hand })
    expect([kept.ok, kept.kept, kept.differs, kept.id, await mine.level(), await notesOf(hand)]).toEqual([true, true, false, hand, before, `(stokrazp:${n})`])
    const listed = async (who: string) => (await call(mine, who, '/files?size=200'))[1].docFiles.find((d: any) => d._id === id)
    expect([(await listed('store')).handIds, (await listed('blind')).handIds]).toEqual([[hand], []])
    expect(await call(mine, 'store', `/files/${id}/let-go`, {})).toEqual([200, expect.objectContaining({ ok: true })])
    expect([(await rowOf(id)).committedIds, await notesOf(hand), await mine.level()]).toEqual([[], '', before])
    const [status, said] = await call(mine, 'store', `/files/${id}/let-go`, {})
    expect([status, said.code]).toEqual([409, 'hand_none'])
  })

  it('„another one" books it', async () => {
    const { hand, id } = await pair(mine), [before] = await mine.level()
    const booked = await job(mine, 'store', `/files/${id}/commit`, { another: [hand] })
    expect([booked.ok, booked.kept, (await mine.level())[0]]).toEqual([true, undefined, before! + 10])
  })

  it('a difference that was booked since keeps the file: 409, and nothing changes', async () => {
    const { hand, id } = await pair(mine, 'store', 7)
    expect((await job(mine, 'store', `/files/${id}/commit`, { same: hand })).differs).toBe(true)
    expect((await job(mine, 'store', `/files/${id}/reconcile?execute=true`, {})).executed).toBe(true)
    const [status, said] = await call(mine, 'store', `/files/${id}/let-go`, {})
    expect([status, said.code, (await rowOf(id)).handIds.map(String)]).toEqual([409, 'hand_reconciled', [hand]])
  })

  it('a document that somebody else has in hand is not let go of: 409', async () => {
    const { hand, id } = await pair(mine)
    await job(mine, 'store', `/files/${id}/commit`, { same: hand })
    await DocFile.updateOne({ _id: id }, { $set: { claimedUntil: new Date(Date.now() + 60_000) } })
    const [status, said] = await call(mine, 'store', `/files/${id}/let-go`, {})
    expect([status, said.code, (await rowOf(id)).handIds.length]).toEqual([409, 'document_busy', 1])
    await DocFile.updateOne({ _id: id }, { $unset: { claimedUntil: 1 } })
  })
})

describe('#1770: one paper received by hand in parts', () => {
  it('several are „the same" for one document and in a batch, and a page of before sends one', async () => {
    for (const batch of [false, true]) {
      const { n, hand, id } = await pair(mine, 'store', 6), rest = await byHand(mine, n, 4), before = await mine.level()
      const kept = batch
        ? (await job(mine, 'store', '/files/commit-batch', { docFileIds: [id], hand: [hand, rest].map(movementId => ({ docFileId: id, movementId, same: true })) })).results[0]
        : await job(mine, 'store', `/files/${id}/commit`, { same: [hand, rest] })
      expect([kept.ok, kept.kept, kept.differs, (await rowOf(id)).handIds.map(String), await mine.level()]).toEqual([true, true, false, [hand, rest], before])
      expect([await notesOf(hand), await notesOf(rest)]).toEqual([`(stokrazp:${n})`, `(stokrazp:${n})`])
    }
    const { n, hand, id } = await pair(mine, 'store', 6), rest = await byHand(mine, n, 4), before = await mine.level()
    expect((await job(mine, 'store', `/files/${id}/commit`, { same: hand })).differs).toBe(true)
    // The plan, as every page since #1713 reads and answers it.
    const asked = await job(mine, 'store', `/files/${id}/reconcile?execute=true`, {})
    expect([asked.executed, asked.others.map((o: any) => [o.id, o.whose])]).toEqual([false, [[rest, null]]])
    expect((await job(mine, 'store', `/files/${id}/reconcile?execute=true&mine=${rest}`, {})).executed).toBe(true)
    expect([(await rowOf(id)).handIds.map(String), await mine.level()]).toEqual([[hand, rest], before])
  })
  it('what is said to be no part of it is kept with the row, and a role that reads no movements is not sent it', async () => {
    const { n, hand, id } = await pair(mine, 'store', 6), rest = await byHand(mine, n, 4)
    await job(mine, 'store', `/files/${id}/commit`, { same: [hand], another: [rest] })
    const listed = async (who: string) => (await call(mine, who, '/files?size=200'))[1].docFiles.find((d: any) => d._id === id)
    expect([(await rowOf(id)).handApart.map(String), (await listed('blind')).handApart]).toEqual([[rest], undefined])
  })
  it('one of another organisation among them: none is kept with', async () => {
    const { n, hand, id } = await pair(mine, 'store', 6), foreign = await byHand(theirs, n, 4)
    expect((await job(mine, 'store', `/files/${id}/commit`, { same: [hand, foreign] })).code).toBe('hand_gone')
    expect([await notesOf(hand), await notesOf(foreign), (await rowOf(id)).committedIds]).toEqual(['', '', []])
    expect((await call(mine, 'store', `/files/${id}/commit`, { same: [hand, 'x'] }))[0]).toBe(422)
  })
})

describe('the ids of another organisation', () => {
  it('its delivery is never „the same" and never „another", for one document or a batch', async () => {
    const { n, hand, id } = await pair(mine), foreign = await byHand(theirs, n), before = [await mine.level(), await theirs.level()]
    expect((await job(mine, 'store', `/files/${id}/commit`, { same: foreign })).code).toBe('hand_gone')
    expect((await job(mine, 'store', `/files/${id}/commit`, { another: [foreign] })).hand[0].id).toBe(hand)
    for (const same of [true, false]) {
      const { results: [r] } = await job(mine, 'store', '/files/commit-batch', { docFileIds: [id], hand: [{ docFileId: id, movementId: foreign, same }] })
      expect([r.ok, r.code]).toEqual([false, same ? 'hand_gone' : 'import_supplier_unsure'])
    }
    expect([await mine.level(), await theirs.level(), await notesOf(foreign), (await rowOf(id)).committedIds]).toEqual([...before, '', []])
  })

  it('its document is not found, by an answer and by the undo, and stays as it is', async () => {
    const { hand, id } = await pair(mine)
    await job(mine, 'store', `/files/${id}/commit`, { same: hand })
    const was = await rowOf(id), notes = await notesOf(hand)
    expect((await call(theirs, 'neighbour', `/files/${id}/let-go`, {}))[0]).toBe(404)
    expect((await call(theirs, 'neighbour', '/files/not-an-id/let-go', {}))[0]).toBe(404)
    expect((await job(theirs, 'neighbour', `/files/${id}/commit`, { same: hand })).failed).toContain('not found')
    expect((await job(theirs, 'neighbour', '/files/commit-batch', { docFileIds: [id], hand: [{ docFileId: id, movementId: hand, same: true }] })).results[0].ok).toBe(false)
    expect([await rowOf(id), await notesOf(hand)]).toEqual([was, notes])
    // And its people do not enter this one at all.
    expect((await call(mine, 'neighbour', `/files/${id}/let-go`, {}))[0]).toBe(403)
  })
})

describe('several documents at once', () => {
  it('each has its own answer, and an answer for one is none for the next', async () => {
    const [one, two, three] = [await pair(mine), await pair(mine), await pair(mine)], [before] = await mine.level()
    const { results } = await job(mine, 'store', '/files/commit-batch', { docFileIds: [one.id, two.id, three.id], hand: [{ docFileId: one.id, movementId: one.hand, same: true }, { docFileId: two.id, movementId: two.hand, same: false }, { docFileId: two.id, movementId: three.hand, same: false }] })
    const by = (id: string) => results.find((r: any) => r.docFileId === id)
    expect([by(one.id).kept, by(two.id).ok, by(two.id).kept, by(three.id).ok, by(three.id).hand[0].id]).toEqual([true, true, undefined, false, three.hand])
    expect((await mine.level())[0]).toBe(before! + 10)
  })
  it('an answer in another shape is refused, and nothing is booked', async () => {
    const { id, hand } = await pair(mine), before = await mine.level()
    for (const [path, body] of [[`/files/${id}/commit`, { same: 'SM-1' }], [`/files/${id}/commit`, { same: { $ne: null } }], [`/files/${id}/commit`, { another: hand }], ['/files/commit-batch', { docFileIds: [id], hand: [{ docFileId: id, movementId: 'x', same: true }] }]] as const) expect((await call(mine, 'store', path, body))[0]).toBe(422)
    expect(await mine.level()).toEqual(before)
  })
})

describe('what a role may', () => {
  it('one that does not read movements is told that something is here, and not what', async () => {
    const { n, hand, id, row } = await pair(mine, 'blind')
    const asked = await job(mine, 'blind', `/files/${id}/commit`, {}), batch = await job(mine, 'blind', '/files/commit-batch', { docFileIds: [id] })
    const number = String((await StockMovement.findById(hand).lean() as any).movementNumber)
    for (const said of [row, asked, batch.results[0]]) expect([said.hand, JSON.stringify(said).includes(hand), JSON.stringify(said).includes(number)]).toEqual([undefined, false, false])
    expect([asked.ok, batch.results[0].ok, row.recommended]).toEqual([false, false, false])
    // The other way round: the receipt that is confirmed.
    await job(mine, 'store', `/files/${id}/commit`, { another: [hand] })
    const draft: any = await StockMovement.create({ orgId: mine.orgId, movementNumber: `SM-R${next()}`, type: 'receipt', status: 'draft', date: new Date('2026-08-27'), toWarehouseId: mine.warehouseId, reference: n, lines: [{ productId: mine.ids['Болт'], quantity: 10, unitCost: 2, totalCost: 20 }], totalAmount: 20, createdBy: mine.uid })
    const [status, said] = await call(mine, 'blind', `/warehouse/movement/${draft._id}/confirm`, {})
    expect([status, said.code, said.deliveries]).toEqual([409, 'delivery_booked', []])
    expect((await call(mine, 'store', `/warehouse/movement/${draft._id}/confirm`, {}))[1].deliveries.length).toBe(1)
  })
  it('#1770: a page of before the question reads why in its browser’s language, and in the organisation’s where that is another', async () => {
    const { n, hand, id } = await pair(mine)
    await job(mine, 'store', `/files/${id}/commit`, { same: hand })
    const draft: any = await StockMovement.create({ orgId: mine.orgId, movementNumber: `SM-R${next()}`, type: 'receipt', status: 'draft', date: new Date('2026-08-27'), toWarehouseId: mine.warehouseId, reference: n, lines: [{ productId: mine.ids['Болт'], quantity: 10, unitCost: 2, totalCost: 20 }], createdBy: mine.uid } as any)
    const said = async (org: string, accept?: string, who = 'store') => {
      await Org.updateOne({ _id: mine.orgId }, { $set: { 'settings.locale': org } })
      const res = await app.handle(new Request(`http://localhost/api/org/${mine.orgId}/warehouse/movement/${draft._id}/confirm`, { method: 'POST', headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json', ...(accept ? { 'accept-language': accept } : {}) }, body: '{}' }))
      return String((await res.json() as any).message)
    }
    const marks = { bg: 'Презаредете', de: 'Laden Sie', en: 'Reload', mk: 'Вчитајте' }, languages = (text: string) => text.split(' / ').map(t => Object.entries(marks).find(([, m]) => t.includes(m))?.[0])
    const cases = [['bg', 'bg-BG,bg;q=0.9,en;q=0.8', ['bg']], ['bg', 'en-US,en;q=0.9,bg;q=0.8', ['en', 'bg']], ['mk', 'de', ['de', 'mk']], ['bg', 'fr-FR,fr', ['bg']], ['bg', undefined, ['bg']], ['xx', 'constructor', ['en']]] as const
    for (const [org, accept, is] of cases) expect([org, accept, languages(await said(org, accept))]).toEqual([org, accept, [...is]])
    const number = String((await StockMovement.findById(hand).lean() as any).movementNumber)
    expect([(await said('bg', 'bg')).includes(number), (await said('bg', 'bg', 'blind')).includes(number)]).toEqual([true, false])
  })
  it('one that books no movements answers nothing and lets go of nothing', async () => {
    const { hand, id } = await pair(mine)
    expect((await call(mine, 'filing', `/files/${id}/commit`, { same: hand }))[0]).toBe(403)
    await job(mine, 'store', `/files/${id}/commit`, { same: hand })
    expect([(await call(mine, 'filing', `/files/${id}/let-go`, {}))[0], (await rowOf(id)).handIds.length]).toEqual([403, 1])
  })
})

it('#1764: Analyze on the Upload page says that the document is booked from other bytes, and the trail names the delivery', async () => {
  const { n, hand, id } = await pair(mine), number = String((await StockMovement.findById(hand).lean() as any).movementNumber)
  const read = await job(mine, 'store', `/files/${id}/analyze`, {})
  expect([read.staleBooking, read.duplicate.hand[0].id]).toEqual([false, hand])
  await job(mine, 'store', `/files/${id}/commit`, { same: hand })
  await version(id, 2, [['Болт', 12, 2]], n)
  expect((await job(mine, 'store', `/files/${id}/analyze`, {})).staleBooking).toBe(true)
  await call(mine, 'store', `/files/${id}/let-go`, {})
  const its = async (): Promise<any[]> => (await AuditLog.find({ orgId: mine.orgId, action: { $in: ['keep', 'let_go'] } }).sort({ _id: 1 }).lean()).filter(e => String(e.entityId) === id)
  for (let i = 0; i < 50 && (await its()).length < 2; i++) await Bun.sleep(20)
  const trail = await its()
  expect(trail.map(e => [e.action, e.changes[0].field, e.changes[0].oldValue, e.changes[0].newValue])).toEqual([['keep', 'number', null, number], ['let_go', 'number', number, null]])
})
