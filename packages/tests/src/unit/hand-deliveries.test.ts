import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { HAND_UNSURE, OWN_UNSURE } from 'services/biz/doc-import/dedupe'
import { questionOf } from 'ui-shared/composables/docWarningText'
import { expandedDocs, preselectedDocs, type AnalyzedDoc } from 'ui-shared/composables/useDocImport'
import { answerHand, handAnswered, type HandDelivery } from '../../../web/src/modules/files/hand-deliveries'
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
  it('only one is the same: the word goes over to the one said last, and „another" stays', () => {
    let a = answerHand(undefined, 'a', 'same')
    a = answerHand(a, 'c', 'another')
    expect(answerHand(a, 'b', 'same')).toEqual({ c: 'another', b: 'same' })
    expect(answerHand(a, 'a', 'another')).toEqual({ a: 'another', c: 'another' })
  })
  it('the import dialog leaves it unticked, and opens it: the question and the way to Files are in sight', () => {
    const doc = (fileId: string, duplicate?: AnalyzedDoc['duplicate']): AnalyzedDoc => ({ fileId, filename: `${fileId}.pdf`, docKind: 'goods_receipt', arithmetic: [], mapped: { lines: [] }, diagnostics: { perLine: [], warnings: [] }, duplicate })
    const docs = [doc('new'), doc('here', { reason: 'already booked', number: 'SM-1' }), doc('hand', { reason: HAND_UNSURE, number: 'SM-2', hand: [hand('a')] })]
    expect([preselectedDocs(docs), expandedDocs(docs)]).toEqual([['new'], ['hand']])
    for (const w of words) for (const k of ['same', 'open', 'ask', 'another', 'anotherForm']) expect(w.docImport.hand[k]?.length > 5).toBe(true)
    for (const w of words) expect([w.docImport.hand.same, w.docImport.hand.ask, w.docImport.hand.open].every(s => s.includes(w.apps.files))).toBe(true)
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
