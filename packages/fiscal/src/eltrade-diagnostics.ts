/** What an Eltrade says of itself in 5Ah. Out of `eltrade.ts`, which is on the large-files list (FR-32.26). */

export interface EltradeDiagnostics {
  model?: string
  firmwareVersion?: string
  serialNumber?: string
  fiscalMemoryNumber?: string
  raw: string
}

const SERIAL = /^[A-Z]{2}\d{6}$/

/**
 * 5Ah answer. The protocol lists `<Name>,<FwRev> <FwDate> <FwTime>,<Chk>,<Sw>,<Ser>,<FM>`
 * but real devices send an extra field (ErpNet.FP reads 7), so fields are recognised by
 * shape rather than position: the serial is two letters + six digits (ED123456), and the number of
 * the fiscal memory is what stands right after it: v1.1.1 p. 19, „FM - Number of the fiscal module - 8 bytes".
 *
 * ⚠ #1650: that number is kept with every fiscal receipt, for the storno that names it (Н-18 чл. 31 ал. 2), so never a
 * guess: with it missing, the last eight digits of an answer are `<Sw>`, the switches. Zeros are a memory with none yet.
 */
export function parseEltradeDiagnostics(text: string): EltradeDiagnostics {
  const fields = text.split(',').map(f => f.trim())
  const at = fields.findIndex(f => SERIAL.test(f))
  const serialNumber = fields[at]
  const after = serialNumber && fields[at + 1]
  const fiscalMemoryNumber = after && /^\d{8}$/.test(after) && after !== '00000000' ? after : undefined
  const firmwareVersion = fields.find(f => /\d{2}[A-Za-z]{3}\d{2}/.test(f)) ?? fields[1]
  return {
    model: fields[0] || undefined,
    firmwareVersion: firmwareVersion || undefined,
    serialNumber,
    fiscalMemoryNumber,
    raw: text,
  }
}
