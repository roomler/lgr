import { inflateSync } from 'node:zlib'

/** One printed page: where its body is cut off and where its page foot starts, in CSS px from the sheet's top. */
export interface PageGeometry {
  /** The sheet's height. */
  sheet: number
  /** The bottom of the page area: Chrome clips the body there, so no line of it is drawn lower. */
  bodyBottom: number
  /** The highest point of what the footer template draws (its rule, or the top of its text), or null when it draws nothing. */
  footTop: number | null
}

const NUM = String.raw`(-?[\d.]+)`
const DEVICE_CTM = new RegExp(String.raw`^${NUM} 0 0 -${NUM} 0 ${NUM} cm$`)
const RECT = new RegExp(String.raw`^${NUM} ${NUM} ${NUM} ${NUM} re$`)
const SCALE_CTM = new RegExp(String.raw`^${NUM} 0 0 ${NUM} ${NUM} ${NUM} cm$`)
const FONT = new RegExp(String.raw`^/\S+ ${NUM} Tf$`)
const TEXT_AT = new RegExp(String.raw`^${NUM} ${NUM} ${NUM} ${NUM} ${NUM} ${NUM} Tm$`)

/**
 * Where each page of a PDF Chrome printed puts its body and its page foot, read from the page's
 * drawing commands. Nothing in the repository reads a PDF back, and a picture of the page cannot
 * tell the foot from a line, so this reads what Chrome (Skia) writes: one content stream per page,
 *   - first the body, inside a clip of the page area (`x y w h re` in 1/300 in units, under the
 *     sheet's own transform `k 0 0 -k 0 H cm`), then scaled to CSS px (`3.125 0 0 3.125 … cm`);
 *   - then the header and footer templates, inside a clip of the whole sheet (`0 0 W H re`) and
 *     in CSS px from its top left: a rule is an `re`, a text line a `Tm` after its font's `Tf`.
 * Because the body is clipped to the page area, a foot that starts below `bodyBottom` meets no
 * line, whatever the page holds. Only what the templates draw in the lower half of the sheet
 * counts as the foot (a header would draw in the upper one).
 *
 * Measured on Chrome 151 (#1256). A Chrome that writes its pages otherwise makes this find no page
 * or no clip, and the caller's expectations fail: it never passes on what it did not read.
 */
export function pdfPageGeometry(pdf: Uint8Array): PageGeometry[] {
  const buf = Buffer.from(pdf)
  const raw = buf.toString('latin1')
  const pages: PageGeometry[] = []
  const object = /(\d+) 0 obj\s*<<([\s\S]*?)>>\s*stream\r?\n/g
  let m: RegExpExecArray | null
  while ((m = object.exec(raw))) {
    if (!/FlateDecode/.test(m[2])) continue
    const start = m.index + m[0].length
    let text: string
    try {
      text = inflateSync(buf.subarray(start, raw.indexOf('endstream', start))).toString('latin1')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/)
    if (!DEVICE_CTM.test(lines[0] ?? '')) continue
    const page = readPage(lines)
    if (page) pages.push(page)
  }
  return pages
}

/** A rectangle that the next command makes the clip (`W n`, or `W* n`). */
const clips = (lines: string[], i: number) => RECT.test(lines[i]) && /^W\*? n$/.test(lines[i + 1] ?? '')

function readPage(lines: string[]): PageGeometry | null {
  // The body: the first clip, then the first scale into CSS px.
  const clipAt = lines.findIndex((_, i) => clips(lines, i))
  if (clipAt === -1) return null
  const [, , cy, , ch] = RECT.exec(lines[clipAt])!.map(Number)
  const scaleLine = lines.slice(clipAt).find(l => SCALE_CTM.test(l))
  if (!scaleLine) return null
  const scale = Number(SCALE_CTM.exec(scaleLine)![1])

  // The templates: everything after the clip of the whole sheet, from its corner and taller than the page area.
  const sheetAt = lines.findIndex((l, i) => i > clipAt && clips(lines, i) && /^0 0 /.test(l) && Number(RECT.exec(l)![4]) > cy + ch)
  if (sheetAt === -1) return null
  const sheet = Number(RECT.exec(lines[sheetAt])![4]) / scale
  let footTop: number | null = null
  let fontSize = 0
  const reach = (y: number) => {
    if (y > sheet / 2) footTop = footTop === null ? y : Math.min(footTop, y)
  }
  for (const line of lines.slice(sheetAt + 1)) {
    const font = FONT.exec(line)
    if (font) fontSize = Number(font[1])
    const rect = RECT.exec(line)
    if (rect) reach(Math.min(Number(rect[2]), Number(rect[2]) + Number(rect[4])))
    const at = TEXT_AT.exec(line)
    // A glyph reaches no higher than its font's size above its baseline.
    if (at) reach(Number(at[6]) - fontSize)
  }
  return { sheet, bodyBottom: (cy + ch) / scale, footTop }
}
