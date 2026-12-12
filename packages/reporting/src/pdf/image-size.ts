/**
 * The size in pixels of an inline image, read from its header, for the kinds a letterhead may be (`logo.ts`, as
 * `org-logo.service` accepts them): PNG, JPEG and WebP. `null` when the header cannot be read.
 *
 * Used to know how wide the letterhead prints before Chrome lays the page out (`logoPrintWidthMm`). A JPEG turned
 * by its EXIF orientation (5 to 8) is reported turned, as Chrome draws it.
 */
export interface PixelSize {
  width: number
  height: number
}

export function imagePixelSize(dataUri: string): PixelSize | null {
  const comma = dataUri.indexOf(',')
  if (!dataUri.startsWith('data:image/') || comma === -1) return null
  const bytes = Buffer.from(dataUri.slice(comma + 1), 'base64')
  const size = pngSize(bytes) ?? jpegSize(bytes) ?? webpSize(bytes)
  return size && size.width > 0 && size.height > 0 ? size : null
}

/** The IHDR chunk, always the first. */
function pngSize(b: Buffer): PixelSize | null {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.toString('latin1', 12, 16) !== 'IHDR') return null
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

/** The first frame header (SOF0 to SOF15, but DHT, JPG and DAC), after any EXIF block that turns the image. */
function jpegSize(b: Buffer): PixelSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
  let at = 2
  let orientation = 1
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null
    const marker = b[at + 1]!
    // Fill bytes, then the markers that carry no length.
    if (marker === 0xff) { at += 1; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue }
    // The end of the image, or its scan data, before any frame header.
    if (marker === 0xd9 || marker === 0xda) return null
    const length = b.readUInt16BE(at + 2)
    if (length < 2) return null
    if (marker === 0xe1) orientation = exifOrientation(b.subarray(at + 4, at + 2 + length)) ?? orientation
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (frame) {
      if (at + 9 > b.length) return null
      const height = b.readUInt16BE(at + 5)
      const width = b.readUInt16BE(at + 7)
      return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height }
    }
    at += 2 + length
  }
  return null
}

/** The Orientation tag (0x0112) of an APP1 EXIF block's first directory. */
function exifOrientation(app1: Buffer): number | null {
  if (app1.length < 14 || app1.toString('latin1', 0, 6) !== 'Exif\0\0') return null
  const tiff = app1.subarray(6)
  const order = tiff.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') return null
  const u16 = (at: number) => (order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const u32 = (at: number) => (order === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at))
  const dir = u32(4)
  if (dir + 2 > tiff.length) return null
  for (let i = 0, n = u16(dir); i < n; i++) {
    const entry = dir + 2 + i * 12
    if (entry + 12 > tiff.length) return null
    if (u16(entry) === 0x0112) return u16(entry + 8)
  }
  return null
}

/** The lossy (VP8), lossless (VP8L) and extended (VP8X) headers. */
function webpSize(b: Buffer): PixelSize | null {
  if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null
  const kind = b.toString('latin1', 12, 16)
  if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (kind === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 }
  return null
}
