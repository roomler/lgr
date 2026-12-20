/**
 * #1431: a ZIP of files the page already holds (the list Export's „Original / ZIP": each document's print). The files
 * are STORED, not deflated: a PDF is compressed inside already and an .xlsx is itself a ZIP, so deflating them again
 * saves next to nothing, and a stored archive needs no library. Names are UTF-8 (general purpose flag 11), so a
 * Cyrillic number opens under its own name in Windows Explorer and in `unzip`.
 *
 * Limits of the format kept here: no ZIP64, so under 65 535 files and 4 GiB in all; the Export sends at most 1000.
 */

export interface ZipEntry {
  name: string
  data: Uint8Array
}

let CRC_TABLE: Uint32Array | undefined

function crcTable(): Uint32Array {
  if (CRC_TABLE) return CRC_TABLE
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  CRC_TABLE = table
  return table
}

/** CRC-32 (IEEE 802.3), the checksum a ZIP entry carries. */
export function crc32(data: Uint8Array): number {
  const table = crcTable()
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** The MS-DOS time and date a ZIP entry carries, in local time as archivers read it. */
function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

/**
 * A file name safe in an archive and on Windows: no path separators or characters Windows refuses, no control
 * characters, never empty. A supplier's number „12/2026" becomes „12_2026".
 */
export function zipSafeName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').trim()
  return cleaned || '_'
}

/**
 * Names made unique the way a file manager does: the second „0000123.pdf" is „0000123 (2).pdf". Two documents may
 * share a number (two suppliers' bills), and an archive with one name twice keeps only one file when extracted.
 */
export function uniqueNames(names: readonly string[]): string[] {
  const taken = new Set<string>()
  return names.map((name) => {
    if (!taken.has(name.toLowerCase())) {
      taken.add(name.toLowerCase())
      return name
    }
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let n = 2; ; n++) {
      const next = `${stem} (${n})${ext}`
      if (!taken.has(next.toLowerCase())) {
        taken.add(next.toLowerCase())
        return next
      }
    }
  })
}

/** The archive's bytes: each entry stored, then the central directory. */
export function buildZip(entries: readonly ZipEntry[], when: Date = new Date()): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const { time, date } = dosDateTime(when)
  const FLAG_UTF8 = 0x0800
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const crc = crc32(entry.data)
    const size = entry.data.length

    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true) // local file header
    lv.setUint16(4, 20, true) // version needed: 2.0
    lv.setUint16(6, FLAG_UTF8, true)
    lv.setUint16(8, 0, true) // stored
    lv.setUint16(10, time, true)
    lv.setUint16(12, date, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, size, true)
    lv.setUint32(22, size, true)
    lv.setUint16(26, name.length, true)
    lv.setUint16(28, 0, true)
    local.set(name, 30)

    const dir = new Uint8Array(46 + name.length)
    const dv = new DataView(dir.buffer)
    dv.setUint32(0, 0x02014b50, true) // central directory header
    dv.setUint16(4, 20, true) // made by: 2.0, MS-DOS attributes
    dv.setUint16(6, 20, true)
    dv.setUint16(8, FLAG_UTF8, true)
    dv.setUint16(10, 0, true)
    dv.setUint16(12, time, true)
    dv.setUint16(14, date, true)
    dv.setUint32(16, crc, true)
    dv.setUint32(20, size, true)
    dv.setUint32(24, size, true)
    dv.setUint16(28, name.length, true)
    // extra, comment, disk number, internal and external attributes: all zero
    dv.setUint32(42, offset, true)
    dir.set(name, 46)

    parts.push(local, entry.data)
    central.push(dir)
    offset += local.length + size
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true) // end of central directory
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  const out = new Uint8Array(offset + centralSize + end.length)
  let at = 0
  for (const p of [...parts, ...central, end]) {
    out.set(p, at)
    at += p.length
  }
  return out
}
