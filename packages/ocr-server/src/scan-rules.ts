/**
 * The ruled lines of a scanned page, taken out before tesseract reads it (#1529).
 *
 * ⚠ TWO COPIES, the same to the byte: `packages/ocr-server/src/scan-rules.ts` (the cloud's image holds only
 * its own folder) and `packages/services/src/biz/doc-import/scan-rules.ts`. `unit/scan-rules.test.ts`
 * fails when they differ: a master and lgrai.app must read one page alike.
 *
 * `--psm 6` keeps each row of an invoice on one line, but it reads the page as one block of text and so
 * never looks for lines: a table's rules stay in the picture and its figures come out as others. (Modes 3
 * and 4 look for them and leave bits, which then read as digits: 20871 became 1120871.)
 *
 * A rule is a dark stroke at most {@link MAX_THICK} px thick on whatever ground it lies, unbroken and nearly
 * straight for {@link MIN_LENGTH} px, half an inch: no letter, dash or minus is. Where a letter touches one
 * only the rule's own band goes, and where a stroke crosses one the stroke stays whole.
 * The same arithmetic everywhere, so every platform makes the same picture. All figures are pixels at 300 dpi.
 */
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const MAX_THICK = 14
const MIN_LENGTH = 150
/** Darker than the ground on both sides by this much. */
const CONTRAST = 48
/** What is left of a rule at its soft edge is still this much darker. */
const EDGE = 12
/** A shorter one is a rule too when it stands between two rules: the side of a box one row high. */
const MIN_BOX_SIDE = 32
/** Rows without the stroke that a chain may step over: another rule, a bold letter that stands on this one. */
const MAX_STEP = 40
/** A stroke that is missing for longer has ended: what follows is a letter below it. */
const MAX_LIGHT = 3
/** An A3 page has 17.4 million. A larger one is a photograph's size in points: left as it is. */
export const MAX_PIXELS = 20_000_000
/** A page of print has under 200 000 strokes. One with more than this is a photograph: left as it is. */
const MAX_RUNS = 2_000_000
/** How many rows are looked at between two breaths. */
const BREATH = 200

/** Where the rules lie, and where something crosses one: these bits for those that run across, the next two for those that run down. */
const CROSSED = 1
const BAND = 2
const DOWN = 2

/** One rule, along the rows it runs through: where it lies in each, and what is there. */
interface Rule { first: number; from: Int32Array; to: Int32Array; what: Uint8Array }
const ALONE = 0
const TOUCHED = 1
const UNDER = 2
const LIGHT = 3
const END = 4

/** The dark strokes of a row that are thin across it: a one-dimensional closing, less the row itself. */
function thinRuns(g: Uint8Array, at: number, w: number, wide: Uint8Array, a: Uint8Array, b: Uint8Array, runs: Int32Array): number {
  const S = MAX_THICK + 1
  // wide[x] = the lightest of x … x+S-1, by the largest of each block from its left and from its right.
  for (let s = 0; s < w; s += S) {
    const e = Math.min(s + S, w)
    let m = 0
    for (let x = s; x < e; x++) { const v = g[at + x]; if (v > m) m = v; a[x] = m }
    m = 0
    for (let x = e - 1; x >= s; x--) { const v = g[at + x]; if (v > m) m = v; b[x] = m }
  }
  const last = w - S
  for (let x = 0; x <= last; x++) { const l = b[x], r = a[x + S - 1]; wide[x] = l > r ? l : r }
  // The darkest of wide[x-S+1 … x], the same way.
  const n = last + 1
  for (let s = 0; s < n; s += S) {
    const e = Math.min(s + S, n)
    let m = 255
    for (let x = s; x < e; x++) { const v = wide[x]; if (v < m) m = v; a[x] = m }
    m = 255
    for (let x = e - 1; x >= s; x--) { const v = wide[x]; if (v < m) m = v; b[x] = m }
  }
  let count = 0
  let start = -1
  for (let x = S - 1; x <= last; x++) {
    const l = b[x - S + 1], r = a[x]
    if ((l < r ? l : r) - g[at + x] >= CONTRAST) { if (start < 0) start = x }
    else if (start >= 0) { runs[count++] = start; runs[count++] = x - 1; start = -1 }
  }
  if (start >= 0) { runs[count++] = start; runs[count++] = last }
  return count
}

/** The strokes that run down the picture `g`, each a list of its runs. `null`: a photograph. */
function* chains(g: Uint8Array, w: number, h: number, minLength: number): Generator<void, Int32Array[] | null> {
  const [most, a, b] = [new Uint8Array(w), new Uint8Array(w), new Uint8Array(w)]
  const row = new Int32Array(2 * w)
  let cap = 1 << 16
  /** y, from, to, and the run of the row before in the same stroke. */
  let runs = new Int32Array(cap * 4)
  let n = 0
  /** By stroke: its last run, its first row, how many runs, and how many of them are the stroke alone and how thick those are together. */
  const tail: number[] = [], first: number[] = [], size: number[] = [], clear: number[] = [], thick: number[] = []
  /** By column: the stroke seen there last, and when. A stroke that has moved on is not where it was. */
  const [owner, seen] = [new Int32Array(w).fill(-1), new Int32Array(w)]
  for (let y = 0; y < h; y++) {
    if (y % BREATH === 0) yield
    const count = thinRuns(g, y * w, w, most, a, b, row)
    for (let i = 0; i < count; i += 2) {
      const from = row[i], to = row[i + 1]
      let best = -1
      for (let x = Math.max(0, from - 1); x <= to + 1 && x < w; x++) {
        const c = owner[x]
        if (c < 0 || c === best) continue
        if (runs[tail[c] * 4] < y && y - seen[x] <= MAX_STEP && (best < 0 || size[c] > size[best])) best = c
      }
      if (n === cap) {
        if (cap >= MAX_RUNS) return null
        cap *= 2
        const more = new Int32Array(cap * 4)
        more.set(runs)
        runs = more
      }
      runs[n * 4] = y; runs[n * 4 + 1] = from; runs[n * 4 + 2] = to
      if (best < 0) { best = tail.length; runs[n * 4 + 3] = -1; tail.push(n); first.push(y); size.push(1); clear.push(0); thick.push(0) }
      else { runs[n * 4 + 3] = tail[best]; tail[best] = n; size[best]++ }
      // ⚠ Where a letter touches a rule the run is both. The stroke is still where it was before, or it would go on
      // into the letter's foot and take the word with it.
      const wide = to - from + 1
      const alone = wide <= 4 || clear[best] === 0 || (wide - 2) * clear[best] <= thick[best]
      if (alone) { clear[best]++; thick[best] += wide }
      for (let x = from; x <= to; x++) if (alone || (owner[x] === best && y - seen[x] <= MAX_STEP)) { owner[x] = best; seen[x] = y }
      n++
    }
  }
  const out: Int32Array[] = []
  for (let c = 0; c < tail.length; c++) {
    if (runs[tail[c] * 4] - first[c] + 1 < minLength) continue
    const list = new Int32Array(size[c] * 3)
    for (let r = tail[c], k = size[c] - 1; r >= 0; r = runs[r * 4 + 3], k--) list.set(runs.subarray(r * 4, r * 4 + 3), k * 3)
    out.push(list)
  }
  return out
}

/** The rules among the strokes, each with what lies in every row of it. */
function rulesOf(g: Uint8Array, w: number, list: Int32Array[], isRule: (first: number, last: number, thick: number, x: (y: number) => number) => boolean): Rule[] {
  const out: Rule[] = []
  for (const runs of list) {
    const count = runs.length / 3
    // Where the stroke is missing, is it under something dark, or has it ended?
    let start = 0
    for (let i = 1; i <= count; i++) {
      if (i < count && !ends(runs, i)) continue
      const rule = ruleOf(start, i)
      if (rule) out.push(rule)
      start = i
    }

    function ends(r: Int32Array, i: number): boolean {
      const [y0, y1] = [r[i * 3 - 3], r[i * 3]]
      if (y1 - y0 - 1 <= MAX_LIGHT) return false
      const x = (r[i * 3 - 2] + r[i * 3 - 1]) >> 1
      const level = ground(g, w, y0, r[i * 3 - 2], r[i * 3 - 1])
      let light = 0
      for (let y = y0 + 1; y < y1; y++) if (g[y * w + x] > level - CONTRAST) light++
      return light > MAX_LIGHT
    }

    function ruleOf(i0: number, i1: number): Rule | null {
      const first = runs[i0 * 3], last = runs[i1 * 3 - 3]
      const length = last - first + 1
      const thick = Array.from({ length: i1 - i0 }, (_, k) => runs[(i0 + k) * 3 + 2] - runs[(i0 + k) * 3 + 1] + 1).sort((p, q) => p - q)
      if (!thick.length) return null
      const m = thick[thick.length >> 1]
      const [from, to, what] = [new Int32Array(length), new Int32Array(length), new Uint8Array(length).fill(LIGHT)]
      let alone = 0
      for (let i = i0; i < i1; i++) {
        const k = runs[i * 3] - first
        from[k] = runs[i * 3 + 1]
        to[k] = runs[i * 3 + 2]
        what[k] = to[k] - from[k] + 1 <= m + 2 ? ALONE : TOUCHED
        if (what[k] === ALONE) alone++
      }
      if (alone * 2 < length) return null
      // Where it is touched or hidden, it lies where a straight line from its last clear row to the next would.
      let prev = -1
      let light = 0
      for (let k = 0; k <= length; k++) {
        if (k < length && what[k] !== ALONE) continue
        for (let j = prev + 1; j < k; j++) {
          const [p, q] = [prev < 0 ? k : prev, k === length ? prev : k]
          const part = q === p ? 0 : j - p
          const a = from[p] + Math.trunc(((from[q] - from[p]) * part) / (q - p || 1))
          const b = Math.max(a, to[p] + Math.trunc(((to[q] - to[p]) * part) / (q - p || 1)))
          const row = (first + j) * w
          const level = ground(g, w, first + p, from[p], to[p])
          const dark = (x: number) => x >= 0 && x < w && g[row + x] <= level - CONTRAST
          from[j] = a
          to[j] = b
          what[j] = !dark((a + b) >> 1) ? LIGHT : dark(a - 3) && dark(b + 3) ? UNDER : TOUCHED
          if (what[j] === LIGHT) light++
        }
        prev = k
      }
      if (light * 33 > length || Math.abs(from[length - 1] - from[0]) * 16 > length + 48) return null
      if (!isRule(first, last, m, y => (from[y - first] + to[y - first]) >> 1)) return null
      return withEnds({ first, from, to, what })
    }

    /** A corner belongs to both its rules, and neither is thin there: each goes on to the far side of the other. */
    function withEnds(r: Rule): Rule {
      const n = r.what.length
      const reach = (k: number, step: 1 | -1) => {
        const x = (r.from[k] + r.to[k]) >> 1
        const level = ground(g, w, r.first + k, r.from[k], r.to[k])
        let i = 0
        while (i < MAX_THICK + 4 && g[(r.first + k + (i + 1) * step) * w + x] <= level - EDGE) i++
        return i
      }
      const [before, after] = [reach(0, -1), reach(n - 1, 1)]
      const put = (a: Int32Array) => Int32Array.from({ length: before + n + after }, (_, k) => a[Math.min(Math.max(k - before, 0), n - 1)])
      const what = new Uint8Array(before + n + after).fill(END)
      what.set(r.what, before)
      return { first: r.first - before, from: put(r.from), to: put(r.to), what }
    }
  }
  return out
}

/** How far a rule's soft edge goes: while it lightens, so never into a letter beside it. */
function edge(g: Uint8Array, row: number, w: number, x: number, step: 1 | -1): number {
  for (let i = 0; i < 3; i++) {
    const next = x + step
    if (next < 0 || next >= w || g[row + next] <= g[row + x]) break
    x = next
  }
  return x
}

/** The ground a stroke lies on: the lighter of its two sides. */
function ground(g: Uint8Array, w: number, y: number, from: number, to: number): number {
  const row = y * w
  return Math.max(g[row + edge(g, row, w, from, -1)], g[row + edge(g, row, w, to, 1)])
}

/** Where a rule lies, two pixels wider for its soft edge. `marks[y * down + x * across]` is the picture. */
function mark(w: number, rule: Rule, marks: Uint8Array, down: number, across: number, shift: number): void {
  for (let k = 0; k < rule.what.length; k++) {
    const bits = (rule.what[k] === UNDER ? BAND | CROSSED : BAND) << shift
    for (let x = Math.max(0, rule.from[k] - 2); x <= rule.to[k] + 2 && x < w; x++) marks[(rule.first + k) * down + x * across] |= bits
  }
}

/** Paints a rule over with the ground beside it. `others`: the marks of the rules that run the other way, as {@link mark} set them. */
function paint(g: Uint8Array, w: number, rule: Rule, out: Uint8Array, down: number, across: number, marks: Uint8Array, others: number): void {
  const length = rule.what.length
  const side = new Uint8Array(length)
  for (let k = 0; k < length; k++) if (rule.what[k] === ALONE) side[k] = ground(g, w, rule.first + k, rule.from[k], rule.to[k])
  let level = side.find(v => v > 0) ?? 255
  for (let k = 0; k < length; k++) {
    let near = 0
    for (let j = Math.max(0, k - 3); j <= k + 3 && j < length; j++) if (side[j] > near) near = side[j]
    if (near) level = near
    const y = rule.first + k
    let [a, b] = [rule.from[k], rule.to[k]]
    if (rule.what[k] === LIGHT) continue
    if (rule.what[k] === ALONE) { a = edge(g, y * w, w, a, -1); b = edge(g, y * w, w, b, 1) }
    // Under a stroke only what another rule hides goes; at an end, and beside the band, only what lies on another rule.
    const inside = (rule.what[k] === UNDER ? CROSSED : rule.what[k] === END ? BAND : 0) << others
    const soft = rule.what[k] === ALONE ? 0 : 2
    for (let x = Math.max(0, a - soft); x <= b + soft && x < w; x++) {
      const i = y * down + x * across
      const only = inside || (x < a || x > b ? BAND << others : 0)
      if ((!only || marks[i] & only) && out[i] < level) out[i] = level
    }
  }
}

/**
 * Takes the ruled lines out of a grey picture, in place, and says how many there were. It stops for breath
 * at each `yield`: the server that reads a page is also a till's.
 */
export function* withoutRules(g: Uint8Array, w: number, h: number): Generator<void, number> {
  if (w * h > MAX_PIXELS || w < 4 * MAX_THICK || h < 4 * MAX_THICK) return 0
  // The same picture on its side: a rule that runs across is one that runs down there.
  const t = new Uint8Array(w * h)
  for (let y0 = 0; y0 < h; y0 += 64) {
    for (let x0 = 0; x0 < w; x0 += 64) {
      for (let y = y0; y < y0 + 64 && y < h; y++) for (let x = x0; x < x0 + 64 && x < w; x++) t[x * h + y] = g[y * w + x]
    }
  }
  const lying = yield* chains(t, h, w, MIN_LENGTH)
  if (!lying) return 0
  const long = (first: number, last: number, thick: number) => last - first + 1 >= Math.max(MIN_LENGTH, 20 * thick)
  const across = rulesOf(t, h, lying, long)
  yield
  const marks = new Uint8Array(w * h)
  for (const r of across) mark(h, r, marks, 1, w, 0)
  const standing = yield* chains(g, w, h, across.length > 1 ? MIN_BOX_SIDE : MIN_LENGTH)
  if (!standing) return 0
  const meets = (y: number, x: number) => {
    for (let d = -4; d <= 4; d++) if (y + d >= 0 && y + d < h && marks[(y + d) * w + x] & BAND) return true
    return false
  }
  const down = rulesOf(g, w, standing, (first, last, thick, x) =>
    long(first, last, thick) || (last - first + 1 >= Math.max(MIN_BOX_SIDE, 8 * thick) && meets(first, x(first)) && meets(last, x(last))))
  yield
  for (const r of down) mark(w, r, marks, w, 1, DOWN)
  for (const r of down) paint(g, w, r, g, w, 1, marks, 0)
  for (const r of across) paint(t, h, r, g, 1, w, marks, DOWN)
  return across.length + down.length
}

/** A page `pdftoppm -png` wrote, in the grey tesseract would make of it. `null`: another kind of picture, or too large. */
function* greyOf(file: string): Generator<void, { g: Uint8Array; w: number; h: number } | null> {
  // Its size first, before it is read into memory.
  const head = Buffer.alloc(33)
  const fd = openSync(file, 'r')
  try {
    if (readSync(fd, head, 0, 33, 0) < 33) return null
  } finally {
    closeSync(fd)
  }
  const [w, h] = [head.readUInt32BE(16), head.readUInt32BE(20)]
  // 8 bits to a colour, red, green and blue, not interlaced.
  if (head.toString('latin1', 1, 4) !== 'PNG' || head[24] !== 8 || head[25] !== 2 || head[28] !== 0 || w * h > MAX_PIXELS) return null
  const png = readFileSync(file)
  const data: Buffer[] = []
  for (let at = 8; at + 12 <= png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  }
  const line = 3 * w
  const raw = inflateSync(Buffer.concat(data), { maxOutputLength: (line + 1) * h })
  if (raw.length !== (line + 1) * h) return null
  const g = new Uint8Array(w * h)
  let above = new Uint8Array(line)
  for (let y = 0; y < h; y++) {
    if (y % BREATH === 0) yield
    const start = y * (line + 1)
    const row = raw.subarray(start + 1, start + 1 + line)
    unfilter(raw[start], row, above)
    for (let x = 0, i = 0; x < w; x++, i += 3) g[y * w + x] = ((3 * row[i] + 5 * row[i + 1] + 2 * row[i + 2] + 5) / 10) | 0
    above = row
  }
  return { g, w, h }
}

/** A PNG writes each byte as its difference from one beside it, above it, or both. */
function unfilter(type: number, row: Uint8Array, above: Uint8Array): void {
  for (let i = 0; i < row.length; i++) {
    const left = i < 3 ? 0 : row[i - 3]
    const up = above[i]
    let by = 0
    if (type === 1) by = left
    else if (type === 2) by = up
    else if (type === 3) by = (left + up) >> 1
    else if (type === 4) {
      const corner = i < 3 ? 0 : above[i - 3]
      const [l, u, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)]
      by = l <= u && l <= c ? left : u <= c ? up : corner
    }
    row[i] += by
  }
}

/**
 * The picture tesseract is to read of a page `pdftoppm -png` wrote: a grey copy beside it without the ruled
 * lines, or, where there are none, the page itself, so that such a page is read as it always was. (Grey, because
 * it is read better so: of 224 invented lines tesseract 5.3.4 read 198 right, and 184 of the same in colour.)
 */
export function* pageWithoutRules(png: string): Generator<void, string> {
  const page = yield* greyOf(png)
  if (!page || !(yield* withoutRules(page.g, page.w, page.h))) return png
  const out = `${png}.pgm`
  writeFileSync(out, Buffer.concat([Buffer.from(`P5\n${page.w} ${page.h}\n255\n`), page.g]))
  return out
}
