import { describe, expect, it } from 'bun:test'
import { roundMoney } from 'config/pos-totals'
import { discountMoved, netPriceOf, type PricedBill, type PricedLine } from 'services/biz/bill-net-price'

/** #1782: what a bill charges for one of a line once its discounts are off. */

const at20 = (net: number) => ({ taxTotal: roundMoney(net * 0.2), total: roundMoney(net + roundMoney(net * 0.2)) })
const prices = (bill: PricedBill) => bill.lines!.map(netPriceOf(bill))
/** What the goods are worth in all: a line no discount touches at its price as it stands. */
const worth = (bill: PricedBill) => {
  const of = netPriceOf(bill)
  return bill.lines!.reduce((s, l) => s + l.quantity! * (of(l) ?? l.unitPrice!), 0)
}

describe('what a line costs after the discounts of its bill', () => {
  it('no discount: no line is touched, whatever the total says', () => {
    expect(prices({ lines: [{ quantity: 3, unitPrice: 1.2143 }], discountTotal: 0, ...at20(3.5) })).toEqual([undefined])
    expect(prices({ lines: [{ quantity: 3, unitPrice: 1.2143, discount: 0 }] })).toEqual([undefined])
    expect(netPriceOf({})({ quantity: 1, unitPrice: 2 })).toBeUndefined()
  })

  it("a line's own, and only on that line", () => {
    expect(prices({ lines: [{ quantity: 10, unitPrice: 6, discount: 10 }, { quantity: 3, unitPrice: 1.2143 }], discountTotal: 6, ...at20(57.64) })).toEqual([5.4, undefined])
    // A bill that keeps no header figure of it, or no header at all.
    expect(prices({ lines: [{ quantity: 10, unitPrice: 6, discount: 10 }] })).toEqual([5.4])
  })

  it('of the whole bill, where its total takes it: every line by its worth', () => {
    const lines = [{ quantity: 10, unitPrice: 6 }, { quantity: 1, unitPrice: 40 }]
    expect(prices({ lines, discountTotal: 10, ...at20(90) })).toEqual([5.4, 36])
    expect(prices({ lines, discountTotal: 10, ...at20(100) })).toEqual([undefined, undefined])
    // Read from a file, its lines' prices are net already.
    expect(prices({ lines, discountTotal: 0, ...at20(90) })).toEqual([undefined, undefined])
  })

  it('lines that are net already and name the percent too: not taken off again (#1784, L1)', () => {
    const lines = [{ quantity: 10, unitPrice: 5.4, discount: 10 }, { quantity: 1, unitPrice: 20 }]
    expect(prices({ lines, ...at20(74) })).toEqual([undefined, undefined])
    expect(prices({ lines, discountTotal: 6, ...at20(74) })).toEqual([undefined, undefined])
    // The total takes it off: the prices are before it. And a bill that says no total: as its lines say.
    expect(prices({ lines, discountTotal: 5.4, ...at20(68.6) })).toEqual([4.86, undefined])
    expect(prices({ lines })).toEqual([4.86, undefined])
  })

  it('of the whole bill beside an advance taken off: the goods bear the discount, not the advance (#1784, L2)', () => {
    const of = (advance: number, discount: number) =>
      prices({ lines: [{ quantity: 10, unitPrice: 10 }, { quantity: 1, unitPrice: advance }], discountTotal: discount, ...at20(100 + advance - discount) })
    expect(of(-95, 4)).toEqual([9.6, undefined])
    expect(of(-50, 10)).toEqual([9, undefined])
    expect(of(-90, 10)).toEqual([9, undefined])
    expect(of(-12, 10)).toEqual([9, undefined])
  })

  it('both: the line first, then the whole', () => {
    const bill = { lines: [{ quantity: 10, unitPrice: 10, discount: 20 }, { quantity: 10, unitPrice: 2 }], discountTotal: 30, ...at20(90) }
    expect(prices(bill)).toEqual([7.2, 1.8])
  })

  it('a hundred percent is free, more is no less than free, and a line of nothing says nothing', () => {
    expect(prices({ lines: [{ quantity: 2, unitPrice: 6, discount: 100 }, { quantity: 2, unitPrice: 6, discount: 130 }, { quantity: 0, unitPrice: 6, discount: 10 }] })).toEqual([0, 0, undefined])
  })

  it("the goods' worth is the bill's net to the cent, for lines rounded and not", () => {
    let cents = 0
    for (const rounds of [false, true]) for (let i = 1; i <= 400; i++) {
      const lines: PricedLine[] = [
        { quantity: (i % 7) + 1, unitPrice: +(0.1 + i * 0.3137).toFixed(4), discount: (i % 9) + 1.5 },
        { quantity: (i % 5) + 1, unitPrice: +(0.2 + i * 0.0719).toFixed(4), discount: i % 4 },
      ]
      const base = lines.map(l => (rounds ? roundMoney(l.quantity! * l.unitPrice!) : l.quantity! * l.unitPrice!))
      const off = lines.map((l, n) => (rounds ? roundMoney(base[n]! * l.discount! / 100) : base[n]! * l.discount! / 100))
      const whole = i % 3 ? 0 : 0.11
      const discountTotal = roundMoney(off[0]! + off[1]! + whole)
      const net = roundMoney(roundMoney(base[0]! + base[1]!) - discountTotal)
      const bill = { lines, roundsLines: rounds, discountTotal, ...at20(net) }
      if (roundMoney(base[0]! - off[0]! + base[1]! - off[1]! - whole) !== net) cents++
      expect(roundMoney(worth(bill))).toBe(net)
    }
    expect(cents).toBeGreaterThan(20)
  })

  it('a bill that rounds its lines charges each line its rounded net', () => {
    const lines = [{ quantity: 3, unitPrice: 1.115, discount: 7 }, { quantity: 4, unitPrice: 0.4555, discount: 3 }]
    expect(prices({ lines, roundsLines: true, discountTotal: 0.28, ...at20(4.89) })).toEqual([1.04, 0.4425])
  })

  it('a total that is far from its lines is another matter: the discount alone comes off', () => {
    expect(prices({ lines: [{ quantity: 10, unitPrice: 6, discount: 10 }], discountTotal: 6, ...at20(70) })).toEqual([5.4])
  })
})

describe('whether a discount moved', () => {
  const one = (discount: number, extra: object = {}) => ({ lines: [{ productId: 'a', warehouseId: 'w', quantity: 10, unitPrice: 6, discount }], ...extra })
  it('is told by article and warehouse', () => {
    expect(discountMoved(one(10), one(10), 'w')).toBe(false)
    expect(discountMoved(one(10), one(20), 'w')).toBe(true)
    expect(discountMoved(one(10), one(20), 'other')).toBe(false)
    expect(discountMoved(one(0), one(0, { discountTotal: 6, ...at20(54) }), 'w')).toBe(true)
  })
})
