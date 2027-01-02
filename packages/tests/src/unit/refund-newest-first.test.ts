import { describe, expect, it } from 'bun:test'
import { devicesThatCite, onOtherDevice, whyNoCitation } from 'services/biz/cash-register/payment-receipt.service'
import { drawOn, newestFirst } from 'services/biz/cash-register/refund-budget'

/** #1852: which receipt a refund draws on first is the same every time, and the newest: by its moment, then by its id. */
const receipt = (id: string, createdAt: string | undefined, device = 'ED1') => ({
  _id: id, ...(createdAt ? { createdAt: new Date(createdAt) } : {}), lines: [{ taxRate: 20, lineTotal: 10, taxAmount: 2 }], total: 12,
  register: { fiscalReceiptNumber: '1', fiscalDeviceNumber: device, fiscal: { state: 'printed', mode: 'fiscal' } },
})
// One second (6b346d23), the ids' counter begun again from zero between the two: as on CI.
const older = receipt('6b346d23e543cde5d7ffffa3', '2026-12-30T02:32:03.690Z', 'ED1')
const newer = receipt('6b346d23e543cde5d700000a', '2026-12-30T02:32:03.740Z', 'ED2')

describe('the newest receipt first (#1852)', () => {
  it('by the moment, whatever the ids say, for the money and for the device alike', () => {
    for (const cited of [[older, newer], [newer, older]]) {
      expect(newestFirst(cited)).toEqual([newer, older])
      expect(drawOn(new Map([[20, 1]]), cited)?.cited).toBe(newer)
      expect(devicesThatCite(cited)).toEqual(['ED2', 'ED1'])
    }
  })

  it('two of one millisecond: by the id, in whatever order they were read', () => {
    const [a, b] = ['6b346d23e543cde5d7000001', '6b346d23e543cde5d7000002'].map(id => receipt(id, '2026-12-30T02:32:03.690Z'))
    expect([newestFirst([a, b]), newestFirst([b, a])]).toEqual([[b, a], [b, a]])
  })

  it('one a person brought has no moment of its own: the second its invoice\'s id says', () => {
    const brought = receipt('6b346d22e543cde5d7ffffff', undefined)
    expect(newestFirst([brought, older, newer])).toEqual([newer, older, brought])
  })

  it('a refusal names them in that order too: the device to connect first, and the receipt whose number is missing', () => {
    const noNumber = (r: any) => ({ ...r, type: 'payment_receipt', register: { ...r.register, fiscalReceiptNumber: 'unknown' } })
    const [a, b] = [noNumber(older), noNumber(newer)]
    for (const turned of [false, true]) {
      const inTurn = <T>(two: T[]) => (turned ? [...two].reverse() : two)
      const elsewhere: any = onOtherDevice(inTurn([older, newer, { ...older, _id: '6b346d22e543cde5d7000001' }]))
      expect([elsewhere.body.deviceNumbers, elsewhere.message.includes('on device ED2, ED1.')]).toEqual([['ED2', 'ED1'], true])
      expect(whyNoCitation({ cited: inTurn([a, b]), uncitable: [], doubt: null, printing: false, invoice: null } as any)).toEqual({ reason: 'no_number', receipt: b })
    }
  })
})
