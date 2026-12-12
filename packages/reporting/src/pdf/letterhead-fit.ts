import { LOGO_BOX_MM } from './logo.js'

/**
 * The letterhead is as tall as the title beside it (owner, 2026-12-12): on every printed document whose logo shares the
 * title's line (`logoTitleRow`), the logo's lowest visible pixel is level with the lowest ink of the title block's last
 * line (on an invoice, the bottom of „ОРИГИНАЛ" under „ФАКТУРА"), its top stays at the top of the line, its proportions
 * are kept, and it is never larger than `LOGO_BOX_MM`. A transparent or white margin in the file does not count: the
 * visible part is what aligns, so a file with empty rows at its bottom does not print floating above the line.
 *
 * Decided in the Chrome that prints, where the text is laid out (`base.pdf.ts` runs it before every print and every
 * measurement): the page runs no script, but Puppeteer's `evaluate` goes through the debugger (`lockPage`). Per line:
 *   1. the logo's visible box: the image drawn on a canvas, every pixel that prints darker than `LOGO_INK_MIN` counts;
 *   2. the logo is collapsed first, so the title has the widest room it can get (`LOGO_CSS` caps the title's column by
 *      the logo's width), then the baseline of the title block's last line is read off a zero-size inline-block put
 *      right after its last character, and that line's ink below it is the glyphs' own (`measureText` on a canvas, in
 *      the line's font, at `MEASURE_SCALE` times its size so that hinting rounds nothing that shows);
 *   3. the visible box is scaled to reach from the top of the line to that ink, within the box, and cropped to it (a
 *      wrapper with its overflow hidden), and the line's `--logo-w` is set to the width it prints at;
 *   4. that changes the title's room, so 2 and 3 repeat until the size holds. Where the line cannot hold all three, the
 *      logo gives way to its column, never the page (`LOGO_CSS`);
 *   5. where something on the line still reaches past its right edge (a font wider than the one the line was tried
 *      in, as Linux Chrome's DejaVu Sans is beside Windows' Arial), the logo narrows by that much, its proportions kept,
 *      until nothing does: never the page (owner, 2026-12-12).
 * A line without a logo, a logo with nothing visible, or a title with no text is left as `LOGO_CSS` prints it.
 *
 * ⚠ It is measured at the width the page prints at: Chrome lays a print out again at the paper's width, so the caller
 * passes that width (`fitLetterheads`), and the measurement holds only if the print's layout is the screen's at that
 * width, as it is for every form (no print-only stylesheet).
 */

/** A pixel of a logo counts as visible when it prints this much darker than the paper, of 255 (about 10%). */
export const LOGO_INK_MIN = 26

/** The title's glyphs are measured at this multiple of their size: hinting rounds a glyph's bounds to whole pixels. */
const MEASURE_SCALE = 32

const PX_PER_MM = 96 / 25.4

/** What the fit did on one line: `null` where it left the line as it was. Sizes and positions in CSS px. */
export interface LetterheadFit {
  /** The logo's visible box in the file, in its pixels. */
  visible: { x: number; y: number; width: number; height: number; naturalWidth: number; naturalHeight: number }
  /** The printed logo (its visible part): where it starts and how large it prints. */
  top: number
  width: number
  height: number
  /** The lowest ink of the title block's last line. */
  inkBottom: number
  /** Why it is not as tall as the title: the box, or its column (it gave way). `null` when it is. */
  bounded: 'box' | 'column' | null
}

/**
 * A logo of more pixels than this is scanned for its visible part scaled down to it (its box rounded outwards): the
 * shops' 1374 x 854 px is scanned whole. An upload is resized to 1200 x 400 px (`useImageResize`), but one that came
 * another way may be far larger.
 */
const MAX_SCAN_PIXELS = 4_000_000

interface FitArgs {
  boxWidth: number
  boxHeight: number
  inkMin: number
  scale: number
  maxScanPixels: number
  bodyWidth: number | null
}

/**
 * Runs in the page (serialised by Puppeteer): nothing from this module's scope is visible to it.
 *
 * NB the `--logo-w` it sets is the logo's printed width; `LOGO_CSS` reads it for the line's columns.
 */
function fitInPage(args: FitArgs): (LetterheadFit | null)[] {
  const rows = Array.from(document.querySelectorAll('div.title-row')) as HTMLElement[]
  if (!rows.length) return []
  const body = document.body
  const oldWidth = body.style.getPropertyValue('width')
  const oldPriority = body.style.getPropertyPriority('width')
  if (args.bodyWidth) body.style.setProperty('width', `${args.bodyWidth}px`, 'important')
  const boxes = new Map<string, Visible | null>()
  const ruler = (document.createElement('canvas').getContext('2d')) as CanvasRenderingContext2D
  try {
    return rows.map(fitRow)
  } finally {
    if (args.bodyWidth) {
      if (oldWidth) body.style.setProperty('width', oldWidth, oldPriority)
      else body.style.removeProperty('width')
    }
  }

  interface Visible { x: number; y: number; width: number; height: number; naturalWidth: number; naturalHeight: number }

  /**
   * The part of the image that prints: every pixel darker than the paper by more than `inkMin`. An image of more than
   * `maxScanPixels` is scanned scaled down to that, and its box rounded outwards. `null` when nothing prints, or when
   * the image cannot be read.
   */
  function visibleBox(img: HTMLImageElement): Visible | null {
    const key = img.currentSrc || img.src
    if (boxes.has(key)) return boxes.get(key)!
    const w = img.naturalWidth
    const h = img.naturalHeight
    let found: Visible | null = null
    try {
      const k = Math.min(1, Math.sqrt(args.maxScanPixels / (w * h)))
      const sw = Math.max(1, Math.round(w * k))
      const sh = Math.max(1, Math.round(h * k))
      const canvas = document.createElement('canvas')
      canvas.width = sw
      canvas.height = sh
      const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D
      ctx.drawImage(img, 0, 0, sw, sh)
      const px = ctx.getImageData(0, 0, sw, sh).data
      let top = sh
      let bottom = -1
      let left = sw
      let right = -1
      for (let y = 0; y < sh; y++) {
        let i = y * sw * 4
        for (let x = 0; x < sw; x++, i += 4) {
          const alpha = px[i + 3]!
          if (!alpha) continue
          const ink = (255 - Math.min(px[i]!, px[i + 1]!, px[i + 2]!)) * alpha / 255
          if (ink <= args.inkMin) continue
          if (y < top) top = y
          bottom = y
          if (x < left) left = x
          if (x > right) right = x
        }
      }
      if (bottom >= 0) {
        const x0 = Math.floor(left * w / sw)
        const y0 = Math.floor(top * h / sh)
        const x1 = Math.min(w, Math.ceil((right + 1) * w / sw))
        const y1 = Math.min(h, Math.ceil((bottom + 1) * h / sh))
        found = { x: x0, y: y0, width: x1 - x0, height: y1 - y0, naturalWidth: w, naturalHeight: h }
      }
    } catch {
      // An image the canvas may not read (it never should: a letterhead is an inline image) prints as `LOGO_CSS` has it.
      found = null
    }
    boxes.set(key, found)
    return found
  }

  /** The text nodes of an element that print something: white space that collapses away prints nothing. */
  function printedTexts(el: Element): Text[] {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const texts: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n as Text
      if (/[^ \t\n\r\f]/.test(t.data) && t.parentElement && t.parentElement.getClientRects().length) texts.push(t)
    }
    return texts
  }

  /** How far the glyphs of `text` reach below their baseline, in the font `el` sets them in. */
  function descent(text: string, el: Element): number {
    const cs = getComputedStyle(el)
    const shown = cs.textTransform === 'uppercase' ? text.toUpperCase() : cs.textTransform === 'lowercase' ? text.toLowerCase() : text
    ruler.font = `${cs.fontStyle} ${cs.fontWeight} ${parseFloat(cs.fontSize) * args.scale}px ${cs.fontFamily}`
    return Math.max(0, ruler.measureText(shown).actualBoundingBoxDescent / args.scale)
  }

  /** The lowest ink of the block's last line, in px from the top of the page; `null` when the block has no text. */
  function inkBottom(block: Element): number | null {
    const texts = printedTexts(block)
    const last = texts[texts.length - 1]
    if (!last) return null
    // The last line's baseline: a zero-size inline-block right after its last character sits on it.
    const probe = document.createElement('span')
    probe.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;vertical-align:baseline'
    const range = document.createRange()
    range.setStart(last, last.data.search(/[ \t\n\r\f]*$/))
    range.collapse(true)
    range.insertNode(probe)
    const baseline = probe.getBoundingClientRect().bottom
    const parent = probe.parentNode!
    probe.remove()
    parent.normalize()
    // Its ink below the baseline: the glyphs on that line (a non-breaking space alone, a blank line, has none).
    let lowest = 0
    for (const text of printedTexts(block)) {
      let line = ''
      for (let i = 0; i < text.data.length;) {
        const ch = String.fromCodePoint(text.data.codePointAt(i)!)
        if (!/\s/.test(ch)) {
          range.setStart(text, i)
          range.setEnd(text, i + ch.length)
          const r = range.getBoundingClientRect()
          if (r.height > 0 && r.top < baseline && r.bottom > baseline) line += ch
        }
        i += ch.length
      }
      if (line) lowest = Math.max(lowest, descent(line, text.parentElement!))
    }
    return baseline + lowest
  }

  /**
   * How far the line reaches past its right edge, in px (0 or less: it does not): the boxes of the title's and the
   * number block's cells and of everything in them. The logo's cell is left out: its image is wider than its crop.
   */
  function reach(row: HTMLElement): number {
    let far = -Infinity
    for (const cell of Array.from(row.children)) {
      if (cell.classList.contains('title-row-logo')) continue
      for (const el of [cell, ...Array.from(cell.querySelectorAll('*'))]) far = Math.max(far, el.getBoundingClientRect().right)
    }
    return far - row.getBoundingClientRect().right
  }

  function fitRow(row: HTMLElement): LetterheadFit | null {
    const cell = row.querySelector(':scope > .title-row-logo') as HTMLElement | null
    const title = row.querySelector(':scope > .title-row-title')
    const img = cell?.querySelector('img.org-logo') as HTMLImageElement | null
    if (!cell || !title || !img || !img.complete || !img.naturalWidth) return null
    const vis = visibleBox(img)
    if (!vis || !printedTexts(title).length) return null
    // Whatever goes wrong leaves the line as it was, never a print that fails or a logo collapsed to nothing.
    const before = { logoWidth: row.style.getPropertyValue('--logo-w'), imgStyle: img.getAttribute('style') }
    const wrapped = img.parentElement!.classList.contains('org-logo-crop')
    const crop = wrapped ? img.parentElement! : document.createElement('div')
    if (!wrapped) {
      crop.className = 'org-logo-crop'
      img.before(crop)
      crop.append(img)
    }
    const restore = () => {
      if (!wrapped) {
        crop.before(img)
        crop.remove()
      }
      if (before.imgStyle === null) img.removeAttribute('style')
      else img.setAttribute('style', before.imgStyle)
      row.style.setProperty('--logo-w', before.logoWidth)
      return null
    }
    const apply = (s: number) => {
      crop.style.cssText = `display:block;overflow:hidden;width:${vis.width * s}px;height:${vis.height * s}px`
      img.style.cssText = `display:block;max-width:none;max-height:none;width:${vis.naturalWidth * s}px;`
        + `height:${vis.naturalHeight * s}px;margin:${-vis.y * s}px 0 0 ${-vis.x * s}px`
      row.style.setProperty('--logo-w', `${vis.width * s}px`)
    }
    try {
      // Collapsed first: the title gets the widest room the line gives it, and the logo grows from there to the
      // smallest size that holds (a larger one narrows the title's room, which can only make the title taller).
      apply(0)
      let scale = 0
      let ink = 0
      let bounded: LetterheadFit['bounded'] = null
      for (let round = 0; round < 8; round++) {
        const top = crop.getBoundingClientRect().top
        const bottom = inkBottom(title)
        if (bottom === null || bottom <= top) return restore()
        ink = bottom
        const tall = (bottom - top) / vis.height
        const box = Math.min(args.boxWidth / vis.width, args.boxHeight / vis.height)
        let next = Math.min(tall, box)
        bounded = next < tall ? 'box' : null
        apply(next)
        const room = cell.getBoundingClientRect().width
        if (vis.width * next > room + 0.01) {
          next = room / vis.width
          bounded = 'column'
          apply(next)
        }
        const settled = Math.abs(next - scale) * vis.height < 0.01
        scale = next
        if (settled) break
      }
      // 5. Nothing on the line may reach past its right edge. In a font wider than the one it was tried in (Linux
      // Chrome's DejaVu Sans against Windows' Arial) the title's longest word, the block's widest value and the logo at
      // its column's floor can need more than the line: the logo gives way by what reaches past, its column's floor
      // follows it (the smaller of `--logo-w` and 27%), and the line is measured again. Where narrowing it does not
      // pull the line in, or would take all of it, it keeps its size: the logo is not what is too wide.
      let past = reach(row)
      for (let round = 0; round < 4 && past > 0.01; round++) {
        const next = scale - past / vis.width
        if (next <= 0) break
        apply(next)
        const now = reach(row)
        if (now > past - 0.01) {
          apply(scale)
          break
        }
        scale = next
        bounded = 'column'
        past = now
      }
      const r = crop.getBoundingClientRect()
      return { visible: vis, top: r.top, width: r.width, height: r.height, inkBottom: ink, bounded }
    } catch {
      return restore()
    }
  }
}

/**
 * Size every letterhead on the page to the title beside it (see the top of this file). `bodyWidth` is the width the
 * page's body prints at, in CSS px (`null`: as the page is laid out now, which a measurement's own stylesheet sets).
 * What it did, a line each, for the tests.
 */
export async function fitLetterheads(page: any, bodyWidth: number | null): Promise<(LetterheadFit | null)[]> {
  const args: FitArgs = {
    boxWidth: LOGO_BOX_MM.width * PX_PER_MM,
    boxHeight: LOGO_BOX_MM.height * PX_PER_MM,
    inkMin: LOGO_INK_MIN,
    scale: MEASURE_SCALE,
    maxScanPixels: MAX_SCAN_PIXELS,
    bodyWidth,
  }
  return page.evaluate(fitInPage, args)
}
