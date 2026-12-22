import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PDF_PROGRAMS, importsOf, missingImports, readPdfToolsLock, toolsNotice } from '../../../../scripts/fetch-pdf-tools.ts'

/** FR-20.88 (FR-20 B33): what a Windows server reads a PDF with, whole and with its licences beside it. */

const scratch = mkdtempSync(join(tmpdir(), 'lgr-pdf-tools-test-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** The least 64-bit Windows program that names `dlls` in its import table and `delayed` in the delay one. */
function program(dlls: string[], delayed: string[] = []): Buffer {
  const b = Buffer.alloc(2048)
  b.writeUInt32LE(0x40, 0x3c)
  b.write('PE\0\0', 0x40, 'latin1')
  b.writeUInt16LE(1, 0x46) // one section
  b.writeUInt16LE(240, 0x54)
  b.writeUInt16LE(0x20b, 0x58)
  const section = 0x58 + 240
  b.writeUInt32LE(0x1000, section + 12) // its address, its size and where it stands
  b.writeUInt32LE(1024, section + 16)
  b.writeUInt32LE(1024, section + 20)
  let text = 1024 + 512
  const table = (dir: number, at: number, size: number, name: number, names: string[]) => {
    if (!names.length) return
    b.writeUInt32LE(0x1000 + at - 1024, 0x58 + 112 + 8 * dir)
    names.forEach((n, i) => {
      b.writeUInt32LE(0x1000 + text - 1024, at + i * size + name)
      text += b.write(`${n}\0`, text, 'latin1')
    })
  }
  table(1, 1024, 20, 12, dlls)
  table(13, 1024 + 256, 32, 4, delayed)
  return b
}

describe('the PDF tools of a Windows server', () => {
  it('names what a program loads, at its start and later', () => {
    expect(importsOf(program(['KERNEL32.dll', 'poppler.dll'], ['late.dll']))).toEqual(['KERNEL32.dll', 'poppler.dll', 'late.dll'])
  })

  it('refuses a library that neither the tools nor a clean Windows has, the C++ runtime among them', () => {
    writeFileSync(join(scratch, 'pdftotext.exe'), program(['KERNEL32.dll', 'Poppler.dll', 'api-ms-win-crt-heap-l1-1-0.dll'], ['late.dll']))
    writeFileSync(join(scratch, 'poppler.dll'), program(['MSVCP140.dll']))
    expect(missingImports(scratch).sort()).toEqual(['pdftotext.exe needs late.dll', 'poppler.dll needs MSVCP140.dll'])
    for (const dll of ['late.dll', 'msvcp140.dll']) writeFileSync(join(scratch, dll), program(['KERNEL32.dll']))
    expect(missingImports(scratch)).toEqual([])
  })

  it('pins the four programs, Bulgarian, and every package by its checksum', () => {
    const lock = readPdfToolsLock()
    const files = lock.packages.flatMap(p => p.files.map(f => basename(f)))
    for (const p of PDF_PROGRAMS) expect(files).toContain(p)
    expect(new Set(files).size).toBe(files.length)
    expect(lock.packages.map(p => p.tessdata).filter(Boolean)).toEqual(['share/tessdata/bul.traineddata'])
    expect(lock.tree).toMatch(/^sha256:[0-9a-f]{64}$/)
    for (const p of lock.packages) {
      expect({ name: p.name, sha: /^[0-9a-f]{64}$/.test(p.sha256), url: p.url.startsWith('https://conda.anaconda.org/conda-forge/win-64/') }).toEqual({ name: p.name, sha: true, url: true })
    }
  })

  it('ships each part with its licence text, and the source of each part under the GPL, the LGPL or the MPL', () => {
    const lock = readPdfToolsLock()
    const notice = toolsNotice(lock)
    for (const p of lock.packages) {
      expect({ name: p.name, texts: p.licences.length > 0 }).toEqual({ name: p.name, texts: true })
      expect({ name: p.name, source: !!p.source }).toEqual({ name: p.name, source: /GPL|MPL/.test(p.licence) })
      expect(notice).toContain(`${p.name} ${p.version}  (${p.licence})`)
    }
    expect(lock.packages.filter(p => p.source).map(p => p.name)).toEqual(['poppler', 'libiconv', 'libpsl'])
  })
})
