import { describe, expect, it } from 'bun:test'
import { typedChanges } from '../../../ui-shared/src/composables/line-state'
import { lineForScan } from '../../../ui-shared/src/composables/line-scan'
import { listensToScans, scansSettled } from '../../../ui-shared/src/composables/pending-scans'
import { isScannedCode, paceOf } from '../../../ui-shared/src/composables/scan-burst'

/**
 * FR-33.21 (#1833): a scanner on a form's lines: what is a scan and what a person typed, what a code's keys changed on a
 * line and how it is put back, and where the article's line goes. The keys themselves are
 * `e2e/tests/scan-into-lines.spec.ts`.
 */
describe('a scan, or a person', () => {
  const ENDS = ['enter', 'tab', 'idle'] as const
  it('in a number field eight characters with no space or decimal sign are a scan, and a figure is a person\'s at any pace', () => {
    const persons = [
      '1', '12', '1200', '1234567', '12.5', '1234,5678', '0.00012345', '-12', '-12345678', '1e10', '12345678e2', 'AB123',
      // The review of #1874: signs no figure has.
      '1 234,50', '1.234,50', '3,,50', '12.50лв', '12,50 лв.', '1234567лв', '€1234567', '1234567eur', "1'234'567", '12.345.678',
    ]
    for (const typed of persons) for (const end of ENDS) expect({ typed, scan: isScannedCode(typed, 'number', end) }).toEqual({ typed, scan: false })
    for (const typed of ['12345678', '3800123456789', '38001234567890', 'E2E-GUN-1', '12345678AB', '12-34-5678']) {
      for (const end of ENDS) expect({ typed, scan: isScannedCode(typed, 'number', end, 8) }).toEqual({ typed, scan: true })
    }
  })

  it('a code with letters is one only at a scanner\'s own pace, and a word with no digit never', () => {
    for (const field of ['number', 'text'] as const) {
      expect(isScannedCode('KOD-0001-A', field, 'enter', 15)).toBe(true)
      expect(isScannedCode('KOD-0001-A', field, 'enter', 60)).toBe(false)
      expect(isScannedCode('болтовете', field, 'enter')).toBe(false)
      expect(isScannedCode('3800123456789', field, 'enter', 45)).toBe(true)
    }
  })

  it('the pace is of the keys, without the pause between two runs', () => {
    expect(paceOf({ typed: '3', first: 5, last: 5 })).toBe(0)
    expect(paceOf({ typed: '382', first: 0, last: 16 })).toBe(8)
    expect(paceOf({ typed: '382', first: 0, last: 16 }, { typed: '1874', first: 116, last: 140 })).toBe(8)
    expect(paceOf({ typed: '12', first: 0, last: 60 }, { typed: '3', first: 200, last: 200 })).toBe(60)
  })

  it('in a text field letters need Enter behind them, and a word is never a scan', () => {
    expect(isScannedCode('3800123456789', 'text', 'idle')).toBe(true)
    expect(isScannedCode('KOD-0001-A', 'text', 'enter')).toBe(true)
    expect(isScannedCode('KOD-0001-A', 'text', 'idle')).toBe(false)
    expect(isScannedCode('KOD-0001-A', 'text', 'tab')).toBe(false)
    for (const typed of ['1234567', 'болтове', 'болтовете', 'Болт М8 цинк 12']) expect(isScannedCode(typed, 'text', 'enter')).toBe(false)
  })
})

describe('what the keys changed on a line', () => {
  it('goes back to what it was before the first key, flags and nested values too, in the same objects', () => {
    const line: any = { quantity: 5, pricePinned: false, productUpdate: { sellingPrice: 3 }, allocations: [{ quantity: 1 }] }
    const allocation = line.allocations[0]
    const changes = typedChanges()
    changes.before(line)
    line.quantity = 53
    line.pricePinned = true
    line.typed = 'x'
    line.allocations[0].quantity = 7
    changes.after()
    changes.before(line)
    line.quantity = 538
    line.productUpdate.sellingPrice = 9
    line.productUpdate.wac = 4
    changes.after()
    changes.undo()
    expect(line.quantity).toBe(5)
    expect(line.pricePinned).toBe(false)
    expect(line.typed).toBeUndefined()
    expect(line.productUpdate).toEqual({ sellingPrice: 3 })
    expect(line.allocations[0]).toBe(allocation)
    expect(allocation.quantity).toBe(1)
  })

  it('leaves what something else wrote between two keys', () => {
    const line: any = { quantity: 1, unitPrice: 10 }
    const changes = typedChanges()
    changes.before(line)
    line.quantity = 13
    changes.after()
    line.unitPrice = 8
    line.quantity = 2
    changes.before(line)
    line.quantity = 23
    changes.after()
    changes.undo()
    expect(line).toEqual({ quantity: 2, unitPrice: 8 })
  })
})

describe('where a scanned article goes', () => {
  const blank = (): any => ({})
  const free = (l: any) => !l.productId
  const at = (ids: string[], line: number | null, here = false, firstKept = false) => {
    const lines: any[] = ids.map((productId) => ({ productId }))
    const idx = lineForScan(lines, line === null ? null : lines[line], here, blank, free, firstKept)
    return { idx, lines: lines.map((l) => l.productId || '') }
  }
  it('the free line it was read on, or the very line for a code read into its search', () => {
    expect(at(['a', ''], 1)).toEqual({ idx: 1, lines: ['a', ''] })
    expect(at(['a', 'b', ''], 0, true)).toEqual({ idx: 0, lines: ['a', 'b', ''] })
  })
  it('else the next free line under it, never between two; with none, a new one at the end', () => {
    expect(at(['a', 'b', ''], 0)).toEqual({ idx: 2, lines: ['a', 'b', ''] })
    expect(at(['', 'a', ''], 1)).toEqual({ idx: 2, lines: ['', 'a', ''] })
    expect(at(['a', 'b'], 0)).toEqual({ idx: 2, lines: ['a', 'b', ''] })
    expect(at(['a', ''], null)).toEqual({ idx: 1, lines: ['a', ''] })
    expect(at([], null)).toEqual({ idx: 0, lines: [''] })
  })
  it('the line after the first, while that one waits for the article the form was opened with (#1914), whatever the cursor is on', () => {
    for (const [line, here] of [[0, true], [0, false], [null, false]] as const) expect(at([''], line, here, true)).toEqual({ idx: 1, lines: ['', ''] })
    expect(at(['', 'b', ''], 0, true, true)).toEqual({ idx: 2, lines: ['', 'b', ''] })
    // Its own article is there, or the person's: nothing waits for the line any more.
    expect(at(['a', ''], 0, true, true)).toEqual({ idx: 0, lines: ['a', ''] })
    expect(at(['a', ''], 0, false, true)).toEqual({ idx: 1, lines: ['a', ''] })
  })
})

describe('what is pressed while a code waits', () => {
  it('runs in the click with nothing waiting, and is told whether every code gave its line', async () => {
    expect(scansSettled()).toBeNull()
    const quiet = listensToScans({ settled: () => null })
    expect(scansSettled()).toBeNull()
    const good = listensToScans({ settled: () => Promise.resolve(true) })
    expect(await scansSettled()).toBe(true)
    const bad = listensToScans({ settled: () => Promise.resolve(false) })
    expect(await scansSettled()).toBe(false)
    for (const stop of [quiet, good, bad]) stop()
    expect(scansSettled()).toBeNull()
  })
})
