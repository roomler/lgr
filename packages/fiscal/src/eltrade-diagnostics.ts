/** What an Eltrade says of itself in 5Ah. Out of `eltrade.ts`, which is on the large-files list (FR-32.26). */
import { memoryInDiagnostics } from './memory-number.js'

export interface EltradeDiagnostics {
  model?: string
  firmwareVersion?: string
  serialNumber?: string
  fiscalMemoryNumber?: string
  raw: string
}

/**
 * 5Ah answer. The protocol lists `<Name>,<FwRev> <FwDate> <FwTime>,<Chk>,<Sw>,<Ser>,<FM>`
 * but real devices send an extra field (ErpNet.FP reads 7), so fields are recognised by
 * shape rather than position: the serial is two letters + six digits (ED123456), the fiscal
 * memory number the eight digits beside it (`memoryInDiagnostics`).
 */
export function parseEltradeDiagnostics(text: string): EltradeDiagnostics {
  const fields = text.split(',').map(f => f.trim())
  const serialNumber = fields.find(f => /^[A-Z]{2}\d{6}$/.test(f))
  const fiscalMemoryNumber = memoryInDiagnostics(text)
  const firmwareVersion = fields.find(f => /\d{2}[A-Za-z]{3}\d{2}/.test(f)) ?? fields[1]
  return {
    model: fields[0] || undefined,
    firmwareVersion: firmwareVersion || undefined,
    serialNumber,
    fiscalMemoryNumber,
    raw: text,
  }
}
