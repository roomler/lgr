import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { HAND_UNSURE, OWN_UNSURE } from 'services/biz/doc-import/dedupe'
import { questionOf } from 'ui-shared/composables/docWarningText'
import { expandedDocs, preselectedDocs, type AnalyzedDoc } from 'ui-shared/composables/useDocImport'
import { answerHand, handAnswered, handBody, handTogether, paperQuantity, type HandDelivery } from '../../../web/src/modules/files/hand-deliveries'
import type { DeliveryAnswer } from '../../../web/src/modules/inventory/composables/confirm-delivery'
import { memoryStorage, Pinia } from '../helpers/vue-harness'
import { bookable, reconcileDone, unanswered, type OtherMovement } from '../../../web/src/modules/files/reconcile-others'

/** #1763 and #1764: what the pages of Files and the import dialog make of the questions, before anything is sent. */
const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
const source = (p: string) => readFileSync(join(PACKAGES, p), 'utf8')
const words = ['en', 'bg', 'de', 'mk'].map(l => JSON.parse(source(`ui-shared/src/locales/${l}.json`)))
const hand = (id: string, over: Partial<HandDelivery> = {}): HandDelivery => ({ id, number: `SM-${id}`, date: '2026-08-27', supplier: null, warehouse: 'Main', quantity: 10, articles: 1, ...over })

describe('a delivery entered by hand', () => {
  it('is answered when one is the same, or when none is; an answer for one leaves the others open', () => {
    const two = [hand('a'), hand('b')]
    expect([undefined, {}, { a: 'another' }, { a: 'another', b: 'another' }, { b: 'same' }].map(a => handAnswered(two, a as any))).toEqual([false, false, false, true, true])
    expect([handAnswered(undefined, undefined), handAnswered([], {})]).toEqual([true, true])
  })
  it('each has its own answer: several are the same where it came in parts (#1770)', () => {
    let a = answerHand(undefined, 'a', 'same')
    a = answerHand(a, 'c', 'another')
    expect(answerHand(a, 'b', 'same')).toEqual({ a: 'same', c: 'another', b: 'same' })
    expect(answerHand(a, 'a', 'another')).toEqual({ a: 'another', c: 'another' })
    expect([handBody(answerHand(a, 'b', 'same')), handBody({ a: 'another' }), handBody({}), handBody(undefined)]).toEqual([{ same: ['a', 'b'], another: ['c'] }, { another: ['a'] }, {}, {}])
  })
  it('#1770: one press says that they are it together, with how much that is; never for one, and never a draft', () => {
    expect(handTogether([hand('a', { quantity: 6.1 }), hand('b', { quantity: 3.9 }), hand('c', { draft: true })])).toEqual({ quantity: 10, answers: { a: 'same', b: 'same' } })
    for (const none of [undefined, [], [hand('a')], [hand('a'), hand('b', { draft: true })]]) expect(handTogether(none)).toBeNull()
    // Not of the paper's quantity either: 10 and 4 beside a paper of 10 are not one delivery, and 6 and 4 of 12 may be.
    const two = (b: number) => [hand('a', { quantity: 6 }), hand('b', { quantity: b })]
    expect([10, 12, undefined].map(paper => handTogether(two(4), paper)?.quantity)).toEqual([10, 10, 10])
    expect(handTogether(two(4.001), 10)).toBeNull()
    expect([paperQuantity({ lines: [{ quantity: 0.1 }, { quantity: 0.2 }] }), paperQuantity({ lines: [] }), paperQuantity(undefined), paperQuantity({ lines: [{ quantity: 1 }, {}] }), paperQuantity({ lines: [{ quantity: 1 }, { quantity: null }] })]).toEqual([0.3, undefined, undefined, undefined, undefined])
    for (const w of words) expect(['{quantity}', '{paper}'].every(k => w.files.hand.togetherOf.includes(k))).toBe(true)
    for (const w of words) for (const k of ['sameOrPart', 'together']) expect(w.files.hand[k]?.length > 5).toBe(true)
    for (const w of words) expect([w.files.hand.together.includes('{quantity}'), w.files.reconcile.whoseHand?.length > 5]).toEqual([true, true])
  })
  it('the import dialog leaves it unticked, and opens it: the question and the way to Files are in sight', () => {
    const doc = (fileId: string, duplicate?: AnalyzedDoc['duplicate']): AnalyzedDoc => ({ fileId, filename: `${fileId}.pdf`, docKind: 'goods_receipt', arithmetic: [], mapped: { lines: [] }, diagnostics: { perLine: [], warnings: [] }, duplicate })
    const docs = [doc('new'), doc('here', { reason: 'already booked', number: 'SM-1' }), doc('hand', { reason: HAND_UNSURE, number: 'SM-2', hand: [hand('a')] })]
    expect([preselectedDocs(docs), expandedDocs(docs)]).toEqual([['new'], ['hand']])
    for (const w of words) for (const k of ['same', 'open', 'ask', 'another', 'anotherForm']) expect(w.docImport.hand[k]?.length > 5).toBe(true)
    for (const w of words) expect([w.docImport.hand.same, w.docImport.hand.ask, w.docImport.hand.open].every(s => s.includes(w.apps.files))).toBe(true)
  })
})

describe('a receipt confirmed whose paper Files has booked', () => {
  // Loaded once there is a storage: the app's own plugins read it as they load.
  let storage: { restore: () => void }
  let httpClient: typeof import('ui-shared/composables/useHttpClient')['httpClient']
  let page: typeof import('../../../web/src/modules/inventory/composables/confirm-delivery')
  let real: Record<string, unknown>
  beforeAll(async () => {
    storage = memoryStorage()
    localStorage.setItem('lgr_locale', 'en')
    Pinia.setActivePinia(Pinia.createPinia())
    httpClient = (await import('ui-shared/composables/useHttpClient')).httpClient
    page = await import('../../../web/src/modules/inventory/composables/confirm-delivery')
    real = { get: httpClient.get, post: httpClient.post, delete: httpClient.delete }
  })
  afterEach(() => { Object.assign(httpClient, real); page.paperBooked.value = null })
  afterAll(() => storage.restore())
  const booked = { id: 'b', number: 'SM-1', date: '2026-08-27', supplier: null, warehouse: 'Main', quantity: 10, articles: 2 }
  /** Confirms a draft of `lines` (null: it cannot be read), gives `answer`, and says what was asked and sent. */
  async function confirmed(lines: [string, number][] | null, answer: DeliveryAnswer) {
    const sent: string[] = []
    const refused = Object.assign(new Error('asked'), { response: { data: { code: 'delivery_booked', deliveries: [booked] } } })
    Object.assign(httpClient, {
      get: async () => { if (!lines) throw new Error('away'); return { data: { stockMovement: { lines: lines.map(([productId, quantity]) => ({ productId, quantity })) } } } },
      post: async (_: string, body: any) => { sent.push(body?.anotherDelivery ? 'another' : 'confirm'); if (!body?.anotherDelivery) throw refused; return { data: {} } },
      delete: async () => { sent.push('delete'); return { data: {} } },
    })
    const done = page.confirmMovement('m', {}).catch(e => e.message)
    for (let i = 0; i < 50 && !page.paperBooked.value; i++) await new Promise(r => setTimeout(r, 1))
    const asked = page.paperBooked.value!.draft
    page.paperBooked.value!.answer(answer)
    return { asked, sent, said: await done }
  }

  it('the question shows what the draft brings, and says where that is not what was booked', async () => {
    expect((await confirmed([['a', 4], ['b', 5], ['a', 1]], null)).asked).toEqual({ quantity: 10, articles: 2, differs: false })
    expect((await confirmed([['a', 10]], null)).asked).toEqual({ quantity: 10, articles: 1, differs: true })
    expect((await confirmed([['a', 4], ['b', 5]], null)).asked).toEqual({ quantity: 9, articles: 2, differs: true })
    expect((await confirmed(null, null)).asked).toBeNull()
  })
  it('only „the same" deletes the draft; closed, or left as a draft, nothing is sent', async () => {
    expect(await confirmed([['a', 10]], null)).toMatchObject({ sent: ['confirm'], said: 'asked' })
    expect(await confirmed([['a', 10]], 'another')).toMatchObject({ sent: ['confirm', 'another'], said: 'common.completedSuccessfully' })
    expect(await confirmed([['a', 10]], 'same')).toMatchObject({ sent: ['confirm', 'delete'], said: 'warehouse.paperBooked.deleted' })
  })
  it('no answer stands out, and the one that deletes comes last, in the colour of a deletion', () => {
    const page = source('web/src/modules/inventory/components/PaperBookedQuestion.vue')
    const buttons = [...page.matchAll(/<v-btn [^>]*>/g)].map(m => m[0])
    expect(buttons.map(b => /answer\(('?\w+'?)\)/.exec(b)![1])).toEqual(['null', "'another'", "'same'"])
    expect(buttons.map(b => /color="(\w+)"/.exec(b)?.[1] ?? null)).toEqual([null, null, 'error'])
    for (const b of buttons) expect(b).toContain('variant="outlined"')
    for (const w of words) for (const k of ['draft', 'differs', 'leave']) expect(w.warehouse.paperBooked[k]?.length > 5).toBe(true)
  })
})

describe('#1764: the Upload page and the plan', () => {
  it('Analyze says the question that Commit would refuse with, and nothing of a document that is simply here', () => {
    expect(questionOf({ duplicate: { reason: `${OWN_UNSURE}: supplier name`, number: 'SM-7' } })).toBe(`${OWN_UNSURE}: supplier name (SM-7)`)
    expect(questionOf({ duplicate: { reason: HAND_UNSURE, number: 'SM-7' } })).toBe(`${HAND_UNSURE} (SM-7)`)
    for (const a of [{ duplicate: { reason: 'already issued', number: 'INV-1' } }, { duplicate: null }, {}, null]) expect(questionOf(a)).toBeNull()
    for (const w of words) expect(w.files.toAllowDuplicates).toContain(w.files.batch.allowDuplicate)
  })
  it('a plan without a difference has its button where another movement is asked about, off until it is answered', () => {
    const other = (whose: OtherMovement['whose']): OtherMovement => ({ id: 'a', number: 'SM-1', date: '', supplier: null, quantity: 1, articles: 1, whose })
    expect([null, 'mine', 'theirs'].map(w => { const p = { deltas: [], others: [other(w as any)] }; return [bookable(p), unanswered(p)] })).toEqual([[true, true], [true, false], [true, false]])
    expect([bookable({ deltas: [] }), bookable({ deltas: [{}] }), bookable(null)]).toEqual([false, true, false])
  })
  it('a plan that only kept an answer is not said to have booked something', () => {
    const t = (key: string, p: Record<string, unknown>) => `${key} ${p.n ?? ''}`.trim()
    expect([reconcileDone({ bookedNow: ['SM-1', 'SM-2'] }, t), reconcileDone({ bookedNow: [] }, t), reconcileDone({}, t)]).toEqual(['files.reconcile.done 2', 'files.reconcile.settled', 'files.reconcile.settled'])
    for (const w of words) expect([w.files.reconcile.settle, w.files.reconcile.settled, w.warehouse.paperBooked.deleted].every(s => s?.length > 5)).toBe(true)
  })
  it('every mark a changed line can have is a word of its own in each language', () => {
    const kinds = [...(/change: ('create'[^}]*)\}/.exec(source('services/src/biz/files/doc-reconcile.service.ts'))?.[1] ?? '').matchAll(/'(\w+)'/g)].map(m => m[1]!)
    expect(kinds).toEqual(['create', 'update', 'delete', 'cost'])
    const said = words.map(w => kinds.map(k => w.files.reconcile[`${k}Change`]))
    for (const s of said) expect(new Set(s).size).toBe(kinds.length)
    for (const s of said.slice(1)) s.forEach((word, i) => expect(word).not.toBe(said[0]![i]))
    for (const page of ['DocumentsView', 'FileUploadView']) expect(source(`web/src/modules/files/views/${page}.vue`)).not.toMatch(/ : d\.change \}\}/)
  })
})
