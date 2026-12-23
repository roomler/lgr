/**
 * Text extraction from an invoice PDF.
 * Tesseract-bg is the OCR engine; the embedded PDF text layer (poppler pdftotext)
 * is used as a higher-fidelity fast-path when present (digital invoices), else
 * pages are rasterized (pdftoppm), rid of a table's ruled lines (`scan-rules.ts`, #1529) and OCR'd with
 * `tesseract -l bul`. A master runs the same (`services/biz/doc-import/local-extract.ts`): change both.
 * Requires system binaries: poppler-utils (pdftotext, pdftoppm, pdfinfo) + tesseract-ocr(-bul).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pageWithoutRules } from './scan-rules.js'
import type { ExtractResult } from './schema.js'

const BIG = 1 << 28

export function pageCount(pdfPath: string): number {
  try {
    const out = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf-8' })
    const m = out.match(/Pages:\s+(\d+)/)
    return m ? Number(m[1]) : 1
  } catch {
    return 1
  }
}

export function nativeText(pdfPath: string): string {
  try {
    return execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', pdfPath, '-'], { encoding: 'utf-8', maxBuffer: BIG })
  } catch {
    return ''
  }
}

/** The page tesseract is to read: without ruled lines, or as it is when they cannot be taken out. */
function readable(png: string): string {
  try {
    const work = pageWithoutRules(png)
    let step = work.next()
    while (!step.done) step = work.next()
    return step.value
  } catch {
    return png
  }
}

export function tesseractText(pdfPath: string, lang = 'bul', dpi = 300): string {
  const dir = mkdtempSync(join(tmpdir(), 'ocr-'))
  try {
    execFileSync('pdftoppm', ['-r', String(dpi), '-png', pdfPath, join(dir, 'page')], { maxBuffer: BIG })
    const pngs = readdirSync(dir).filter(f => f.endsWith('.png')).sort()
    return pngs
      .map(png => {
        const page = readable(join(dir, png))
        try {
          return execFileSync('tesseract', [page, 'stdout', '-l', lang, '--psm', '6', '--dpi', String(dpi)], { encoding: 'utf-8', maxBuffer: BIG })
        } catch {
          return ''
        } finally {
          rmSync(page, { force: true })
        }
      })
      .join('\n\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A text layer is "meaningful" if it has real content (not an empty/vector-only page). */
function hasTextLayer(text: string): boolean {
  return text.replace(/\s+/g, '').length >= 40
}

export function extractPdf(pdfPath: string, opts?: { forceOcr?: boolean; lang?: string }): ExtractResult {
  const pages = pageCount(pdfPath)
  if (!opts?.forceOcr) {
    const native = nativeText(pdfPath)
    if (hasTextLayer(native)) return { text: native.trim(), method: 'native', pages }
  }
  return { text: tesseractText(pdfPath, opts?.lang ?? 'bul').trim(), method: 'tesseract', pages }
}
