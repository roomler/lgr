import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Vue } from '../helpers/vue-harness'
import { batchDay, useBatchDay } from '../../../web/src/modules/files/batch-day'

/** #1759: the day of an uploaded batch is filled in from its file names. */
describe('the day of an uploaded batch', () => {
  it('is read from a file name that carries it', () => {
    expect(batchDay(['scan_20261228_1.pdf'])).toBe('2026-12-28')
    expect(batchDay(['0000012345.pdf', 'storeAvailability_20260914_223839.xlsx', 'other_20260914_1.xlsx'])).toBe('2026-09-14')
  })

  it('is left empty where no name carries one, two disagree, or the digits are a number and no day', () => {
    expect(batchDay([])).toBe('')
    expect(batchDay(['0000012345.pdf', 'scan.pdf'])).toBe('')
    expect(batchDay(['a_20260914_1.pdf', 'b_20260915_1.pdf'])).toBe('')
    for (const name of ['doc_10045678_1.pdf', 'doc_10041231_1.pdf', 'doc_20269912_1.pdf', 'doc_20260900_1.pdf']) expect([name, batchDay([name])]).toEqual([name, ''])
  })

  it('goes with its batch, and never over a day the user typed', async () => {
    const files = Vue.ref<File[]>([])
    const day = useBatchDay(files)
    const pick = async (...names: string[]) => { files.value = names.map(n => new File([], n)); await Vue.nextTick(); return day.value }
    expect(await pick('scan_20261228_1.pdf')).toBe('2026-12-28')
    expect(await pick()).toBe('') // uploaded
    expect(await pick('scan_20261229_1.pdf')).toBe('2026-12-29')
    expect(await pick('0000012345.pdf')).toBe('')
    day.value = '2026-12-01'
    expect(await pick('scan_20261228_1.pdf')).toBe('2026-12-01')
    expect(await pick()).toBe('2026-12-01')
  })

  it('is what the upload page uses', () => {
    const page = readFileSync(join(import.meta.dir, '../../../web/src/modules/files/views/FileUploadView.vue'), 'utf8')
    expect(page).toContain('const docDate = useBatchDay(files)')
  })
})
