import { describe, it, expect } from 'bun:test'
import { decimalFieldText } from '../../../ui-shared/src/components/decimal-field-text'

/**
 * #1260: the text a `DecimalField` shows for a figure. Padded under the cursor, „0.12" came back as „0.1200" and the
 * keys still to come were taken as more decimals (`0.12003457`): while the field has the focus a figure is shown
 * plain, and it is padded once the field is left.
 */
describe('decimalFieldText (#1260)', () => {
  it('while the field has the focus, a figure is shown plain: never padded under the cursor', () => {
    expect(decimalFieldText(2.5, 8, { focused: true })).toBe('2.5')
    expect(decimalFieldText(2.5, 8, { minDecimals: 4, focused: true })).toBe('2.5')
    expect(decimalFieldText(0.12, 8, { minDecimals: 4, focused: true })).toBe('0.12')
    expect(decimalFieldText(12, 3, { focused: true })).toBe('12')
  })

  it('no figure is an empty field, with the focus or without', () => {
    expect(decimalFieldText(null, 8, { focused: true })).toBe('')
    expect(decimalFieldText(undefined, 8, { minDecimals: 4, focused: true })).toBe('')
    expect(decimalFieldText(null, 8)).toBe('')
    expect(decimalFieldText('', 3, { minDecimals: 2 })).toBe('')
  })

  it('a figure with more decimals than the field keeps is shown rounded, with the focus or without', () => {
    expect(decimalFieldText(0.123456789, 8, { focused: true })).toBe('0.12345679')
    expect(decimalFieldText(0.123456789, 8, { minDecimals: 4 })).toBe('0.12345679')
    expect(decimalFieldText(2.0005, 3)).toBe('2.001')
  })

  it('at rest: every decimal it keeps, or with minDecimals at least that many', () => {
    expect(decimalFieldText(2.5, 8, { minDecimals: 4 })).toBe('2.5000')
    expect(decimalFieldText(0.00012345, 8, { minDecimals: 4 })).toBe('0.00012345')
    expect(decimalFieldText(2.5, 3)).toBe('2.500')
    expect(decimalFieldText(2000.555, 3)).toBe('2000.555')
  })
})
