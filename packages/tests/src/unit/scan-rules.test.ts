import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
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

// The two-layer pages below are drawn and read by the hundred.
setDefaultTimeout(60_000)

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
    const page = text.copy().slope(80, 100, 700, 4, 25).slope(80, 200, 700, 4, 25)
    expect(done(withoutRules(page.g, W, H))).toBe(2)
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
    const page = text.copy().fill(40, [80, 160, 700, 4], [80, 240, 700, 4])
    expect(done(withoutRules(page.g, W, H))).toBe(2)
    expect(wrong(page, text)).toEqual([])
  })

  it('end where they end: a figure right below one stays', () => {
    const text = new Page().fill(0, ...one(300, 562))
    const page = text.copy().fill(40, [300, 50, 4, 500])
    expect(done(withoutRules(page.g, W, H))).toBe(1)
    expect(wrong(page, text)).toEqual([])
  })

  it('leave a stroke that crosses one whole: the tail of a p', () => {
    const text = new Page().fill(0, ...e(150, 300), [200, 310, 5, 40])
    const page = text.copy().fill(0, [140, 337, 500, 3], [140, 250, 500, 3])
    expect(done(withoutRules(page.g, W, H))).toBe(2)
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

/**
 * Text and rules as two layers, so what is ink of which is known to the pixel. Both are drawn 4 × 4 finer than a pixel,
 * lie askew and are blurred as a scanner does it. ⚠ A figure that reads right and is wrong is worse than one that is not
 * read: what the text has outside a rule's band stays, at every distance from the rule. The same over the faces and sizes
 * of a real machine is a script run by hand (its table: the pull request of #1529).
 */
describe('not one pixel of a figure goes with a rule', () => {
  type Glyph = '0' | '1' | '2' | '4' | '5' | '7' | 'l' | ','
  const T = 5
  /** A figure 20 × 33 by its strokes, from its top left corner. */
  const GLYPHS: Record<Glyph, Box[]> = {
    0: [[0, 0, T, 33], [15, 0, T, 33], [0, 0, 20, T], [0, 28, 20, T]],
    1: [[9, 0, T, 33], [2, 3, 8, T]],
    2: [[0, 0, 20, T], [15, 0, T, 16], [0, 14, 20, T], [0, 14, T, 19], [0, 28, 20, T]],
    4: [[2, 0, T, 22], [0, 18, 20, T], [13, 0, T, 33]],
    5: [[0, 0, 20, T], [0, 0, T, 16], [0, 14, 20, T], [15, 14, T, 19], [0, 28, 20, T]],
    7: [[0, 0, 20, T], [10, 4, T, 29]],
    l: [[8, 0, 4, 33]],
    ',': [[8, 28, T, 11]],
  }
  const text = (s: string, x: number, y: number) => [...s].flatMap((c, i) => GLYPHS[c as Glyph].map(([a, b, w, h]): Box => [x + 24 * i + a, y + b, w, h]))

  interface Layers { w: number; h: number; text: Uint8Array; rules: Uint8Array; page: Uint8Array }
  function layers(w: number, h: number, words: Box[], rules: Box[], angle: number, blur: boolean): Layers {
    const [sin, cos] = [Math.sin((angle * Math.PI) / 180), Math.cos((angle * Math.PI) / 180)]
    const draw = (boxes: Box[]) => {
      const ink = new Float64Array(w * h)
      for (const [bx, by, bw, bh] of boxes) {
        const corners = [[bx, by], [bx + bw, by], [bx, by + bh], [bx + bw, by + bh]].map(([x, y]) => [x * cos - y * sin, x * sin + y * cos])
        if (!angle) {
          for (let y = by; y < by + bh && y < h; y++) ink.fill(1, y * w + bx, y * w + Math.min(w, bx + bw))
          continue
        }
        const [xs, ys] = [corners.map(c => c[0]), corners.map(c => c[1])]
        for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.max(...ys) && y < h; y++) {
          for (let x = Math.max(0, Math.floor(Math.min(...xs))); x <= Math.max(...xs) && x < w; x++) {
            let hit = 0
            for (let q = 0; q < 16; q++) {
              const [px, py] = [x + ((q & 3) + 0.5) / 4, y + ((q >> 2) + 0.5) / 4]
              const [u, v] = [px * cos + py * sin, py * cos - px * sin]
              if (u >= bx && u < bx + bw && v >= by && v < by + bh) hit++
            }
            ink[y * w + x] = Math.max(ink[y * w + x], hit / 16)
          }
        }
      }
      if (!blur) return ink
      const [side, middle] = [0.2, 0.6]
      for (const step of [1, w]) {
        const was = ink.slice()
        for (let i = w; i < w * h - w; i++) ink[i] = middle * was[i] + side * (was[i - step] + was[i + step])
      }
      return ink
    }
    const [a, b] = [draw(words), draw(rules)]
    const grey = (of: (i: number) => number) => {
      const g = new Uint8Array(w * h)
      for (let i = 0; i < g.length; i++) g[i] = Math.round(255 * of(i))
      return g
    }
    return { w, h, text: grey(i => 1 - a[i]), rules: grey(i => 1 - b[i]), page: grey(i => (1 - a[i]) * (1 - b[i])) }
  }

  /** What is gone of the text where no rule is, by place, and which part of the rules is still there. */
  function took(l: Layers): { lost: string[]; left: number; rules: number } {
    const out = l.page.slice()
    const rules = done(withoutRules(out, l.w, l.h))
    const lost: string[] = []
    let [all, left] = [0, 0]
    for (let i = 0; i < out.length; i++) {
      if (l.rules[i] >= 250 && l.text[i] < 128 && out[i] - l.page[i] > 48) lost.push(`${i % l.w},${Math.trunc(i / l.w)}`)
      if (l.rules[i] < 100 && l.text[i] > 250) { all++; if (out[i] < 180) left++ }
    }
    return { lost: lost.slice(0, 5), left: all ? left / all : 0, rules }
  }

  const [WIDE, LEFT, RIGHT] = [520, 24, 496]
  /** Rows of figures `gap` below one rule and above the next. */
  function table(kind: 'box' | 'grid' | 'lines' | 'double', gap: number, thick: number, pad: number, words = ['1240,50', '0,12']): { words: Box[]; rules: Box[]; h: number } {
    const rows = kind === 'box' ? 1 : 3
    const pitch = 33 + 2 * gap + thick
    const at = (i: number) => 24 + pitch * i
    const across = Array.from({ length: rows + 1 }, (_, i): Box => [LEFT, at(i), RIGHT - LEFT, thick])
    if (kind === 'double') across.push([LEFT, at(rows) + thick + 3, RIGHT - LEFT, thick])
    const down = kind === 'box' ? [LEFT, RIGHT - thick] : kind === 'grid' ? [LEFT, 258, RIGHT - thick] : []
    return {
      words: Array.from({ length: rows }, (_, i) => [...text(words[0], LEFT + thick + pad, at(i) + thick + gap), ...text(words[1], RIGHT - thick - pad - 24 * words[1].length, at(i) + thick + gap)]).flat(),
      rules: [...across, ...down.map((x): Box => [x, at(0), thick, at(rows) - at(0) + thick])],
      h: at(rows) + 60,
    }
  }

  /** How many of the 12 pages with 1 or 2 px between figure and rule keep a rule: no more than now. */
  const TIGHT = { box: 4, grid: 4, lines: 4, double: 4 }
  for (const kind of ['box', 'grid', 'lines', 'double'] as const) {
    it(`${kind}: at 0 to 8 px from the figures, straight and askew, sharp and soft, 1 to 6 px thick`, () => {
      const wrong: string[] = []
      const stayed: string[] = []
      let tight = 0
      let n = 0
      for (let gap = 0; gap <= 8; gap++) {
        for (const angle of [0, 0.35, 0.7]) {
          for (const blur of [false, true]) {
            const thick = [1, 2, 3, 4, 6][n++ % 5]
            const t = table(kind, gap, thick, n % 2 ? 12 : gap)
            const { lost, left } = took(layers(WIDE, t.h, t.words, t.rules, angle, blur))
            if (lost.length) wrong.push(`gap ${gap}, ${angle}°, ${blur ? 'soft' : 'sharp'}, ${thick} px: ${lost.join(' ')}`)
            if ((gap === 1 || gap === 2) && left > 0.05) tight++
            // They do go: from 2 px on, on a soft page from 3, but for what a blur makes of a line one pixel thick.
            if (gap >= (blur ? 3 : 2) && thick > 1 && left > 0.05) stayed.push(`gap ${gap}, ${angle}°, ${blur ? 'soft' : 'sharp'}, ${thick} px: ${left}`)
          }
        }
      }
      expect(wrong).toEqual([])
      expect(stayed).toEqual([])
      expect(tight).toBe(TIGHT[kind])
    })
  }

  it('a comma whose tail stands in a rule takes no part of the rule for its own', () => {
    const whole: string[] = []
    for (const thick of [3, 6]) {
      for (let gap = 2; gap <= 7; gap++) {
        for (const angle of [0.2, 0.35, 0.5, 0.7]) {
          const t = table('lines', gap, thick, 12, [',1,2,4,', ',5,,'])
          const { lost, left } = took(layers(WIDE, t.h, t.words, t.rules, angle, false))
          if (lost.length || left > 0.05) whole.push(`${thick} px, gap ${gap}, ${angle}°: ${left} ${lost.join(' ')}`)
        }
      }
    }
    expect(whole).toEqual([])
  })

  it('a 1 and an l between two rules are no side of a box, at any distance, where a side would stand too', () => {
    const wrong: string[] = []
    for (const word of ['1', 'l', '1l1']) {
      for (let gap = 0; gap <= 9; gap++) {
        for (const at of [LEFT, LEFT + 60, 380]) {
          for (const blur of [false, true]) {
            const pitch = 33 + 2 * gap + 4
            // The l lies on the very column a side has.
            const words = text(word, at - (word === 'l' ? 8 : 0), 28 + gap)
            const { lost } = took(layers(WIDE, pitch + 60, words, [[LEFT, 24, RIGHT - LEFT, 4], [LEFT, 24 + pitch, RIGHT - LEFT, 4]], 0, blur))
            if (lost.length) wrong.push(`${word} at ${at}, ${gap} px${blur ? ', soft' : ''}: ${lost.join(' ')}`)
          }
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('a column of ones that stand from rule to rule is no rule', () => {
    for (const gap of [0, 1, 2]) {
      const pitch = 33 + 2 * gap + 4
      const rules = Array.from({ length: 6 }, (_, i): Box => [LEFT, 24 + pitch * i, RIGHT - LEFT, 4])
      const words = Array.from({ length: 5 }, (_, i) => text('1', 120, 28 + gap + pitch * i)).flat()
      expect({ gap, lost: took(layers(WIDE, 24 + pitch * 6, words, rules, 0, false)).lost }).toEqual({ gap, lost: [] })
    }
  })

  const box = (h: number, ...down: Box[]): Box[] => [[LEFT, 24, RIGHT - LEFT, 4], [LEFT, 24 + h, RIGHT - LEFT, 4], ...down]
  const side = (x: number, h: number, thick = 4, short = 0): Box => [x, 24, thick, h + 4 - short]
  const of = (words: Box[], rules: Box[], blur = false) => { const { rules: n, lost } = took(layers(WIDE, Math.max(...rules.map(([, y, , h]) => y + h)) + 60, words, rules, 0, blur)); return lost.length ? lost : n }

  it('the two sides that close a box go; one alone, one that is thicker and one that stops short keep the box', () => {
    const words = text('1240,50', 200, 38)
    expect(of(words, box(53, side(LEFT, 53), side(RIGHT - 4, 53)))).toBe(4)
    expect(of(words, box(53, side(LEFT, 53)))).toBe(0)
    expect(of(words, box(53, side(LEFT, 53, 7), side(RIGHT - 7, 53, 7)))).toBe(0)
    for (const gap of [1, 7]) expect(of(words, box(53, side(LEFT, 53, 4, gap + 4)))).toBe(0)
    // Further off it is not a side at all, but something that stands in the row.
    expect(of(words, box(53, side(LEFT, 53, 4, 8 + 4)))).toBe(2)
    // One soft pixel short, both of them: as near as two letters come.
    expect(of(words, box(53, side(LEFT, 53, 4, 5), side(RIGHT - 4, 53, 4, 5)), true)).toBe(0)
  })

  it('two strokes blacker than the rules they stand between, or thinner, are letters', () => {
    for (const [wide, thick, ink] of [[5, 4, 40], [3, 6, 0]]) {
      const page = new Page().fill(0, ...e(320, 110), [80, 100 + thick, wide, 50 - thick], [780 - wide, 100 + thick, wide, 50 - thick]).fill(ink, [80, 100, 700, thick], [80, 150, 700, thick])
      const before = page.copy()
      expect(done(withoutRules(page.g, W, H))).toBe(0)
      expect(wrong(page, before)).toEqual([])
    }
  })

  it('ones that stand on black bars are no rule, seen through the bars', () => {
    const bars = Array.from({ length: 6 }, (_, i): Box => [LEFT, 24 + 49 * i, RIGHT - LEFT, 16])
    expect(of(Array.from({ length: 5 }, (_, i) => [[120, 40 + 49 * i, 5, 33] as Box]).flat(), bars)).toBe(0)
  })

  it('the sides of a table go where its header is shaded as where it is not', () => {
    const text = new Page().fill(210, [80, 100, 700, 50]).fill(0, ...e(320, 109), ...e(320, 159))
    const page = text.copy().fill(40, ...[100, 150, 200].map((y): Box => [80, y, 700, 4]), ...[80, 300, 776].map((x): Box => [x, 100, 4, 104]))
    expect(done(withoutRules(page.g, W, H))).toBe(6)
  })

  it('a line between two cells of one row goes only when it stands above the print', () => {
    const cells = (h: number, y: number) => of([...text('1240,50', 60, 28 + y), ...text('0,12', 330, 28 + y)], box(h, side(LEFT, h), side(RIGHT - 4, h), side(270, h)))
    expect(cells(65, 14)).toBe(5)
    expect(cells(65, 9)).toBe(5)
    expect(cells(65, 8)).toBe(0)
    // Beside nothing at all it may be a letter.
    expect(of([], box(65, side(270, 65)))).toBe(0)
  })

  it('a table may have one row with cells of its own, and thicker lines around it', () => {
    const t = table('grid', 14, 4, 12)
    const h = 33 + 28 + 4
    expect(of(t.words, [...t.rules.slice(0, 4).map(([x, y, w]): Box => [x, y, w, 4]), ...[LEFT, RIGHT - 7].map((x): Box => [x, 24, 7, 3 * h + 4])])).toBe(6)
    expect(of(t.words, [...t.rules.slice(0, 4), side(LEFT, 3 * h), side(RIGHT - 4, 3 * h), [300, 24 + 2 * h, 4, h + 4]])).toBe(7)
  })

  it('a line that belongs to no table stays: an underline, a double one, two of two amounts', () => {
    const words = text('1240,50', 100, 40)
    expect(of(words, [[96, 75, 400, 4]])).toBe(0)
    expect(of(words, [[96, 75, 400, 4], [96, 82, 400, 4]])).toBe(0)
    expect(of(words, [[96, 75, 180, 4], [96, 150, 180, 4]])).toBe(0)
    expect(of(words, [[96, 75, 400, 4], [96, 150, 400, 4]])).toBe(2)
    expect(of(words, [[96, 75, 400, 4], [16, 150, 503, 4]])).toBe(0)
  })

  /** Three rows whose tops are `over` px below the rule above them (less than 0: in it), with a comma that stays clear. */
  const hanging = (kind: 'lines' | 'grid', over: number, thick: number, words = ['7240,50', '70,12', '5']): { words: Box[]; rules: Box[]; h: number } => {
    const pitch = thick + over + 33 + 14
    const at = (i: number) => 24 + pitch * i
    const down = kind === 'grid' ? [LEFT, 258, RIGHT - thick] : []
    return {
      words: [0, 1, 2].flatMap(i => words.flatMap((s, c) => text(s, [44, 290, 440][c], at(i) + thick + over))),
      rules: [...[0, 1, 2, 3].map((i): Box => [LEFT, at(i), RIGHT - LEFT, thick]), ...down.map((x): Box => [x, at(0), thick, at(3) - at(0) + thick])],
      h: at(3) + 60,
    }
  }

  it('figures whose tops touch a rule or hang into it keep it and its table: a 7 without its bar is a 1', () => {
    const wrong: string[] = []
    for (const kind of ['lines', 'grid'] as const) {
      for (const [thick, blur, angle] of [[4, false, 0], [4, true, 0], [6, true, 0.35], [3, false, 0.35], [8, false, 0]] as const) {
        for (let deep = 0; deep <= 7; deep++) {
          const t = hanging(kind, -deep, thick)
          const n = took(layers(WIDE, t.h, t.words, t.rules, angle, blur)).rules
          // Touching and askew it may be a pixel off; from one pixel in there is no doubt.
          if (n && (deep || !angle)) wrong.push(`${kind}, ${thick} px, ${deep} in, ${angle}°${blur ? ', soft' : ''}: ${n} gone`)
        }
        const t = hanging(kind, 3, thick)
        const n = took(layers(WIDE, t.h, t.words, t.rules, angle, blur)).rules
        if (n !== t.rules.length) wrong.push(`${kind}, ${thick} px, 3 clear, ${angle}°${blur ? ', soft' : ''}: ${n} gone`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('one row whose figures hang in keeps the whole table, two single ones in a row of many do not', () => {
    const [t, thick] = [hanging('lines', 6, 4, ['7240,505050']), 4]
    const gone = (words: Box[]) => took(layers(WIDE, t.h, [...t.words, ...words], t.rules, 0, false)).rules
    const second = t.rules[1][1] + thick
    expect(gone([])).toBe(4)
    // Three figures of a cell of their own, two pixels in.
    expect(gone(text('777', 370, second - 2))).toBe(0)
    // A tall bracket on both sides of an amount, and the tail of a comma that comes through the rule.
    const two = hanging('lines', 6, 4, ['12,50', '50505050'])
    expect(took(layers(WIDE, two.h, [...two.words, [36, second - 1, 4, 44], [166, second - 1, 4, 44]], two.rules, 0, false)).rules).toBe(4)
    expect(gone([0, 1, 2, 3].map((i): Box => [60 + 24 * i, second - 8, 5, 9]))).toBe(4)
    // Three of a long name's fifteen letters: its accents.
    const long = hanging('lines', 6, 4, ['7240,5050505050'])
    expect(took(layers(WIDE, long.h, [...long.words, ...[2, 5, 9].map((i): Box => [44 + 24 * (i + 1), second - 1, 5, 8])], long.rules, 0, false)).rules).toBe(4)
  })

  it('figures of 6 points that hang in keep the rule too, though little of them shows below it', () => {
    // Sevens 18 px high, with nothing in the row that reaches lower.
    const small = (over: number): number => {
      const [thick, pitch] = [4, 4 + 18 + 20]
      const at = (i: number) => 24 + pitch * i
      const sevens = [0, 1, 2].flatMap(i => [60, 300, 440].flatMap(x => [0, 1, 2, 3].flatMap((k): Box[] => {
        const [l, y] = [x + 14 * k, at(i) + thick + over]
        return [[l, y, 11, 3], [l + 7, y, 3, 18]]
      })))
      return took(layers(WIDE, at(3) + 60, sevens, [0, 1, 2, 3].map((i): Box => [LEFT, at(i), RIGHT - LEFT, thick]), 0, false)).rules
    }
    expect([-7, -6, -5, -4, -3].map(small)).toEqual([0, 0, 0, 0, 0])
    expect(small(6)).toBe(4)
  })

  it('in a frame with one amount a single figure that hangs in keeps the frame', () => {
    const frame = box(65, side(LEFT, 65), side(RIGHT - 4, 65))
    const low = text('12,4', 200, 42)
    expect(of(low, frame)).toBe(4)
    expect(of([...low, [320, 26, 5, 49], [320, 26, 20, 5]], frame)).toBe(0)
  })

  it('a column of ones as high as a heading\'s is no rule, thicker than the rules they stand between', () => {
    // 90 px, 30 points, and no higher letter stands so from rule to rule.
    const rules = [0, 1, 2, 3].map((i): Box => [LEFT, 24 + 94 * i, RIGHT - LEFT, 4])
    expect(took(layers(WIDE, 400, [0, 1, 2].map((i): Box => [200, 28 + 94 * i, 9, 90]), rules, 0, false))).toEqual({ lost: [], left: 1, rules: 0 })
  })

  it('a line through the figures stays: a price struck out is no price', () => {
    for (const thick of [2, 4, 6]) {
      const t = table('lines', 10, thick, 20)
      const y = 24 + thick + 10 + 11
      const through = took(layers(WIDE, t.h, t.words, [...t.rules, [LEFT, y, RIGHT - LEFT, thick]], 0, false))
      expect({ thick, rules: through.rules, lost: through.lost }).toEqual({ thick, rules: 4, lost: [] })
      // Joined to a table by its sides it keeps the table: half of one reads worse than all of it.
      const g = table('grid', 10, thick, 20)
      expect(took(layers(WIDE, g.h, g.words, [...g.rules, [LEFT, y, RIGHT - LEFT, thick]], 0, false)).rules).toBe(0)
    }
  })
})

describe('a page that would take too long', () => {
  it('is left as it was: a comb, which has a table below it', () => {
    /** Rows of strokes from rule to rule, each a possible side of a box, and four lines of a table. */
    const comb = (rows: number) => {
      const [w, h] = [2400, 30 * rows + 300]
      const g = new Uint8Array(w * h).fill(255)
      for (let y = 0; y < 30 * rows + 2; y++) for (let x = 40; x < w - 40; x++) if (y % 30 < 2 || (x + 7 * Math.trunc(y / 30)) % 17 < 2) g[y * w + x] = 0
      for (let i = 0; i < 4; i++) for (let y = 0; y < 4; y++) g.fill(0, (30 * rows + 80 + 60 * i + y) * w + 100, (30 * rows + 80 + 60 * i + y) * w + 1000)
      const before = g.slice()
      return { rules: done(withoutRules(g, w, h)), same: Buffer.compare(g, before) === 0 }
    }
    expect(comb(4)).toEqual({ rules: 4, same: false })
    expect(comb(20)).toEqual({ rules: 0, same: true })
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
