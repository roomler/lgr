import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { MAX_PIXELS, pageWithoutRules, withoutRules } from 'services/biz/doc-import/scan-rules'

/**
 * #1529: the ruled lines of a scanned table are taken out before tesseract reads the page. The pictures are
 * drawn here, so what is a rule and what is a letter is known to the pixel. What tesseract then reads of a
 * whole invoice: `integration/local-extract.flow.test.ts`.
 */

const W = 900
const H = 700
type Box = [x: number, y: number, w: number, h: number]

class Page {
  readonly g = new Uint8Array(W * H).fill(255)
  fill(ink: number, ...boxes: Box[]): this {
    for (const [x, y, w, h] of boxes) for (let j = y; j < y + h; j++) this.g.fill(ink, j * W + x, j * W + x + w)
    return this
  }
  /** A rule across that falls by one pixel every `every`: a page that lies askew. */
  slope(x: number, y: number, w: number, thick: number, every: number): this {
    for (let i = 0; i < w; i++) this.fill(40, [x + i, y + Math.trunc(i / every), 1, thick])
    return this
  }
  copy(): Page {
    const p = new Page()
    p.g.set(this.g)
    return p
  }
}

/** What is in a photograph, always the same. */
function noise(page: Page, x: number, y: number, w: number, h: number): Page {
  let seed = 1
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) { seed = (seed * 48271) % 2147483647; page.g[j * W + i] = seed & 255 }
  return page
}

function done<T>(work: Generator<void, T>): T {
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}
/** Every pixel that is not as in `wanted`, the first few by place. */
function wrong(page: Page, wanted: Page): string[] {
  const out: string[] = []
  page.g.forEach((v, i) => { if (v !== wanted.g[i]) out.push(`${i % W},${Math.trunc(i / W)}: ${v}, not ${wanted.g[i]}`) })
  return out.length > 5 ? [...out.slice(0, 5), `${out.length} in all`] : out
}

const LINES_ACROSS: Box[] = [100, 160, 220, 280].map(y => [80, y, 700, 4])
const LINES_DOWN: Box[] = [80, 300, 520, 776].map(x => [x, 100, 4, 184])
/** The strokes of a figure 1, a minus, a decimal comma, an E. */
const one = (x: number, y: number): Box[] => [[x, y, 5, 33]]
const minus = (x: number, y: number): Box[] => [[x, y, 14, 4]]
const comma = (x: number, y: number): Box[] => [[x, y, 5, 11]]
const e = (x: number, y: number): Box[] => [[x, y, 5, 33], [x, y, 22, 5], [x, y + 14, 20, 4], [x, y + 28, 22, 5]]

describe('the ruled lines of a scan', () => {
  it('both readers have the same file: a master and lgrai.app read a page alike', () => {
    const packages = join(import.meta.dir, '..', '..', '..')
    expect(readFileSync(join(packages, 'services', 'src', 'biz', 'doc-import', 'scan-rules.ts'), 'utf8'))
      .toBe(readFileSync(join(packages, 'ocr-server', 'src', 'scan-rules.ts'), 'utf8'))
  })

  it('go, to the last pixel of every corner, and nothing in the cells does', () => {
    const text = new Page().fill(0, ...one(120, 115), ...e(320, 115), ...minus(540, 190), ...one(560, 175), ...comma(600, 200), ...e(700, 235))
    const page = text.copy().fill(40, ...LINES_ACROSS, ...LINES_DOWN)
    expect(done(withoutRules(page.g, W, H))).toBe(8)
    expect(wrong(page, text)).toEqual([])
  })

  it('go when only the lines across are there, thin and grey, on a shaded header too', () => {
    const text = new Page().fill(210, [80, 40, 700, 60]).fill(0, ...e(120, 50), ...one(400, 115))
    const page = text.copy().fill(130, [80, 70 + 25, 700, 2], [80, 160, 700, 2])
    expect(done(withoutRules(page.g, W, H))).toBe(2)
    expect(wrong(page, text)).toEqual([])
  })

  it('go when the page lies askew, and the letters where a rule was before do not', () => {
    // The feet of the letters stand where the rule began, two hundred pixels further on.
    const text = new Page()
    for (let x = 330; x < 760; x += 30) text.fill(0, ...e(x, 100 - 30))
    const page = text.copy().slope(80, 100, 700, 4, 25)
    expect(done(withoutRules(page.g, W, H))).toBe(1)
    expect(wrong(page, text)).toEqual([])
  })

  it('leave a letter, a minus and a comma that touch them: only the rule\'s own band goes', () => {
    // The comma and the E stand on the rule below them, the minus runs into the one beside it.
    const text = new Page().fill(0, ...e(320, 160 - 33), ...comma(400, 160 - 11), ...minus(524, 130), [600, 153, 20, 7])
    const page = text.copy().fill(40, ...LINES_ACROSS, ...LINES_DOWN)
    done(withoutRules(page.g, W, H))
    expect(wrong(page, text)).toEqual([])
  })

  it('leave a letter whose one leg stands on them: the rule does not go on into the letter', () => {
    // A д: a leg on the rule, and from it a bar a few pixels above.
    const text = new Page().fill(0, [400, 151, 5, 9], [405, 151, 30, 4])
    const page = text.copy().fill(40, [80, 160, 700, 4])
    expect(done(withoutRules(page.g, W, H))).toBe(1)
    expect(wrong(page, text)).toEqual([])
  })

  it('end where they end: a figure right below one stays', () => {
    const text = new Page().fill(0, ...one(300, 562))
    const page = text.copy().fill(40, [300, 50, 4, 500])
    expect(done(withoutRules(page.g, W, H))).toBe(1)
    expect(wrong(page, text)).toEqual([])
  })

  it('leave a stroke that crosses one whole: the tail of a p through an underline', () => {
    const text = new Page().fill(0, ...e(150, 300), [200, 310, 5, 40])
    const page = text.copy().fill(0, [140, 337, 300, 3])
    expect(done(withoutRules(page.g, W, H))).toBe(1)
    expect(wrong(page, text)).toEqual([])
  })

  it('the sides of a box one row high go with it, and a letter as high does not', () => {
    const text = new Page().fill(0, ...one(200, 110), ...one(600, 300))
    const page = text.copy().fill(40, [80, 100, 700, 4], [80, 150, 700, 4], [80, 100, 4, 54], [776, 100, 4, 54])
    expect(done(withoutRules(page.g, W, H))).toBe(4)
    expect(wrong(page, text)).toEqual([])
  })

  for (const [what, boxes] of [
    ['a column of ones in small print', Array.from({ length: 16 }, (_, i): Box => [300, 40 + i * 36, 5, 25])],
    ['a dash, a row of dashes and a row of dots', [[100, 100, 78, 5], ...Array.from({ length: 12 }, (_, i): Box => [100 + i * 60, 200, 45, 4]), ...Array.from({ length: 80 }, (_, i): Box => [100 + i * 8, 300, 4, 4])]],
    ['a heading\'s letter as high as three rows', [[100, 60, 22, 180], [100, 60, 120, 22]]],
    ['a black bar, and one as thick as a heading\'s stroke', [[80, 100, 700, 40], [80, 300, 700, 20]]],
  ] as [string, Box[]][]) {
    it(`${what} is none: the page stays as it is`, () => {
      const page = new Page().fill(0, ...boxes)
      const before = page.copy()
      expect(done(withoutRules(page.g, W, H))).toBe(0)
      expect(wrong(page, before)).toEqual([])
    })
  }

  it('a photograph stays as it is', () => {
    const page = noise(new Page(), 0, 0, W, H)
    const before = page.copy()
    expect(done(withoutRules(page.g, W, H))).toBe(0)
    expect(wrong(page, before)).toEqual([])
  })
})

describe('the page tesseract is given', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgr-scan-rules-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  /** The page as `pdftoppm -png` writes one: red, green and blue, each row by another of PNG's five filters. */
  function png(name: string, page: Page, w = W, h = H): string {
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data])
      const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
      length.writeUInt32BE(data.length)
      sum.writeUInt32BE(crc32(body))
      return Buffer.concat([length, body, sum])
    }
    const line = W * 3
    const at = (x: number, y: number) => (x < 0 || y < 0 ? 0 : page.g[y * W + Math.trunc(x / 3)])
    const raw = Buffer.alloc((line + 1) * H)
    for (let y = 0; y < H; y++) {
      raw[y * (line + 1)] = y % 5
      for (let x = 0; x < line; x++) {
        const [left, up, corner] = [at(x - 3, y), at(x, y - 1), x < 3 ? 0 : at(x - 3, y - 1)]
        const near = [left, up, corner].reduce((p, q) => (Math.abs(left + up - corner - q) < Math.abs(left + up - corner - p) ? q : p))
        raw[y * (line + 1) + 1 + x] = at(x, y) - [0, left, up, (left + up) >> 1, near][y % 5]
      }
    }
    const head = Buffer.alloc(13)
    head.writeUInt32BE(w, 0)
    head.writeUInt32BE(h, 4)
    head.set([8, 2, 0, 0, 0], 8)
    const data = deflateSync(raw)
    const file = join(dir, name)
    writeFileSync(file, Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', data.subarray(0, 100)), chunk('IDAT', data.subarray(100)), chunk('IEND', Buffer.alloc(0))]))
    return file
  }

  it('is a grey copy without the rules', () => {
    const text = noise(new Page().fill(90, ...e(320, 115), ...one(120, 115)), 700, 500, 100, 100)
    const page = png('ruled.png', text.copy().fill(40, ...LINES_ACROSS, ...LINES_DOWN))
    const out = done(pageWithoutRules(page))
    expect(out).toBe(`${page}.pgm`)
    const bytes = readFileSync(out)
    const head = `P5\n${W} ${H}\n255\n`
    expect(bytes.toString('latin1', 0, head.length)).toBe(head)
    const read = new Page()
    read.g.set(bytes.subarray(head.length))
    expect(wrong(read, text)).toEqual([])
  })

  it('is the page itself, untouched, when it has none', () => {
    const page = png('plain.png', new Page().fill(0, ...e(320, 115)))
    const before = readFileSync(page)
    expect(done(pageWithoutRules(page))).toBe(page)
    expect(readFileSync(page).equals(before)).toBe(true)
  })

  it('is the page itself when it is larger than an A3, which is not even read', () => {
    const page = png('large.png', new Page().fill(40, ...LINES_ACROSS), MAX_PIXELS / 1000 + 1, 1000)
    // Cut off after its header: reading it would throw, as it does for a page of any other size.
    writeFileSync(page, readFileSync(page).subarray(0, 60))
    const small = png('small.png', new Page())
    writeFileSync(small, readFileSync(small).subarray(0, 60))
    expect(() => done(pageWithoutRules(small))).toThrow()
    expect(done(pageWithoutRules(page))).toBe(page)
  })
})
