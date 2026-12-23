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
 *
 * ⚠ A figure that reads right and is wrong is worse than one that is not read. So where ink and rule cannot be told
 * apart the ink stays, and the rule and all it is joined to with it: a 1 between two rules is near enough to the side
 * of a box ({@link sorted}). A line that belongs to no table stays too (an underline), one that runs through
 * figures ({@link strikes}): what is struck out must not read as an amount, and one that figures hang into from below
 * ({@link hung}).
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
const MIN_BOX_SIDE = 16
/** The least that shows of a row of print below the rule it hangs into, in pixels: figures of 6 points, 18 high, 7 of them in the rule. */
const MIN_PRINT = 12
/** Lines across without sides are a table's when they are this long: an amount's underline is not. */
const MIN_TABLE = 400
/** A stroke that goes on so far above a line and below it runs through it: a letter that stands on one does not. */
const THROUGH = 5
/** So many pixels of such strokes in so many of a line, four figures of small print: 912 table lines had 6 at most, a line through figures 11 and more. */
const STRUCK = 8
const STRETCH = 100
/** How near a stroke must come to a rule to be looked at as one that may end in it. */
const NEAR = 6
/** The stroke itself holds as much ink where it runs into its rule: a gap of one soft pixel holds less than this share. */
const SAME_INK = 0.75
/** How much lighter the row right below a rule may be than the next and still be a figure's own: a soft gap of a pixel is lighter. */
const NO_GAP = 24
/** So many figures of a row that hang into the rule above it keep the rule: an amount has three at least, a pair of brackets is two. */
const HANGING = 3
/** Or this share of them, where a row has fewer, and of each cell: of 1680.50 in old-style figures only the 6 and the 8 reach as high. */
const HANGING_SHARE = 1 / 4
/** No letter of a table is as high: 110 px are a figure of 36 points. */
const MAX_LETTER = 110
/** Rows without the stroke that a chain may step over: another rule, a bold letter that stands on this one. */
const MAX_STEP = 40
/** A stroke that is missing for longer has ended: what follows is a letter below it. */
const MAX_LIGHT = 3
/** An A3 page has 17.4 million. A larger one is a photograph's size in points: left as it is. */
export const MAX_PIXELS = 20_000_000
/** A page of print has under 200 000 strokes. One with more than this is a photograph: left as it is. */
const MAX_RUNS = 2_000_000
/**
 * So much is looked at to sort a page's strokes, in pixels and in pairs, and the page is left as it was: a count and not
 * a time, or two machines would make two pictures. Of 2168 drawn pages, each a third of an A4, none had 3 million; a comb
 * all over an A3 would have thousands of them.
 */
const MAX_WORK = 100_000_000
/** How many rows are looked at between two breaths. */
const BREATH = 50
/** A rule's line is found anew every so many rows: print is not as straight as a ruler. */
const KNOT = 48
/** The paper beside a rule is the lightest so near: under a word both its sides are grey. */
const PAPER = 16
/** Under a letter the rule is where its line says, less what the line cannot say: a third of a pixel. */
const SURE = 0.34

const median = (of: number[]) => of.sort((p, q) => p - q)[of.length >> 1]
const least = (of: number[]) => of.sort((p, q) => p - q)[Math.trunc(of.length / 10)]

/** Where the rules lie, and where something crosses one: these bits for those that run across, the next two for those that run down. */
const CROSSED = 1
const BAND = 2
const DOWN = 2

/** One rule, along the rows it runs through: where it lies in each, what is there, how wide it is and how much ink a row of it holds. */
interface Rule { first: number; from: Int32Array; to: Int32Array; what: Uint8Array; thick: number; ink: number }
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
  /** By stroke: where it was last seen alone, and the row it was last seen in. */
  const from: number[] = [], to: number[] = [], seen: number[] = []
  /** By stroke: the run of this row that lies on it best, and by how much. */
  const taker: number[] = [], shared: number[] = []
  /** By column: the stroke seen there last. */
  const owner = new Int32Array(w).fill(-1)
  const pick = new Int32Array(w)
  for (let y = 0; y < h; y++) {
    if (y % BREATH === 0) yield
    const count = thinRuns(g, y * w, w, most, a, b, row)
    if (n + count > cap) {
      if (cap >= MAX_RUNS) return null
      cap *= 2
      const more = new Int32Array(cap * 4)
      more.set(runs)
      runs = more
    }
    // ⚠ A stroke goes on in the one run that lies on it best. The first that touches it is, a pixel or two above
    // a rule, a digit's foot: the rule would go on in the digit, and the digit would be painted over.
    for (let i = 0; i < count; i += 2) {
      const [x0, x1] = [row[i], row[i + 1]]
      let best = -1
      let most = -1
      for (let x = Math.max(0, x0 - 1); x <= x1 + 1 && x < w; x++) {
        const c = owner[x]
        if (c < 0 || c === best || y - seen[c] > MAX_STEP) continue
        // How much of the stroke it covers: a run that is a foot and the rule below it covers both, and is the longer one's.
        const on = Math.min(1, (Math.min(x1, to[c]) - Math.max(x0, from[c]) + 2) / (to[c] - from[c] + 1))
        if (on > most || (on === most && size[c] > size[best])) { best = c; most = on }
      }
      pick[i] = best
      if (best >= 0 && (taker[best] < n || most > shared[best])) { taker[best] = n + (i >> 1); shared[best] = most }
    }
    for (let i = 0; i < count; i += 2, n++) {
      const [x0, x1] = [row[i], row[i + 1]]
      let c = pick[i]
      runs[n * 4] = y; runs[n * 4 + 1] = x0; runs[n * 4 + 2] = x1
      if (c < 0 || taker[c] !== n) {
        c = tail.length
        runs[n * 4 + 3] = -1
        tail.push(n); first.push(y); size.push(1); clear.push(0); thick.push(0); from.push(x0); to.push(x1); seen.push(y); taker.push(-1); shared.push(-1)
      } else { runs[n * 4 + 3] = tail[c]; tail[c] = n; size[c]++; seen[c] = y }
      // Where a letter touches a rule the run is both: the stroke is still where it was before. (Its first rows are its
      // corner, which is thinner.)
      const wide = x1 - x0 + 1
      if (clear[c] > 3 && (wide - 2) * clear[c] > thick[c]) continue
      clear[c]++; thick[c] += wide; from[c] = x0; to[c] = x1
      for (let x = x0; x <= x1; x++) owner[x] = c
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

/** The strokes that may be rules, each with what lies in every row of it. */
function* rulesOf(g: Uint8Array, w: number, list: Int32Array[], minLength: number): Generator<void, Rule[]> {
  const out: Rule[] = []
  let rows = 0
  for (const runs of list) {
    const count = runs.length / 3
    rows += count
    if (rows > BREATH * 40) { rows = 0; yield }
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
      if (length < minLength) return null
      // ⚠ How much ink a row of it holds, not how wide it is: a skew rule is wider in every other row and holds the
      // same, and one more row under a letter's foot is the foot. Letters only add, so the rule is what the least hold.
      const m = least(Array.from({ length: i1 - i0 }, (_, k) => runs[(i0 + k) * 3 + 2] - runs[(i0 + k) * 3 + 1] + 1))
      const { alone, inks } = aloneOf(i0, i1, m)
      const clear = (i: number) => alone[i - i0] === 1
      const line = lineOf(i0, i1, clear)
      if (!line) return null
      const [from, to, what] = [new Int32Array(length), new Int32Array(length), new Uint8Array(length).fill(LIGHT)]
      let count = 0
      for (let i = i0; i < i1; i++) {
        const k = runs[i * 3] - first
        from[k] = runs[i * 3 + 1]
        to[k] = runs[i * 3 + 2]
        const [a, b] = line(first + k)
        what[k] = clear(i) && Math.abs(from[k] - a) < 1.5 && Math.abs(to[k] - b) < 1.5 ? ALONE : TOUCHED
        if (what[k] === ALONE) count++
      }
      if (count * 2 < length) return null
      // Where it is touched or hidden, it lies where its line does.
      let light = 0
      let near = what.indexOf(ALONE)
      for (let k = 0; k < length; k++) {
        if (what[k] === ALONE) { near = k; continue }
        const [p, q] = line(first + k)
        const a = Math.ceil(p - SURE)
        const b = Math.floor(q + SURE)
        const row = (first + k) * w
        const level = ground(g, w, first + near, from[near], to[near])
        const dark = (x: number) => x >= 0 && x < w && g[row + x] <= level - CONTRAST
        from[k] = a
        to[k] = b
        what[k] = !dark((p + q) >> 1) ? LIGHT : [1, 2, 3].every(d => dark(a - d) && dark(b + d)) ? UNDER : TOUCHED
        if (what[k] === LIGHT) light++
      }
      if (light * 33 > length || Math.abs(from[length - 1] - from[0]) * 16 > length + 48) return null
      return withEnds({ first, from, to, what, thick: median(Array.from(what.keys()).filter(k => what[k] === ALONE).map(k => to[k] - from[k] + 1)), ink: median(Array.from(inks).filter((_, k) => alone[k])) })
    }

    /** Which runs hold no more ink than the stroke itself, by the rows around each: its ground may change on its way. */
    function aloneOf(i0: number, i1: number, m: number): { alone: Uint8Array; inks: Float64Array } {
      const n = i1 - i0
      const alone = new Uint8Array(n)
      const inks = new Float64Array(n)
      const row = (k: number) => runs[(i0 + k) * 3]
      const side = Float64Array.from({ length: n }, (_, k) => ground(g, w, runs[(i0 + k) * 3], runs[(i0 + k) * 3 + 1], runs[(i0 + k) * 3 + 2]))
      for (let s = 0; s < n; s += KNOT) {
        const [a, b] = [Math.max(0, s - KNOT), Math.min(n, s + 2 * KNOT)]
        const ink = Array.from({ length: b - a }, (_, k) => inkOf(g, w, row(a + k), runs[(i0 + a + k) * 3 + 1], runs[(i0 + a + k) * 3 + 2], paper(a + k)))
        const own = least([...ink])
        for (let k = s; k < s + KNOT && k < n; k++) {
          inks[k] = ink[k - a]
          if (ink[k - a] <= own + own / (2 * m)) alone[k] = 1
        }
      }
      return { alone, inks }

      /** The paper beside it: between two letters it is seen, beside one it is not. Beyond another rule it may be shaded. */
      function paper(k: number): number {
        let level = side[k]
        for (const step of [-1, 1]) for (let j = k + step; j >= 0 && j < n && Math.abs(j - k) <= PAPER && Math.abs(row(j) - row(j - step)) === 1; j += step) if (side[j] > level) level = side[j]
        return level
      }
    }

    /** Where the two edges of the stroke are in a row, by its runs around it. `null`: it is not straight. */
    function lineOf(i0: number, i1: number, clear: (i: number) => boolean): ((y: number) => [from: number, to: number]) | null {
      const knots: [y: number, from: number, to: number][] = []
      for (let i = i0; i < i1;) {
        const [end, near]: [number, number[]] = [runs[i * 3] + KNOT, []]
        for (; i < i1 && runs[i * 3] < end; i++) if (clear(i)) near.push(i)
        if (near.length * 4 < KNOT && (near.length === 0 || i0 + near.length * 2 < i1)) continue
        const at = median(near.map(n => runs[n * 3 + 1] + runs[n * 3 + 2]))
        const on = near.filter(n => Math.abs(runs[n * 3 + 1] + runs[n * 3 + 2] - at) <= 2)
        const mean = (of: number) => on.reduce((sum, n) => sum + runs[n * 3 + of], 0) / on.length
        knots.push([mean(0), mean(1), mean(2)])
      }
      if (!knots.length) return null
      const between = (p: number[], q: number[], y: number): [number, number] => {
        const part = p === q ? 0 : (y - p[0]) / (q[0] - p[0])
        return [p[1] + (q[1] - p[1]) * part, p[2] + (q[2] - p[2]) * part]
      }
      for (let k = 1; k < knots.length - 1; k++) if (Math.abs(between(knots[k - 1], knots[k + 1], knots[k][0])[0] - knots[k][1]) > 2) return null
      let k = 0
      return y => {
        if (y < knots[k][0]) k = 0
        while (k < knots.length - 2 && y > knots[k + 1][0]) k++
        return between(knots[k], knots[Math.min(k + 1, knots.length - 1)], y)
      }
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
      return { first: r.first - before, from: put(r.from), to: put(r.to), what, thick: r.thick, ink: r.ink }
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

/** The ink of a stroke in a row, its soft edges too, as a share of the paper's light. */
function inkOf(g: Uint8Array, w: number, y: number, from: number, to: number, level: number): number {
  const row = y * w
  const b = edge(g, row, w, to, 1)
  let ink = 0
  for (let x = edge(g, row, w, from, -1); x <= b; x++) if (g[row + x] < level) ink += 1 - g[row + x] / level
  return ink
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
    for (let j = Math.max(0, k - PAPER); j <= k + PAPER && j < length; j++) if (side[j] > near) near = side[j]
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

/** Two of a table's lines across: long, one below the other by more than a double line's gap, from about the same place to the same. */
function besides(p: Rule, q: Rule): boolean {
  const [a, b] = [p.what.length, q.what.length]
  const [from, to] = [Math.max(p.first, q.first), Math.min(p.first + a, q.first + b)]
  return Math.min(a, b) >= MIN_TABLE && (to - from) * 5 >= Math.max(a, b) * 4 && Math.abs(p.from[from - p.first] - q.from[from - q.first]) > MIN_BOX_SIDE
}

/**
 * Does it run through figures and not between them? In some stretch of it strokes that are no rules come up to it from
 * below and go on above it. Such a figure is struck out: without the line it would read as one that counts.
 */
function strikes(g: Uint8Array, w: number, h: number, r: Rule, down: Rule[]): boolean {
  const n = r.what.length
  const [above, below, both] = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)]
  for (let k = 0; k < n; k++) {
    const [x, a, b] = [r.first + k, r.from[k], r.to[k]]
    if (r.what[k] === END || a < THROUGH || b + THROUGH >= h) continue
    if (sideOf(r, down, k, (a + b) >> 1)) continue
    const dark = (step: number, y: number) => { for (let d = 1; d <= THROUGH; d++) if (g[(y + d * step) * w + x] >= 255 - 2 * CONTRAST) return 0; return 1 }
    above[k] = dark(-1, a)
    below[k] = dark(1, b)
  }
  let here = 0
  for (let k = 0; k < n; k++) {
    // A stroke may lean: under the line it goes on a little to the side.
    for (let j = Math.max(0, k - 3); above[k] && j <= k + 3 && j < n; j++) both[k] |= below[j]
    here += both[k] - (k >= STRETCH ? both[k - STRETCH] : 0)
    if (here >= STRUCK) return true
  }
  return false
}

/** The columns of the rule `r` where one that runs down meets it, a little wider: its ink there is no letter's. */
function sideOf(r: Rule, down: Rule[], k: number, y: number): boolean {
  const x = r.first + k
  return down.some(o => { const j = y - o.first; return j >= 0 && j < o.what.length && x >= o.from[j] - 4 && x <= o.to[j] + 4 })
}

/**
 * Do the figures of the row below touch it or hang into it? What lies in its band is gone, and a 7 without its bar is
 * a 1 (7.00 x 10.00 = 70.00 became 1.00 x 10.00 = 10.00). How deep they hang cannot be told: ink in ink is not seen.
 *
 * Of a cell nearly all an amount's figures do, and of a name its capital, an accent, a slash: less than a quarter, and
 * not counted. (Of the row, a long name in small letters would hide the amounts beside it.) What is counted keeps the rule
 * from {@link HANGING} figures on, so that one that touches does not leave a whole good table ruled.
 */
function hung(g: Uint8Array, w: number, h: number, r: Rule, down: Rule[], marks: Uint8Array): boolean {
  const n = r.what.length
  const ink = (k: number, d: number) => { const y = r.to[k] + d; return y < h ? g[y * w + r.first + k] : 255 }
  const DARK = 255 - 2 * CONTRAST
  const print = Uint8Array.from({ length: n }, (_, k) => r.what[k] === END || sideOf(r, down, k, r.to[k] + 1) ? 0 : 1)
  // The row of print ends where nothing is dark any more, or where the next rule is.
  let high = 0
  for (let dark = true; dark && high < MAX_LETTER; ) {
    dark = false
    high++
    for (let k = 0; k < n; k++) {
      if (!print[k] || ink(k, high) >= DARK) continue
      if (high > 4 && marks[(r.to[k] + high) * w + r.first + k] & BAND) { dark = false; break }
      dark = true
    }
  }
  // Lower than any print: something of the row above that comes out below the rule.
  if (high < MIN_PRINT) return false
  let [here, of, all, row] = [0, 0, 0, 0]
  let [from, to, touches, last] = [0, 0, false, -2]
  for (let k = 0; k <= n; k++) {
    let [a, b] = [0, 0]
    if (k < n && print[k]) for (let d = 1; d < high; d++) if (ink(k, d) < DARK) { a ||= d; b = d }
    if (a) {
      if (last !== k - 1) [from, to, touches] = [a, b, false]
      ;[from, to, last] = [Math.min(from, a), Math.max(to, b), k]
      // It goes on: a comma's tail that comes through the rule from the row above does not.
      if (a === 1 && ink(k, 1) <= ink(k, 2) + NO_GAP && ink(k, 3) < DARK) touches = true
      continue
    }
    // A figure ends here. A comma, a dot and a minus are lower than half the row.
    if (last === k - 1 && (to - from + 1) * 2 >= high) { of++; if (touches) here++ }
    // And here a cell: at a side, or at a gap as wide as the row is high.
    if (k === n || !print[k] || k - last === high) { if (here >= of * HANGING_SHARE) all += here; row += of; here = of = 0 }
  }
  return all >= HANGING || (all > 0 && all >= row * HANGING_SHARE)
}

/** A rule across that the stroke `d` runs into at the row `y0`, and whether it reaches it without a gap. */
interface Meeting { rule: number; touches: boolean }

/**
 * Which of the strokes that run down are rules, and which of all the rules stay: `null` for those.
 *
 * ⚠ In a tight row a 1, an l and an I are as thin, as straight and nearly as high as the side of a box. A stroke
 * is a rule by what no letter is: higher than a letter from one rule to the next, or through one from cell to
 * cell, or one of the two sides that close a box, and in the last two it runs into its rules without a gap, even
 * and as thick as they are. Any other that reaches both its rules may be either: it stays, and so does every rule
 * that is joined to it, because a table half ruled reads worse than one that is whole.
 */
function* sorted(g: Uint8Array, w: number, h: number, across: Rule[], strokes: Rule[], marks: Uint8Array): Generator<void, { across: Rule[]; down: Rule[] }> {
  // Rules that meet belong together. An entry is the rule its group is known by.
  const group = across.map((_, i) => i)
  const known = (i: number): number => { while (group[i] !== i) i = group[i]; return i }
  const stay = new Set<number>()
  const joined = new Set<number>()
  const down: { rule: Rule; at: number }[] = []
  const sides: { rule: Rule; top: number; bottom: number; left: boolean; right: boolean }[] = []
  let work = 0
  const ruleAt = (y: number, x: number) => across.findIndex(r => x >= r.first && x < r.first + r.what.length && y >= r.from[x - r.first] - 2 && y <= r.to[x - r.first] + 2)

  for (const [i, d] of strokes.entries()) {
    if (i % BREATH === 0) yield
    const n = d.what.length
    const [k0, k1] = [d.what.findIndex(v => v !== END), d.what.findLastIndex(v => v !== END)]
    const x = (k: number) => { const j = Math.min(Math.max(k, 0), n - 1); return (d.from[j] + d.to[j]) >> 1 }
    // Its ink in a row, whatever the row: where a stroke stops short of its rule there is less.
    const level = median(Array.from({ length: k1 - k0 + 1 }, (_, k) => ground(g, w, d.first + k0 + k, d.from[k0 + k], d.to[k0 + k])))
    const ink = (k: number) => {
      let sum = 0
      for (let i = x(k) - (d.thick >> 1) - 2; i <= x(k) + (d.thick >> 1) + 2; i++) if (i >= 0 && i < w) sum += Math.max(0, level - g[(d.first + k) * w + i])
      return sum
    }
    const own = median(Array.from({ length: k1 - k0 + 1 }, (_, k) => ink(k0 + k))) * SAME_INK
    const meets = (k: number, step: 1 | -1): Meeting | null => {
      for (let j = k; Math.abs(j - k) <= NEAR; j += step) {
        const y = d.first + j
        if (y < 0 || y >= h) return null
        if (!(marks[y * w + x(j)] & BAND)) continue
        const rule = ruleAt(y, x(j))
        if (rule < 0) return null
        const r = across[rule]
        const end = step > 0 ? r.from[x(j) - r.first] : r.to[x(j) - r.first]
        let touches = true
        for (let q = y - (j - k); (end - q) * step >= 0; q += step) if (ink(q - d.first) < own) touches = false
        return { rule, touches }
      }
      return null
    }
    // From one rule across to the next: how far, and is it the stroke alone all the way?
    const met: Meeting[] = []
    let [free, alone, longest, since, whole, cells] = [0, 0, 0, 0, 0, 0]
    for (let k = k0; k <= k1; k++) {
      if (marks[(d.first + k) * w + x(k)] & BAND) {
        if (since) { const m = meets(k - 1, 1); if (m) met.push(m) }
        since = whole = 0
        continue
      }
      if (!since && k > k0) { const m = meets(k, -1); if (m) met.push(m) }
      free++
      if (d.what[k] === ALONE) alone++
      if (++since === MIN_BOX_SIDE >> 1) cells++
      // Something else runs across it here, a rule in pieces as well: what is above and what is below may be two letters.
      whole = d.what[k] === UNDER ? 0 : whole + 1
      if (whole > longest) longest = whole
    }
    const [top, bottom] = [meets(k0, -1), meets(k1, 1)]
    const all = [...met, top, bottom].filter(m => m !== null)
    const length = k1 - k0 + 1
    const even = alone * 10 >= free * 9
    // A soft edge hides how thick a stroke is, not how much ink it holds. Less of it is a fainter rule, never a letter.
    const same = all.every(m => Math.abs(across[m.rule].thick - d.thick) <= 1 && d.ink - across[m.rule].ink <= 1.25)
    const join = () => {
      for (const m of all) { group[known(m.rule)] = known(all[0].rule); joined.add(m.rule) }
      down.push({ rule: d, at: all.length ? all[0].rule : -1 })
    }
    if (longest > MAX_LETTER && length >= Math.max(MIN_LENGTH, 20 * d.thick)) { join(); continue }
    if (!top || !bottom || top.rule === bottom.rule || !all.every(m => m.touches)) {
      // Not joined to its rules, so a letter. But where a box has its side, it may be a worn one: the box stays.
      if (top && bottom && top.rule !== bottom.rule && even && corner(top.rule, bottom.rule)) unsure()
      continue
    }
    if (cells > 1 && even && (same || corner(top.rule, bottom.rule))) { join(); continue }
    if (cells === 1 && even && same && corner(top.rule, bottom.rule)) sides.push({ rule: d, top: top.rule, bottom: bottom.rule, left: atEnd(top.rule, 0), right: atEnd(top.rule, 1) })
    else if (cells === 1 && even && same && (work += across[top.rule].what.length * length) > MAX_WORK) return { across: [], down: [] }
    else if (cells === 1 && even && same && overPrint(across[top.rule], across[bottom.rule])) join()
    else unsure()

    /** Does it stand higher than the print between the two rules? No letter does, of that print. */
    function overPrint(p: Rule, q: Rule): boolean {
      const clear = Math.max(4, length >> 3)
      let print = false
      // The last column that is dark from rule to rule: this stroke or another like it, which says nothing. Nor do the
      // three beside it: one that leans fills each of them in part.
      let like = -4
      let high = -1
      for (let i = Math.max(p.first, q.first); i < Math.min(p.first + p.what.length, q.first + q.what.length); i++) {
        const [y0, y1] = [p.to[i - p.first] + 3, q.from[i - q.first] - 3]
        let [ink, top] = [0, false]
        for (let y = y0; y <= y1; y++) if (g[y * w + i] < level - 2 * CONTRAST) { ink++; if (y < y0 + clear) top = true }
        if (ink > y1 - y0) { like = i; high = -1 }
        else if (top && i - like > 3 && high < 0) high = i
        else if (ink && i - like > 3) print = true
        if (high >= 0 && i - high >= 3) return false
      }
      return print && high < 0
    }
    function unsure() { for (const m of all) stay.add(m.rule) }
    function atEnd(rule: number, side: number): boolean {
      const r = across[rule]
      return Math.abs((side ? r.first + r.what.length - 1 : r.first) - x(side ? k1 : k0)) <= d.thick / 2 + 3
    }
    function corner(p: number, q: number): boolean { return (atEnd(p, 0) && atEnd(q, 0)) || (atEnd(p, 1) && atEnd(q, 1)) }
  }
  for (const s of sides) {
    if (sides.some(o => o.top === s.top && o.bottom === s.bottom && (s.left ? o.right : o.left))) {
      group[known(s.bottom)] = known(s.top)
      joined.add(s.top).add(s.bottom)
      down.push({ rule: s.rule, at: s.top })
    } else { stay.add(s.top); stay.add(s.bottom) }
  }
  // ⚠ A line that belongs to no table stays: an underline, which tesseract reads past, and a line through a figure.
  across.forEach((r, i) => { if (!joined.has(i) && !across.some(o => o !== r && besides(r, o))) stay.add(i) })
  for (const [i, r] of across.entries()) {
    yield
    if (stay.has(i)) continue
    const rules = down.map(d => d.rule)
    if ((work += r.what.length * rules.length) > MAX_WORK) return { across: [], down: [] }
    if (strikes(g, w, h, r, rules)) stay.add(i)
    // Its table's other lines stay too, joined to it by sides or not: in the next row a single 6 may hang as deep.
    else if (hung(g, w, h, r, rules, marks)) across.forEach((o, j) => { if (o === r || besides(r, o)) stay.add(j) })
  }
  const staying = new Set([...stay].map(known))
  return { across: across.filter((_, i) => !staying.has(known(i))), down: down.filter(d => d.at < 0 || !staying.has(known(d.at))).map(d => d.rule) }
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
    yield
    for (let x0 = 0; x0 < w; x0 += 64) {
      for (let y = y0; y < y0 + 64 && y < h; y++) for (let x = x0; x < x0 + 64 && x < w; x++) t[x * h + y] = g[y * w + x]
    }
  }
  const lying = yield* chains(t, h, w, MIN_LENGTH)
  if (!lying) return 0
  const lines = (yield* rulesOf(t, h, lying, MIN_LENGTH)).filter(r => r.what.length >= 20 * r.thick)
  yield
  const marks = new Uint8Array(w * h)
  for (const r of lines) mark(h, r, marks, 1, w, 0)
  const standing = yield* chains(g, w, h, lines.length > 1 ? MIN_BOX_SIDE : MIN_LENGTH)
  if (!standing) return 0
  const { across, down } = yield* sorted(g, w, h, lines, yield* rulesOf(g, w, standing, lines.length > 1 ? MIN_BOX_SIDE : MIN_LENGTH), marks)
  yield
  marks.fill(0)
  for (const r of across) mark(h, r, marks, 1, w, 0)
  for (const r of down) mark(w, r, marks, w, 1, DOWN)
  for (const r of down) paint(g, w, r, g, w, 1, marks, 0)
  yield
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
