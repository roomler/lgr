import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { GOODS_UNSURE, REPLACED_SINCE, TAKEN_BACK } from 'services/biz/doc-import/dedupe'
import { heldBack } from '../../../web/src/modules/files/held-back'

/** #1828: what the Files review does not send before „Allow duplicates" is ticked, and that the tick is of one review only. */
const PACKAGES = resolve(import.meta.dir, '..', '..', '..')
const source = (p: string) => readFileSync(join(PACKAGES, p), 'utf8')

describe('a file that lost to a booking a person voided or changed since', () => {
  const row = (docFileId: string, ...warnings: string[]) => ({ docFileId, docNumber: `N-${docFileId}`, warnings })
  const rows = [
    row('clean'), row('lost', `${REPLACED_SINCE} (BILL-1)`), row('unnamed', 'Something else', REPLACED_SINCE),
    // The server refuses these by itself, in their own words.
    row('taken', `${TAKEN_BACK} (SM-1)`), row('goods', `${GOODS_UNSURE} (SM-2)`), { docFileId: 'none', warnings: null },
  ]
  const all = rows.map(r => r.docFileId)
  const of = (ticked: string[], allow = false) => { const { sent, held } = heldBack(rows, new Set(ticked), allow, k => k); return [sent, held.map(h => [h.number, h.error])] }
  const says = 'files.review.allowToImport'

  it('is held back where it is ticked, and goes with „Allow duplicates"; every other file goes', () => {
    expect(of(all)).toEqual([['clean', 'taken', 'goods', 'none'], [['N-lost', says], ['N-unnamed', says]]])
    expect([of(['lost']), of(['clean', 'taken'])]).toEqual([[[], [['N-lost', says]]], [['clean', 'taken'], []]])
    expect(of(all, true)).toEqual([all, []])
  })

  it('each language says which box to tick, by the box\'s own words', () => {
    for (const l of ['en', 'bg', 'de', 'mk']) {
      const w = JSON.parse(source(`ui-shared/src/locales/${l}.json`))
      expect([l, w.files.review.allowToImport.includes(w.files.batch.allowDuplicate)]).toEqual([l, true])
    }
  })
})

it('the review opens with „Allow duplicates" off, whatever the last one had', () => {
  const view = source('web/src/modules/files/views/DocumentsView.vue')
  const open = view.slice(view.indexOf('function openReview('), view.indexOf('reviewOpen.value = true'))
  expect([open.length > 100, open.includes('options.allowDuplicate = false')]).toEqual([true, true])
})
