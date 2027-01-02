import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PERCENT_DECIMALS, PRICE_DECIMALS, PRICE_MIN_DECIMALS, FISCAL_QTY_DECIMALS, cascadeTiers, followsPurchasePrice, formatFixed, formatPriceText,
  formatQtyText, formatUpTo, marginOver, markFollowers, parseTyped, plainFigure, readFigure, readPrice, priceAtMargin, roundPercent, roundPrice, roundTo, roundLevel,
  LEVEL_DECIMALS, QTY_DECIMALS,
} from 'ui-shared/composables/price-precision'
import { cascadePurchasePrice, seedFromProduct } from 'ui-shared/composables/gr-product-update'

/**
 * A price keeps eight decimals and so does a line's quantity (#1254, owner, 2026-12-15: "price and qty forms allow up
 * to 8 decimal places in all the number controls"); four and three until then (owner, 2026-11-12: 0.0472 is a
 * fastener's price). A margin keeps three (2000.555). The product form rounded a price to the cent and a margin to a
 * tenth before that, so a tier recomputed from a purchase price of 0.0472 at 25 % was stored as 0.06, and the goods
 * receipt's cascade, which kept four decimals, disagreed with it.
 */

describe('how many decimals', () => {
  it('a price and a quantity keep eight, a stock level as many, a margin three (#1254)', () => {
    expect([PRICE_DECIMALS, QTY_DECIMALS, LEVEL_DECIMALS, PERCENT_DECIMALS]).toEqual([8, 8, 8, 3])
    expect(roundPrice(0.04723)).toBe(0.04723)
    expect(roundPrice(0.00012345)).toBe(0.00012345)
    expect(roundPrice(0.000123454)).toBe(0.00012345)
    expect(roundPrice(0.000123455)).toBe(0.00012346)
    expect(roundPrice(12345.678912345)).toBe(12345.67891235)
    expect(roundPercent(2000.5554)).toBe(2000.555)
    expect(roundPercent(12.3456)).toBe(12.346)
  })

  it('a price shows four at least (D-5), and a fiscal device prints three of a quantity', () => {
    expect(PRICE_MIN_DECIMALS).toBe(4)
    expect(FISCAL_QTY_DECIMALS).toBe(3)
  })
})

describe('formatUpTo: a price or a quantity as a print writes it (#1254)', () => {
  it('a price: four decimals at least, eight at most, the figure rounded as it is written', () => {
    expect([formatPriceText(12.5), formatPriceText(0.0472), formatPriceText(0.04723), formatPriceText(0)]).toEqual(['12.5000', '0.0472', '0.04723', '0.0000'])
    expect([formatPriceText(0.00012345), formatPriceText(0.000123455), formatPriceText(1234.123456789)]).toEqual(['0.00012345', '0.00012346', '1234.12345679'])
  })

  it('a quantity: as many decimals as it has, up to eight, and no crumb of arithmetic', () => {
    expect([formatQtyText(16), formatQtyText(2.5), formatQtyText(0.125), formatQtyText(0.12345678)]).toEqual(['16', '2.5', '0.125', '0.12345678'])
    expect([formatQtyText(1.123456789), formatQtyText(0.1 + 0.2), formatQtyText(-2.5), formatQtyText(-1e-12)]).toEqual(['1.12345679', '0.3', '-2.5', '0'])
  })

  it('no figure is empty, never "NaN"', () => {
    for (const v of [null, undefined, '', 'abc', Number.NaN]) expect(formatUpTo(v, 8, 4)).toBe('')
  })
})

describe('roundTo: the figure as it is written', () => {
  it('a half goes away from zero, where toFixed rounds the double under it', () => {
    // The trap this replaces: the double nearest 2.00005 lies just below it (2.00004999999999988…).
    expect([(2.00005).toFixed(4), (0.50005).toFixed(4), (2000.5555).toFixed(3)]).toEqual(['2.0000', '0.5000', '2000.555'])
    expect([roundTo(2.00005, 4), roundTo(0.50005, 4), roundTo(2000.5555, 3)]).toEqual([2.0001, 0.5001, 2000.556])
    // Where the double lies above the half, both agree.
    expect([(1.00005).toFixed(4), roundTo(1.00005, 4)]).toEqual(['1.0001', 1.0001])
    expect(roundTo(1.005, 2)).toBe(1.01)
    expect(roundTo(-2.00005, 4)).toBe(-2.0001)
    expect([roundTo(2.5, 0), roundTo(-2.5, 0)]).toEqual([3, -3])
  })

  it('the noise of binary arithmetic is not a decimal', () => {
    expect(roundPercent(74.07000000000001)).toBe(74.07)
    expect(roundPrice(0.1 + 0.2)).toBe(0.3)
    expect(roundPrice(0.05899999999999999)).toBe(0.059)
  })

  it('what is no number is 0, and the answer is never -0', () => {
    for (const v of [undefined, null, '', 'abc', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect({ v: String(v), rounded: roundTo(v, 4) }).toEqual({ v: String(v), rounded: 0 })
    }
    expect(Object.is(roundTo(-0.00001, 4), 0)).toBe(true)
    expect(Object.is(roundTo(-0, 4), 0)).toBe(true)
  })

  it('a figure printed with an exponent is rounded as the double it is', () => {
    expect(roundTo(1e-7, 4)).toBe(0)
    expect(roundTo(1.5e21, 4)).toBe(1.5e21)
    // A code scanned over „10" in a quantity: 15 digits, which 8 places would shift past 1e21.
    expect([roundTo(103809958169491, 8), roundTo(-1e13, 8), roundTo(1e19, 2), roundTo(9999999999999.5, 8)]).toEqual([103809958169491, -1e13, 1e19, 9999999999999.5])
  })

  it('reads a number handed over as text', () => {
    expect(roundTo('12.34567', 4)).toBe(12.3457)
  })
})

describe('roundLevel: a stock level keeps eight places (#1245, six until #1254)', () => {
  it('the crumbs of a running sum go, and what a shop holds stays', () => {
    // The level of the bolt on 2026-12-15: 1040.74 less a dispatch of 1000, then an adjustment of −40.74.
    expect(1040.74 - 1000).not.toBe(40.74)
    expect(roundLevel(1040.74 - 1000)).toBe(40.74)
    expect(1040.74 - 1000 - 40.74).toBe(7.105427357601002e-15)
    expect(roundLevel(1040.74 - 1000 - 40.74)).toBe(0)
    expect(roundLevel(0.1 + 0.2)).toBe(0.3)
    // A real level of five places (an import of August): kept.
    expect(roundLevel(2.38024)).toBe(2.38024)
    // As many places as a line's quantity, so a sum of lines loses nothing.
    expect(LEVEL_DECIMALS).toBeGreaterThanOrEqual(QTY_DECIMALS)
    expect(roundLevel(0.12345678 + 0.00000001)).toBe(0.12345679)
    expect(roundLevel(1000000.12345678 - 0.00000001)).toBe(1000000.12345677)
  })

  it('a crumb below zero is 0, never -0, which a screen prints as "-0"', () => {
    expect(Object.is(roundLevel(-7.105427357601002e-15), 0)).toBe(true)
    expect(roundLevel(-40.74000000000001)).toBe(-40.74)
    expect(roundLevel(undefined)).toBe(0)
  })
})

describe('formatFixed: what a field shows at rest', () => {
  it('every decimal, the trailing zeros too', () => {
    expect(formatFixed(0.053, 4)).toBe('0.0530')
    expect(formatFixed(12, 4)).toBe('12.0000')
    expect(formatFixed(2000.555, 3)).toBe('2000.555')
    expect(formatFixed(0, 3)).toBe('0.000')
  })

  it('rounds the decimal value, never its float noise, and so does every print and sheet amount (#1420)', async () => {
    // 0.05 × 1.1 + 0.022 × 5 is 0.165, which a double holds as 0.16499999999999998.
    const sum = 0.05 * 1.1 + 0.022 * 5
    expect(sum).toBe(0.16499999999999998)
    expect([formatFixed(sum, 2), formatFixed(-sum, 2)]).toEqual(['0.17', '-0.17'])
    expect(formatFixed(3.575, 2)).toBe('3.58')
    const { formatCurrency } = await import('reporting/excel/base.excel')
    const { money } = await import('reporting/pdf/line-format')
    expect([formatCurrency(sum), formatCurrency(3.575), money(sum)]).toEqual(['0.17', '3.58', '0.17'])
  })

  it('a figure with more decimals is shown rounded, and a tiny negative one as zero', () => {
    expect(formatFixed(0.04723, 4)).toBe('0.0472')
    expect(formatFixed(-0.00001, 4)).toBe('0.0000')
  })

  it('no figure is an empty field, never "NaN"', () => {
    for (const v of [null, undefined, '', 'abc', Number.NaN]) expect(formatFixed(v, 4)).toBe('')
  })
})

describe('parseTyped: what was typed', () => {
  it('a number, with a point or a comma', () => {
    expect([parseTyped('12.5'), parseTyped('12,5'), parseTyped(' 7 '), parseTyped('12.'), parseTyped(3)]).toEqual([12.5, 12.5, 7, 12, 3])
  })

  it('nothing, or no number, is null', () => {
    expect([parseTyped(''), parseTyped(null), parseTyped(undefined), parseTyped('abc'), parseTyped(Number.NaN)]).toEqual([null, null, null, null, null])
  })
})

// The price a person types on a sales document line (PriceCombobox). Until 2026-11-12 it read the text with `Number`,
// so "12,5" was NaN and the typed price was dropped without a word.
describe('readFigure: one reader for every field a figure is typed in (#1882)', () => {
  it('thousands apart by a space, a narrow one or an apostrophe, and by both signs', () => {
    for (const text of ['1 234,50', '1 234.50', '1\u00a0234,50', '1\u202f234,50', "1'234.50", '1’234,50', '1.234,50', '1,234.50', ' 1234,50 ']) {
      expect([text, readFigure(text)]).toEqual([text, 1234.5])
    }
    expect([readFigure('1 234'), readFigure('12 345 678,9'), readFigure('1.234.567,5'), readFigure('-1.234,50'), readFigure('1.234,')]).toEqual([1234, 12345678.9, 1234567.5, -1234.5, 1234])
  })

  it('one sign is a decimal point, three figures behind it too: a quantity of 1.234 kg', () => {
    expect([readFigure('1.234'), readFigure('1,234'), readFigure('12,'), readFigure(',5'), readFigure('-0,75'), readFigure('1e3'), readFigure(3)]).toEqual([1.234, 1.234, 12, 0.5, -0.75, 1000, 3])
  })

  it('nothing is null, and text that is no figure NaN, never the one for the other', () => {
    expect([readFigure(''), readFigure('  '), readFigure(null), readFigure(undefined)]).toEqual([null, null, null, null])
    for (const text of ['3,,50', '12.50лв', '1.234.567', '1,23,456.5', '1234,567.50', '1 23', '1 2345', "1 234'567", '0.123,45', '1.234,50,', '-', '.', '1e', 'abc', '0x10', 'Infinity', '10 €', Number.NaN]) {
      expect([text, readFigure(text)]).toEqual([text, Number.NaN])
    }
  })

  it('plainFigure writes it as a number field takes it, its zeros kept', () => {
    expect([plainFigure('1.234,50'), plainFigure('1 234,50'), plainFigure('1,234.'), plainFigure('2,50'), plainFigure('3,,50')]).toEqual(['1234.50', '1234.50', '1234.', '2.50', null])
  })
})

describe('readPrice: a price typed on a line', () => {
  it('a comma is a decimal point: "12,5" is 12.5, as "12.5" is', () => {
    expect([readPrice('12,5'), readPrice('12.5'), readPrice(' 0,0472 '), readPrice('7')]).toEqual([12.5, 12.5, 0.0472, 7])
  })

  it("an offered price's name after the dash is not part of the figure", () => {
    expect([readPrice('10.00 — Selling price'), readPrice('9,90 — Цена 3')]).toEqual([10, 9.9])
  })

  it('nothing, no number, or a figure under zero is no price', () => {
    expect([readPrice(''), readPrice(null), readPrice('abc'), readPrice('-1'), readPrice('— Selling price')]).toEqual([null, null, Number.NaN, Number.NaN, null])
  })

  it('zero is a price (a line given away), and a number is taken as it is', () => {
    expect([readPrice('0'), readPrice(0), readPrice(12.5)]).toEqual([0, 0, 12.5])
  })
})

describe('a price and its margin over the purchase price', () => {
  it('a tier that follows the purchase price is the price plus its margin, to eight decimals (four until #1254)', () => {
    expect(priceAtMargin(0.0472, 12.345)).toBe(0.05302684) // 0.053 at four
    expect(priceAtMargin(0.0472, 25)).toBe(0.059) // the form stored 0.06
    expect(priceAtMargin(10, 25)).toBe(12.5)
    expect(priceAtMargin(0.0472, 0)).toBe(0.0472)
    expect(priceAtMargin(0.5, 0.01)).toBe(0.50005) // 0.5001 at four
    expect(priceAtMargin(0.123456785, 0)).toBe(0.12345679) // a half, up
    expect(priceAtMargin(0.00012345, 33.333)).toBe(0.00016460) // 0.000164599…
  })

  it('a price fixed by hand shows its margin to three decimals', () => {
    expect(marginOver(0.0472, 0.053)).toBe(12.288) // 12.28813…
    expect(marginOver(10, 12.5)).toBe(25)
    expect(marginOver(10, 5)).toBe(-50)
    expect(marginOver(3, 63.01665)).toBe(2000.555)
  })

  it('no purchase price, no margin', () => {
    expect([marginOver(0, 5), marginOver(null, 5), marginOver('', 5), marginOver(undefined, 5)]).toEqual([0, 0, 0, 0])
  })
})

describe('the goods receipt gives the article the price the product form gives it', () => {
  it('the cascade of a new purchase price rounds a following tier with the form\'s own rule', () => {
    const product = {
      _id: 'p1', purchasePrice: 10, sellingPrice: 15,
      priceTiers: [
        { name: 'Цена 1', percent: 12.345, finalPrice: 11.2345, manualOverride: false },
        { name: 'Цена 2', percent: 0.01, finalPrice: 10.001, manualOverride: false },
      ],
    }
    const line: any = { productId: 'p1', ...seedFromProduct(product) }
    cascadePurchasePrice(line, 0.5)
    expect(line.priceTiers.map((t: any) => t.finalPrice)).toEqual([priceAtMargin(0.5, 12.345), priceAtMargin(0.5, 0.01)])
    expect(line.priceTiers.map((t: any) => t.finalPrice)).toEqual([0.561725, 0.50005])
  })
})

describe('which tiers a change of the purchase price moves', () => {
  const tier = (percent: number, finalPrice: number, manualOverride = false) => ({ percent, finalPrice, manualOverride })

  it('a tier follows when it is the purchase price plus its margin, to the cent, and is not fixed by hand', () => {
    expect(followsPurchasePrice(tier(25, 12.5), 10)).toBe(true)
    // Stored by the form before 2026-11-12, rounded to the cent: 0.0472 at 25 % is 0.059, kept as 0.06.
    expect(followsPurchasePrice(tier(25, 0.06), 0.0472)).toBe(true)
    expect(followsPurchasePrice(tier(25, 12.51), 10)).toBe(false)
    // Fixed by hand, even at exactly its margin.
    expect(followsPurchasePrice(tier(25, 12.5, true), 10)).toBe(false)
  })

  it('a slot the backfill filled does not: the selling price at a margin of 0', () => {
    expect(followsPurchasePrice(tier(0, 15), 10)).toBe(false)
    // Nor one of an article that has no purchase price yet.
    expect(followsPurchasePrice(tier(0, 15), 0)).toBe(false)
    // A new article's empty slots do: nothing at no purchase price.
    expect(followsPurchasePrice(tier(0, 0), 0)).toBe(true)
    expect(followsPurchasePrice(tier(0, 0), undefined)).toBe(true)
  })

  it('the purchase price moves: a follower to its margin over the new one, a fixed tier\'s margin, any other nothing', () => {
    const tiers = [
      { name: 'follows', ...tier(25, 12.5) },
      { name: 'fixed', ...tier(100, 20, true) },
      { name: 'backfilled', ...tier(0, 15) },
      { name: 'imported', ...tier(10, 14.2) },
    ]
    markFollowers(tiers, 10)
    expect(tiers.map((t: any) => t.followsPurchase)).toEqual([true, false, false, false])
    cascadeTiers(tiers, 8)
    expect(tiers.map(t => [t.name, t.finalPrice, t.percent])).toEqual([
      ['follows', 10, 25],
      ['fixed', 20, 150],
      ['backfilled', 15, 0],
      ['imported', 14.2, 10],
    ])
    // Again, from the new price: what followed still follows, what did not still does not.
    cascadeTiers(tiers, 0.0472)
    expect(tiers.map(t => t.finalPrice)).toEqual([0.059, 20, 15, 14.2])
    // No purchase price moves nothing.
    cascadeTiers(tiers, 0)
    cascadeTiers(tiers, undefined)
    expect(tiers.map(t => t.finalPrice)).toEqual([0.059, 20, 15, 14.2])
  })

  it('a new article: its empty slots follow the purchase price typed first, as they always did', () => {
    const tiers = [{ ...tier(0, 0) }, { ...tier(0, 0) }]
    markFollowers(tiers, 0)
    cascadeTiers(tiers, 6)
    expect(tiers.map(t => t.finalPrice)).toEqual([6, 6])
  })
})

describe('the product form computes with the one rule', () => {
  // ONE form for the Products page and the New Product dialog of a document line (2026-12-14): its logic, its tabs, and
  // the page, which keeps its edits for later.
  const read = (rel: string) => readFileSync(join(import.meta.dir, '../../..', rel), 'utf8')
  const logic = read('ui-shared/src/composables/product-form/useProductForm.ts')
  const tabs = read('ui-shared/src/components/product-form/ProductFormTabs.vue')
  const page = read('web/src/modules/inventory/views/ProductFormView.vue')
  const dialog = read('ui-shared/src/components/product-form/NewProductDialog.vue')

  it('moves its tiers by the shared cascade, and notes on load which of them follow', () => {
    expect(logic).toMatch(/function recomputeTiersFromPurchase\(\) \{\s*cascadeTiers\(priceTiers\.value, form\.purchasePrice\)\s*\}/)
    expect(logic).toContain('markFollowers(priceTiers.value, product?.purchasePrice)')
    // The tiers are part of what the form holds, so an edit of a tier alone is an unsaved change.
    expect(page).toContain('priceTiers: priceTiers.value }),')
  })

  const pricing = tabs.slice(tabs.indexOf('<v-tabs-window-item value="pricing">'), tabs.indexOf('<!-- Inventory Settings -->'))

  it('rounds nothing by itself', () => {
    for (const text of [logic, tabs, page, dialog]) expect(text).not.toMatch(/toFixed\(/)
    expect(logic).toContain("from '../price-precision'")
  })

  it('every price and margin on the pricing tab is a DecimalField with its decimals named', () => {
    expect(pricing.length).toBeGreaterThan(0)
    const all = pricing.match(/<DecimalField[\s\S]*?\/>/g) ?? []
    // Two figures there are no price and no margin (#1882): the tax rate, and the quantity a tier starts at.
    const plain = all.filter(f => /v-model="(form\.taxRate|tier\.minQuantity)"/.test(f))
    expect(plain).toHaveLength(2)
    const fields = all.filter(f => !plain.includes(f))
    // Top: purchase, selling, its margin, the read-only margin. Table: the two base rows (3 fields) and a tier's two.
    expect(fields.length).toBe(9)
    for (const f of fields) expect(f).toMatch(/:decimals="(PRICE_DECIMALS|PERCENT_DECIMALS)"/)
    // No price is left on a plain number field with a step of a cent.
    expect(pricing).not.toMatch(/step="0\.0?1"/)
  })

  it('the tiers begin with the article\'s two base prices, on the models of the fields above', () => {
    const table = pricing.slice(pricing.indexOf('<tbody>'))
    const purchase = table.slice(table.indexOf('data-testid="tier-base-purchase"'), table.indexOf('data-testid="tier-base-selling"'))
    const selling = table.slice(table.indexOf('data-testid="tier-base-selling"'), table.indexOf('data-testid="tier-row"'))
    expect(purchase).toContain('v-model="form.purchasePrice"')
    expect(purchase).toContain('@update:model-value="onPurchasePriceChange"')
    expect(selling).toContain('v-model="form.sellingPrice"')
    expect(selling).toContain('@update:model-value="onSellingPriceChange"')
    expect(selling).toContain('v-model="sellingPricePercent"')
    // Shown to whoever sees the field above (FR-27.6, FR-27.11.D).
    expect(table).toMatch(/<tr v-if="seesCosts"[^>]*data-testid="tier-base-purchase"/)
    expect(table).toMatch(/<tr v-if="seesSelling"[^>]*data-testid="tier-base-selling"/)
  })
})
