import { describe, it, expect } from 'bun:test'
import { foldSearchText, HOMOGLYPH_PAIRS, homoglyphPattern, searchKeywords, searchTextMatcher } from 'config/search-text'
import { buildProductSearchFilter, buildSearchFilter, legacyProductSearchFilter, PRODUCT_SEARCH_FIELD } from 'services/biz/search.utils'
import { joinedValue } from 'db/plugins/search-field'

/**
 * FR-33.2 (#933): one matcher for a typed search, in `config/search-text`. The server's product filter turns a word into
 * a pattern of look-alike classes; the stock count's line filter folds both sides to one letter. Both read the same
 * pairs, and this holds them to the same answers on a fixed word list.
 */

/** Articles as the server holds them: the fields, and the lowered mirrors `loweredFieldsPlugin` keeps. */
const ARTICLES = [
  { name: 'Болт М8х20 DIN 933', sku: 'PRD-0042', barcode: '3800123456789' }, // Cyrillic М and х
  { name: 'Болт M8x20 DIN 933 ZN', sku: 'PRD-0043', barcode: '3800123456796' }, // Latin M and x
  { name: 'Шайба М10 DIN 125', sku: 'РК-100', barcode: '' }, // a Cyrillic SKU
  { name: 'Гайка M8 DIN 934', sku: 'pk-200', barcode: '4006209000017' },
  { name: 'Анкер ТЕХНО 10x80', sku: 'ANK-1080', barcode: '' },
].map((a) => ({
  ...a,
  nameLower: a.name.toLocaleLowerCase('bg'),
  skuLower: a.sku.toLocaleLowerCase('bg'),
  barcodeLower: a.barcode.toLocaleLowerCase('bg'),
}))

const QUERIES = [
  'м8х20', 'm8x20', 'M8X20', 'М8Х20', 'болт', 'бoлт', 'БОЛТ din 933', 'din 933 zn', 'рк-100', 'pk-100', 'РК', 'pk',
  '380012', '3800123456796', 'шайба m10', 'гайка м8', 'техно', 'texho', 'TEXHO 10х80', 'xyz', 'болт 934', 'a', 'а',
  '  болт   м8  ', 'ank-1080', 'анк',
]

/** The few operators the search filters use, as MongoDB reads them. */
function matchesFilter(filter: Record<string, any>, doc: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$and') return (cond as Record<string, any>[]).every((f) => matchesFilter(f, doc))
    if (key === '$or') return (cond as Record<string, any>[]).some((f) => matchesFilter(f, doc))
    if (cond && typeof cond === 'object' && '$regex' in cond) {
      const value = doc[key]
      return typeof value === 'string' && new RegExp(cond.$regex, cond.$options ?? '').test(value)
    }
    throw new Error(`no reading of ${key} in this test`)
  })
}

const LOWERED = { name: 'nameLower', sku: 'skuLower', barcode: 'barcodeLower' }
const serverFinds = (q: string, a: (typeof ARTICLES)[number]) =>
  matchesFilter(buildSearchFilter(q, ['name', 'sku', 'barcode'], { lowered: LOWERED, homoglyphs: true, wordStarts: true }), a)
const joinedFinds = (q: string, a: (typeof ARTICLES)[number]) =>
  matchesFilter(buildProductSearchFilter(q, { complete: true }), {
    [PRODUCT_SEARCH_FIELD]: joinedValue(a, ['nameLower', 'skuLower', 'barcodeLower']),
  })
const screenFinds = (q: string, a: (typeof ARTICLES)[number]) => searchTextMatcher(q)!(`${a.name} ${a.sku} ${a.barcode}`)

describe('the search text matcher (FR-33.2)', () => {
  it('reads each look-alike pair as one letter, in either alphabet and either case', () => {
    expect(HOMOGLYPH_PAIRS).toHaveLength(12)
    for (const [lat, cyr] of HOMOGLYPH_PAIRS) {
      expect(foldSearchText(cyr)).toBe(lat)
      expect(foldSearchText(cyr.toLocaleUpperCase('bg'))).toBe(lat)
      expect(foldSearchText(lat.toUpperCase())).toBe(lat)
      expect(homoglyphPattern(lat)).toBe(`[${lat}${cyr}]`)
      expect(homoglyphPattern(cyr)).toBe(`[${lat}${cyr}]`)
    }
    // A letter with no look-alike stays itself.
    expect(foldSearchText('Шайба')).toBe('шaйбa')
  })

  it('needs every word, in any order', () => {
    expect(searchKeywords('  болт   м8  ')).toEqual(['болт', 'м8'])
    const m = searchTextMatcher('933 болт')!
    expect(m('Болт M8x20 DIN 933')).toBe(true)
    expect(m('Болт M8x20 DIN 934')).toBe(false)
  })

  it('an empty search tests nothing', () => {
    expect(searchTextMatcher('')).toBeNull()
    expect(searchTextMatcher('   ')).toBeNull()
    expect(searchTextMatcher(null)).toBeNull()
  })

  it('finds a Cyrillic name typed with Latin look-alikes, and the other way round', () => {
    expect(ARTICLES.filter((a) => screenFinds('m8x20', a)).map((a) => a.sku)).toEqual(['PRD-0042', 'PRD-0043'])
    expect(ARTICLES.filter((a) => screenFinds('pk-100', a)).map((a) => a.sku)).toEqual(['РК-100'])
    expect(ARTICLES.filter((a) => screenFinds('texho', a)).map((a) => a.sku)).toEqual(['ANK-1080'])
    expect(ARTICLES.filter((a) => screenFinds('380012', a)).map((a) => a.sku)).toEqual(['PRD-0042', 'PRD-0043'])
  })

  it('answers as the server’s product filter does, on every word and article of the list', () => {
    for (const q of [...QUERIES, ...SHORT_QUERIES]) {
      for (const a of [...ARTICLES, ...SHOP]) {
        const server = serverFinds(q, a)
        expect({ q, sku: a.sku, screen: screenFinds(q, a) }).toEqual({ q, sku: a.sku, screen: server })
        expect({ q, sku: a.sku, joined: joinedFinds(q, a) }).toEqual({ q, sku: a.sku, joined: server })
      }
    }
  })
})

/**
 * Owner, 2026-12-07: „L БОЛТ М12" found every М12 bolt. Each SKU of the shop begins `REGALPZ-`, whose „l" a one-letter
 * word matched anywhere, so the `L` filtered nothing and the search read as an OR. A word of one or two characters now
 * starts a word of the text (`wordStartPattern`).
 */
const SHOP = [
  { name: 'БОЛТ М12Х80 - DIN 933 - 8.8 - BL', sku: 'REGALPZ-06590', barcode: '' },
  { name: 'БОЛТ М12Х1.25Х40 - DIN 961 - 8.8 - ZN', sku: 'REGALPZ-06604', barcode: '' },
  { name: 'Анкерен болт L М12Х200', sku: 'REGALPZ-12001', barcode: '' },
  { name: 'L-БОЛТ М12Х150 - ZN', sku: 'REGALPZ-12002', barcode: '' },
  { name: 'НИТ AL 4Х10', sku: 'REGALPZ-20001', barcode: '' },
  { name: 'ВИНТ САМОНАРЕЗЕН 4.2Х19', sku: 'REGALPZ-30001', barcode: '3800000000012' },
  { name: 'ГАЙКА М6 - DIN 934', sku: 'REGALPZ-06123', barcode: '' },
].map((a) => ({
  ...a,
  nameLower: a.name.toLocaleLowerCase('bg'),
  skuLower: a.sku.toLocaleLowerCase('bg'),
  barcodeLower: a.barcode.toLocaleLowerCase('bg'),
}))

const SHORT_QUERIES = [
  'L БОЛТ М12', 'l болт м12', 'L', 'л', 'AL', 'ал', 'нит al', 'PZ', 'regalpz', 'REGALPZ-06590', '06590', '6590',
  '12', '80', 'х80', '12х80', 'м1', 'bl', 'zn', 'нарезен', '6', 'м6', 'м12 80', '1.25', '25', '8.8', 'k', 'б',
]

describe('a short word starts a word (owner, 2026-12-07)', () => {
  const finds = (q: string) => SHOP.filter((a) => joinedFinds(q, a)).map((a) => a.sku)

  it('„L БОЛТ М12" needs the L: the SKU prefix and the „BL" finish are not it', () => {
    expect(finds('L БОЛТ М12')).toEqual(['REGALPZ-12001', 'REGALPZ-12002'])
    expect(finds('l болт м12')).toEqual(['REGALPZ-12001', 'REGALPZ-12002'])
    // Every word must be there: without the L, every М12 bolt.
    expect(finds('БОЛТ М12')).toEqual(['REGALPZ-06590', 'REGALPZ-06604', 'REGALPZ-12001', 'REGALPZ-12002'])
  })

  it('a two-letter word the SKU prefix holds finds only the articles that hold it as a word', () => {
    expect(finds('AL')).toEqual(['REGALPZ-20001'])
    expect(finds('PZ')).toEqual([])
    // Typed whole, the prefix is a word of its own, and every article has it.
    expect(finds('regalpz')).toHaveLength(SHOP.length)
  })

  it('digits start where letters end: „12" and „80" find М12Х80, but no SKU that only holds them inside a number', () => {
    expect(finds('12')).toEqual(['REGALPZ-06590', 'REGALPZ-06604', 'REGALPZ-12001', 'REGALPZ-12002'])
    expect(finds('80')).toEqual(['REGALPZ-06590'])
    expect(finds('м12 80')).toEqual(['REGALPZ-06590'])
    // „6" starts a number in „М6"; inside „06590", „961" or „06604" it starts nothing.
    expect(finds('6')).toEqual(['REGALPZ-06123'])
    expect(finds('м6')).toEqual(['REGALPZ-06123'])
  })

  it('a longer word still matches inside a word and a number', () => {
    expect(finds('12х80')).toEqual(['REGALPZ-06590'])
    expect(finds('нарезен')).toEqual(['REGALPZ-30001'])
    expect(finds('6590')).toEqual(['REGALPZ-06590'])
    expect(finds('06590')).toEqual(['REGALPZ-06590'])
  })

  it('the screens answer the same on their own rows', () => {
    const m = searchTextMatcher('L БОЛТ М12')!
    expect(m('БОЛТ М12Х80 - DIN 933 - 8.8 - BL REGALPZ-06590')).toBe(false)
    expect(m('L-БОЛТ М12Х150 - ZN REGALPZ-12002')).toBe(true)
  })
})

/**
 * Owner, 2026-12-08: the tariff code is matched from its start. A customs code reads chapter → heading → subheading, so
 * „7318" finds 73181552 and „1000" no longer finds 82051000. Written in groups („8205 10 00"), a group's start counts too.
 * The joined field holds it after its own mark (`db/plugins/search-field#SEARCH_FIELD_START_MARK`).
 */
const TARIFFED = [
  { name: 'Болт М8х20 DIN 933', sku: 'REGALPZ-00001', tariffCode: '73181552' },
  { name: 'Клещи', sku: 'REGALPZ-00002', tariffCode: '82051000' },
  { name: 'Клещи комбинирани', sku: 'REGALPZ-00003', tariffCode: '8205 10 00' },
  { name: 'Вентил 1000', sku: 'REGALPZ-01000', tariffCode: '84813099' },
  { name: 'Шайба М10', sku: 'REGALPZ-00005', tariffCode: '' },
].map((a) => ({
  ...a,
  nameLower: a.name.toLocaleLowerCase('bg'),
  skuLower: a.sku.toLocaleLowerCase('bg'),
  tariffCodeLower: a.tariffCode.toLocaleLowerCase('bg'),
}))

describe('the tariff code is matched from its start (owner, 2026-12-08)', () => {
  // The model's parts: no category since 2026-12-08 (owner).
  const PARTS = ['nameLower', 'skuLower', 'barcodeLower', 'descriptionLower']
  const joined = (q: string, a: (typeof TARIFFED)[number]) =>
    matchesFilter(buildProductSearchFilter(q, { complete: true }), { [PRODUCT_SEARCH_FIELD]: joinedValue(a, PARTS, ['codeLower'], ['tariffCodeLower']) })
  const perField = (q: string, a: (typeof TARIFFED)[number]) => matchesFilter(legacyProductSearchFilter(q), a)
  const finds = (q: string) => TARIFFED.filter((a) => joined(q, a)).map((a) => a.sku.slice(-5))

  it('a start finds the code, a middle does not', () => {
    expect(finds('7318')).toEqual(['00001'])
    expect(finds('731815')).toEqual(['00001'])
    expect(finds('73181552')).toEqual(['00001'])
    expect(finds('1552')).toEqual([])
    expect(finds('181552')).toEqual([])
    expect(finds('8481')).toEqual(['01000'])
    expect(finds('3099')).toEqual([])
  })

  it('„1000" finds what holds it elsewhere, never the middle of 82051000', () => {
    expect(finds('1000')).toEqual(['01000'])
    expect(finds('клещи 1000')).toEqual([])
    expect(finds('8205')).toEqual(['00002', '00003'])
    expect(finds('клещи 8205')).toEqual(['00002', '00003'])
  })

  it('a code written in groups is found by each group, typed as written', () => {
    expect(finds('8205 10 00')).toEqual(['00003'])
    expect(finds('8205 10')).toEqual(['00003'])
    expect(finds('820510')).toEqual(['00002'])
  })

  it('answers as the per-field search does, on every word and article of the list', () => {
    const words = ['7318', '731815', '73181552', '1552', '181552', '15', '52', '73', '7', '8481', '3099', '1000', '00', '10',
      '8205', '820510', '8205 10', '8205 10 00', '10 00', 'клещи 1000', 'болт 7318', 'м8х20 7318', 'm10', 'regalpz', '01000']
    for (const q of words) {
      for (const a of TARIFFED) expect({ q, sku: a.sku, joined: joined(q, a) }).toEqual({ q, sku: a.sku, joined: perField(q, a) })
    }
  })
})

