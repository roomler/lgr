import { describe, it, expect } from 'bun:test'
import { buildZip, crc32, uniqueNames, zipSafeName } from 'ui-shared/composables/zip'

/**
 * #1431: the list Export's „Original / ZIP" bundles each document's print in a stored ZIP made in the page
 * (`ui-shared/composables/zip.ts`). The archive is read back here by its own structure, the way an archiver reads it:
 * the central directory from the end record, each entry's local header, its name, size and checksum.
 */

interface ReadEntry { name: string; data: Uint8Array; crc: number; flags: number; method: number }

function readZip(zip: Uint8Array): ReadEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const endAt = zip.length - 22
  expect(view.getUint32(endAt, true)).toBe(0x06054b50)
  const count = view.getUint16(endAt + 10, true)
  const dirSize = view.getUint32(endAt + 12, true)
  let at = view.getUint32(endAt + 16, true)
  expect(at + dirSize).toBe(endAt)
  const decoder = new TextDecoder()
  const out: ReadEntry[] = []
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50)
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    const crc = view.getUint32(at + 16, true)
    const size = view.getUint32(at + 20, true)
    const nameLen = view.getUint16(at + 28, true)
    const extraLen = view.getUint16(at + 30, true)
    const commentLen = view.getUint16(at + 32, true)
    const localAt = view.getUint32(at + 42, true)
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLen))
    // The local header says the same, and the data follows it.
    expect(view.getUint32(localAt, true)).toBe(0x04034b50)
    expect(view.getUint32(localAt + 14, true)).toBe(crc)
    expect(view.getUint32(localAt + 22, true)).toBe(size)
    const localNameLen = view.getUint16(localAt + 26, true)
    const localExtraLen = view.getUint16(localAt + 28, true)
    expect(decoder.decode(zip.subarray(localAt + 30, localAt + 30 + localNameLen))).toBe(name)
    const dataAt = localAt + 30 + localNameLen + localExtraLen
    out.push({ name, data: zip.subarray(dataAt, dataAt + size), crc, flags, method })
    at += 46 + nameLen + extraLen + commentLen
  }
  return out
}

describe('the ZIP of the documents\' prints (#1431)', () => {
  it('holds every file under its name, byte for byte, stored, with a UTF-8 name and the right checksum', () => {
    const pdf = new TextEncoder().encode('%PDF-1.7\n' + 'x'.repeat(5000) + '\n%%EOF')
    const sheet = new Uint8Array([0x50, 0x4b, 3, 4, 0, 255, 128, 7])
    const zip = buildZip([
      { name: 'INV-00001.pdf', data: pdf },
      { name: 'ФАК-0000123.xlsx', data: sheet },
    ], new Date(2026, 11, 20, 14, 30, 10))
    const entries = readZip(zip)
    expect(entries.map((e) => e.name)).toEqual(['INV-00001.pdf', 'ФАК-0000123.xlsx'])
    expect([...entries[0].data]).toEqual([...pdf])
    expect([...entries[1].data]).toEqual([...sheet])
    for (const e of entries) {
      expect(e.method).toBe(0)
      expect(e.flags & 0x0800).toBe(0x0800)
      expect(e.crc).toBe(Bun.hash.crc32(e.data) >>> 0)
    }
  })

  it('the checksum is CRC-32 as every archiver computes it', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    expect(crc32(new Uint8Array())).toBe(0)
  })

  it('an empty archive is the end record alone', () => {
    const zip = buildZip([])
    expect(zip.length).toBe(22)
    expect(readZip(zip)).toEqual([])
  })

  it('a number with a slash or a character Windows refuses becomes a file name, never a folder', () => {
    expect(zipSafeName('12/2026.pdf')).toBe('12_2026.pdf')
    expect(zipSafeName('a\\b:c*d?"e<f>g|h.pdf')).toBe('a_b_c_d__e_f_g_h.pdf')
    expect(zipSafeName('  ..  ')).toBe('_')
  })

  it('two documents of one number keep both files: the second is „(2)"', () => {
    expect(uniqueNames(['0000123.pdf', '0000123.pdf', 'INV-1.pdf', '0000123.PDF'])).toEqual(['0000123.pdf', '0000123 (2).pdf', 'INV-1.pdf', '0000123 (3).PDF'])
  })
})
