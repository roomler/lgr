import type { PrintStage } from 'services/biz/cash-register/print-verdict'
import { assertNotStoodStill } from './device-turn.js'

/**
 * How far a receipt got, on the error of a print that throws. It is what `verdictOfFailedPrint` reads
 * first: before the money nothing can close the document, whatever the counter says, and from the
 * first payment SENT the device may hold the money.
 *
 * `print` says each stage as it reaches it. It starts at `opening`.
 *
 * #1617: a run that stood still reaches none. Before its open the device never saw it (`refused`), and before its first payment
 * no money of it is there: said from the look of a payment never sent, `paying` left a person to ask about nothing.
 */
export async function stagedPrint<T>(print: (reached: (stage: PrintStage) => Promise<void>) => Promise<T>): Promise<T> {
  let stage: PrintStage = 'refused'
  try {
    await assertNotStoodStill()
    stage = 'opening'
    return await print(async (s) => { await assertNotStoodStill(); stage = s })
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { printStage: stage })
  }
}
