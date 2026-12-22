import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NAME_TOLERANCE, PRINTED, numbersOf, sameName, scanDifferences } from '../helpers/scan-reading.js'

/**
 * FR-20 B33: the rule a scan's reading is held to must not hide a wrong amount. Each kind of wrong
 * figure is put into a right reading, everywhere one can stand, and every one has to be seen.
 */

const fixture = (name: string) => readFileSync(join(import.meta.dir, '..', 'fixtures', 'pdf-reading', name), 'utf8')
/** The invoice read right: its text layer, with single spaces, as tesseract writes them. */
const RIGHT = fixture('invoice-text.txt').replace(/ {2,}/g, ' ')
const put = (at: number, length: number, by: string) => RIGHT.slice(0, at) + by + RIGHT.slice(at + length)
/** The changed readings the rule does not see. */
const unseen = (changed: string[]) => changed.filter(t => !scanDifferences(PRINTED, t).length)

describe('what the reader makes of a scan', () => {
  // ⚠ The cloud's own readings, and no better on Windows: `tesseract --psm 6` reads no line of a ruled
  // table, however clean the scan. The day one of these is read, hold its table on every platform too.
  for (const name of ['invoice-scan-clean', 'invoice-scan']) {
    it(`${name}: everything but the lines of its ruled table`, () => {
      expect(scanDifferences(PRINTED, fixture(`${name}.txt`), { withoutTable: true })).toEqual([])
      expect(scanDifferences(PRINTED, fixture(`${name}.txt`))).toContain('lines: 3 is read as 0')
    })
  }
})

describe('what a scan is held to', () => {
  it('takes the invoice read right', () => {
    expect(scanDifferences(PRINTED, RIGHT)).toEqual([])
  })

  it('sees every digit that is read as another, is lost or is added', () => {
    const digits = [...RIGHT.matchAll(/\d/g)].map(m => m.index!)
    expect(digits.length).toBeGreaterThan(130)
    for (const change of [(d: string) => String((Number(d) + 1) % 10), () => '', (d: string) => d + d, () => 'З', () => 'О']) {
      expect(unseen(digits.map(i => put(i, 1, change(RIGHT[i]))))).toEqual([])
    }
  })

  it('sees every decimal point that is lost, moved, or read as a comma or a space', () => {
    const points = [...RIGHT.matchAll(/(?<=\d)[.](?=\d)/g)].map(m => m.index!)
    expect(points.length).toBeGreaterThan(12)
    for (const by of ['', ',', ' ']) expect(unseen(points.map(i => put(i, 1, by)))).toEqual([])
    expect(unseen(points.map(i => put(i, 2, `${RIGHT[i + 1]}.`)))).toEqual([])
  })

  it('sees every sign that is added, and one that is lost', () => {
    const starts = [...RIGHT.matchAll(/(?<![\p{L}\d.,])\d/gu)].map(m => m.index!)
    expect(starts.length).toBeGreaterThan(30)
    for (const sign of ['-', '−', '–', '—', '- ', '+']) expect(unseen(starts.map(i => put(i, 0, sign)))).toEqual([])
    const credit = { ...PRINTED, gross: '-120.00', numbers: numbersOf(RIGHT.replace('120.00', '-120.00')) }
    expect(scanDifferences(credit, RIGHT.replace('120.00', '-120.00'))).toEqual([])
    expect(scanDifferences(credit, RIGHT)).toContain('gross: -120.00 is read as 120.00')
  })

  it('sees a line that is lost, twice or out of its place, and a unit that is another', () => {
    const lines = RIGHT.split('\n')
    const [a, b] = lines.flatMap((l, i) => (/^[12] /.test(l) ? [i] : []))
    const swapped = lines.with(a, lines[b]).with(b, lines[a])
    expect(unseen([lines.toSpliced(a, 1), lines.toSpliced(a, 0, lines[a]), swapped].map(l => l.join('\n')))).toEqual([])
    expect(scanDifferences(PRINTED, RIGHT.replace(' бр. ', ' м '))).toContain('line 1 unit: бр is read as м')
  })

  it('takes a few other letters in a name, and never another number', () => {
    const name = PRINTED.lines[0].name
    expect(NAME_TOLERANCE).toBe(0.15)
    expect(sameName(name, 'Болт шестостенен ПМ 933 М8х40 ЦЗ')).toBe(true)
    expect(sameName(name, 'Винт шестостенен ОМ 933 M8x40 ЦЗ')).toBe(false)
    expect(sameName(name, 'Болт шестостенен DIN 933 M8x46 ЦЗ')).toBe(false)
    expect(sameName(PRINTED.lines[2].name, 'Шпилка с резба 1 м M10, клас 88')).toBe(false)
    expect(sameName(PRINTED.supplier.name, 'Пример Търговец ООД')).toBe(true)
    expect(sameName(PRINTED.supplier.name, PRINTED.customer.name)).toBe(false)
  })
})
