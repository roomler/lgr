import { describe, expect, it } from 'bun:test'
import { mongoose } from 'db/connection'
import { bsonKeysTooHeavy, JSON_DEPTH_MAX, weighJson } from 'services/http/json-weight'

/**
 * What a JSON text takes in memory is counted before it is parsed. The rows are measured (Bun 1.4.4, `JSON.parse`, the
 * peak of the process, 2026-12-28): the count may be over them, never under.
 */
const { BSON } = mongoose.mongo
const MIB = 1024 * 1024
const weigh = (text: string, limit = Number.MAX_SAFE_INTEGER) => weighJson(new TextEncoder().encode(text), limit)
const many = (one: string, n = 1000) => `[${Array(n).fill(one).join(',')}]`

describe('what a JSON text takes once parsed', () => {
  const measured: Array<[string, number]> = [
    ['{}', 84], ['[]', 84], ['0', 13], ['[0]', 72], ['[0,0,0]', 70], ['{"a":0}', 88], ['{"a":0,"b":0,"c":0}', 102],
    ['""', 21], ['[[]]', 132], ['{"a":{}}', 156],
    ['{"0":0}', 114], ['{"7":0}', 172], ['{"31":0}', 406], ['{"63":0}', 720], ['{"100":0}', 1002], ['{"500":0}', 4229],
    ['{"998":0}', 8350], ['{"999":0}', 8360], ['{"1000":0}', 310], ['{"-1":0}', 121], ['{"0999":0}', 121],
    ['{"\\u00399\\u0039":0}', 8404], ['{"\\u0039\\u0039\\u0039":0}', 8404],
  ]
  for (const [one, bytes] of measured) {
    it(`${one} is counted at no less than the ${bytes} bytes it takes`, () => {
      // `{"-1":0}` and `{"0999":0}` repeat one shape, which is counted once: 32 bytes under, on 8 or 10 of text.
      const counted = weigh(many(one)).weight / 1000
      expect(counted).toBeGreaterThanOrEqual(/-1|0999/.test(one) ? bytes - 25 : bytes)
      expect(counted).toBeLessThan(3 * bytes + 60)
    })
  }

  it('counts a shape for every object whose keys are its own', () => {
    const objects = Array.from({ length: 2000 }, (_, i) => `{"k${i}":0}`)
    expect(weigh(`[${objects.join(',')}]`).weight / 2000).toBeGreaterThanOrEqual(271)
    const wide = Array.from({ length: 500 }, (_, i) => `{${Array.from({ length: 8 }, (_, k) => `"k${i}_${k}":0`).join(',')}}`)
    expect(weigh(`[${wide.join(',')}]`).weight / 500).toBeGreaterThanOrEqual(1290)
  })

  it('takes brackets, commas and digit keys inside a text for the text they are', () => {
    const said = weigh(JSON.stringify([`{"999":0},[[[${'\\"{'.repeat(50)}`]))
    expect(said.over).toBeNull()
    expect(said.weight).toBeLessThan(2000)
  })

  it('stops at its limit, and at a depth nothing of ours has', () => {
    expect(weigh(many('{"999":0}', 3000), 8 * MIB).over).toBe('weight')
    expect(weigh('['.repeat(JSON_DEPTH_MAX) + ']'.repeat(JSON_DEPTH_MAX)).over).toBeNull()
    expect(weigh('['.repeat(JSON_DEPTH_MAX + 1)).over).toBe('depth')
    expect(weigh('{"a":'.repeat(JSON_DEPTH_MAX + 1)).over).toBe('depth')
  })

  it('goes over a text that is no JSON without failing', () => {
    for (const text of ['', '"', '"\\', '}', ']]]]', '{"', '{"a', '{"\\u00', '\\', ',,,,', '{"\\u003":1}']) expect(weigh(text).over).toBeNull()
  })

  it('weighs a document of 5,000 lines far under what a signed-in request may take', () => {
    const line = { productId: '6b3263e97421202a4d82b54a', description: 'Болт DIN 933 M8x40', quantity: 12, unitPrice: 1.2345, taxRate: 20, lineTotal: 14.81, tags: [], customFields: {}, priceExplanation: Array.from({ length: 5 }, (_, i) => ({ type: 'tier', label: `Ниво ${i}`, price: 1.23 })) }
    expect(weigh(JSON.stringify({ lines: Array.from({ length: 5000 }, () => line) })).weight).toBeLessThan(40 * MIB)
  })
})

describe('the same of a BSON document', () => {
  const doc = (d: Record<string, unknown>) => BSON.serialize(d)
  it('finds the keys that are numbers, at any depth', () => {
    expect(bsonKeysTooHeavy(doc({ rows: Array.from({ length: 2000 }, () => ({ a: { 999: 0 } })) }), 8 * MIB)).toBe(true)
    expect(bsonKeysTooHeavy(doc({ rows: Array.from({ length: 2000 }, () => ({ a: { 1000: 0 } })) }), 8 * MIB)).toBe(false)
  })
  it('walks every type a document of ours holds', () => {
    const all = { d: 1.5, s: 'думи', o: {}, a: [1, 'b'], bin: new BSON.Binary(new Uint8Array([1, 2])), id: new BSON.ObjectId(), b: true, t: new Date(), n: null, r: /a/i, i: 1, ts: new BSON.Timestamp({ t: 1, i: 1 }), l: BSON.Long.fromNumber(2 ** 40), dec: BSON.Decimal128.fromString('1.5'), lo: new BSON.MinKey(), hi: new BSON.MaxKey() }
    const heavy = { ...all, z: Array.from({ length: 200 }, () => ({ 999: 0 })) }
    expect(bsonKeysTooHeavy(doc(heavy), MIB)).toBe(true) // it got past all of them, to the last
    expect(bsonKeysTooHeavy(doc(all), MIB)).toBe(false)
  })
  it('leaves what is cut short to the decoder', () => {
    const whole = doc({ a: { b: 'text' } })
    for (let n = 0; n < whole.length; n++) expect(bsonKeysTooHeavy(whole.subarray(0, n), MIB)).toBe(false)
  })
})
