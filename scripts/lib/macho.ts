/**
 * What a macOS program or library says of itself (64-bit Mach-O, one processor): the libraries it loads, where it
 * looks for them, and the oldest macOS it runs on. Read from the bytes, so a home for a Mac is checked on the
 * machine that builds it, whatever that is (FR-20 B27; `importsOf` in `fetch-pdf-tools.ts` is the Windows one).
 */
import { closeSync, openSync, readSync } from 'node:fs'

const MAGIC_64 = 0xfeedfacf
const ARM64 = 0x0100000c
/** LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB. */
const LOADS = new Set([0xc, 0x80000018, 0x8000001f])
const RPATH = 0x8000001c
const BUILD_VERSION = 0x32

export interface MachO {
  arm64: boolean
  /** Each library it loads, as it names it (`@rpath/libpng16.16.dylib`, `/usr/lib/libSystem.B.dylib`). */
  loads: string[]
  rpaths: string[]
  /** The oldest macOS it runs on (`13.0`), when it says so. */
  minos: string | null
}

/** The first bytes say whether a file is macOS code for one processor. */
export function isMachO(file: string): boolean {
  const head = Buffer.alloc(4)
  const fd = openSync(file, 'r')
  try {
    return readSync(fd, head, 0, 4, 0) === 4 && head.readUInt32LE(0) === MAGIC_64
  } finally {
    closeSync(fd)
  }
}

export function readMachO(bytes: Buffer): MachO {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== MAGIC_64) throw new Error('not a 64-bit macOS program or library')
  const out: MachO = { arm64: bytes.readUInt32LE(4) === ARM64, loads: [], rpaths: [], minos: null }
  let at = 32
  for (let i = bytes.readUInt32LE(16); i > 0; i--) {
    const command = bytes.readUInt32LE(at)
    const size = bytes.readUInt32LE(at + 4)
    // The text of a command stands at the offset it names and ends at the first zero or at the command's end.
    const text = () => bytes.toString('utf8', at + bytes.readUInt32LE(at + 8), at + size).split('\0')[0]!
    if (LOADS.has(command)) out.loads.push(text())
    else if (command === RPATH) out.rpaths.push(text())
    else if (command === BUILD_VERSION) {
      const v = bytes.readUInt32LE(at + 12)
      out.minos = `${v >>> 16}.${(v >>> 8) & 0xff}`
    }
    at += size
  }
  return out
}
