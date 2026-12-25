/**
 * #1650: the individual number of a device's fiscal memory, out of the answer each protocol gives it in. A storno names
 * the memory of the receipt it reverses (Н-18 чл. 31 ал. 2), so it is kept with the receipt while the device still says it.
 *
 * ⚠ Never a guess: a wrong number stands on a legal record. Anything that does not read as one is no number.
 *
 * - **5Ah**, the ISL devices. Eltrade v1.1.1 p. 19: `<Name>,<FwRev><Sp><FwDate><Sp><FwTime>,<Chk>,<Sw>,<Ser>,<FM>`, „FM -
 *   Number of the fiscal module - 8 bytes". Datecs P v1.00BG p. 29 the same, „Fiscal Memory ID: 8 bytes". Daisy v1.0 p. 28:
 *   `…,{ChekSum},{Sw},{Country},{SerNum},{FM}`. ⚠ Datecs C v2.04BG p. 22 writes the two the other way round, `<FM>,<Ser>`.
 * - **60h**, Tremol (ZFP, 1910211454) p. 25: `<SerialNumber[8]> <;> <FMNumber[8]>`.
 */
import { decodeCp1251 } from './cp1251.js'
import { ISL, ISL_SEQ_SPAN, buildIslFrame, parseIslStream } from './isl-frame.js'

const SERIAL = /^[A-Z]{2}\d{6}$/
/** ⚠ `<Sw>`, the switches, stands beside the serial and is 8 characters of 0 and 1 on a Datecs P: it is no number. */
const isMemory = (field: string | undefined): field is string => /^\d{8}$/.test(field ?? '') && !/^[01]+$/.test(field!)

/** Beside the device's own serial number and nowhere else: after it, or before it where the serial comes last. */
export function memoryInDiagnostics(text: string): string | undefined {
  const fields = text.split(',').map(f => f.trim())
  const serial = fields.findIndex(f => SERIAL.test(f))
  if (serial === -1) return undefined
  const beside = fields[serial === fields.length - 1 ? serial - 1 : serial + 1]
  return isMemory(beside) ? beside : undefined
}

/** `payload`: a 60h answer whose checksum matched (`tremolPayload`), or null. */
export function memoryInFdNumbers(payload: Uint8Array | null): string | undefined {
  const [serial, memory, ...more] = payload ? String.fromCharCode(...payload).split(';').map(f => f.trim()) : []
  return !more.length && SERIAL.test(serial ?? '') && isMemory(memory) ? memory : undefined
}

/** 5Ah: „READ DIAGNOSTIC INFORMATION". Its `<Calc>` is '0', so the device sums no firmware for it. */
const DIAGNOSTIC_INFO = 0x5A
/** What the device is given for its first byte; a read of its own memory takes it a few milliseconds. */
export const DIAGNOSTIC_READ_MS = 2_500

/**
 * The 5Ah of the Datecs drivers, in the frame the protocol has (`isl-frame.ts`). ⚠ Never through their own `buildFrame`: it
 * adds 20h to the command, and 7Ah is „Open a service receipt with 90-degree rotated text" (Datecs P v1.00BG p. 46).
 */
export const diagnosticsFrame = (seq: number): Buffer =>
  Buffer.from(buildIslFrame(ISL.OFFSET + (seq % ISL_SEQ_SPAN), DIAGNOSTIC_INFO, Uint8Array.of(0x30)))

/** Whether the device has said all it will to `frame`: the frame that answers it, or a NAK. */
export function answersFrame(frame: Uint8Array, raw: Uint8Array): boolean {
  const { frames, nak } = parseIslStream(raw)
  return nak || frames.some(f => f.seq === frame[2])
}

/** The number in what came back for `frame`. Throws on anything but a whole answer to this very command: it was not carried out. */
export function memoryInAnswer(frame: Uint8Array, raw: Uint8Array): string | undefined {
  const answer = parseIslStream(raw).frames.find(f => f.seq === frame[2] && f.cmd === frame[3])
  if (!answer) throw new Error('The device did not answer the read of its diagnostic information (5Ah)')
  return memoryInDiagnostics(decodeCp1251(answer.data))
}
