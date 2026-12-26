import { PAGE_SHUT_WORDS, TILL_SHUT_WORDS } from './device-turn.js'
/** What an Eltrade command that got no answer over its transport means: whether it is asked again, and what is said. */

const NOT_RESPONDING_HINT =
  'Check that the Eltrade is switched on, at its main menu (not inside a sub-menu), and on the port that was picked.'
const GARBLED_HINT =
  'Repeated NAKs or unreadable answers usually mean a speed mismatch — the device and the POS baud selector must both be 115200.'
const LINE_HINT =
  'The connection to the printer was disturbed. Check that the printer is switched on and its cable is in, then try again.'

/** Transport failures where a retransmit cannot help. */
export function isFatalTransportError(message: string): boolean {
  return /disconnected|not connected|failed to send|bridge command timeout/i.test(message)
}

/**
 * The line failed while the command was on it (#1523): a break, a framing or parity error, an overrun. The till's
 * page has opened its reader again (`fiscalSerialLine.ts`), and nobody knows whether the device got the frame. The
 * bare words are the browser's own, which a page from before #1523 sends.
 */
function isLineError(message: string): boolean {
  return /^(serial line error|break received|framing error|parity error|buffer overrun)/i.test(message)
}

/**
 * The only commands asked again after a line error: each reads the device and changes and prints nothing, so a
 * device that already did one, or lost its memory of the SEQ to the power cycle that broke the line, only answers.
 * ⚠ Never add one that opens, sells, pays, closes, voids, moves cash, prints or sets. 33h, 46h and 55h stay out
 * though some of their forms read.
 */
const STATE_READS: ReadonlySet<number> = new Set([
  0x4A, // GET_STATUS
  0x5A, // DIAGNOSTIC_INFO
  0x61, // GET_TAX_RATES
  0x3E, // GET_DATE_TIME
  0x71, // LAST_DOCUMENT_NUMBER
])

/** How long a failed line is left to settle before the question goes out again, longer each time. */
const LINE_SETTLE_MS = 300

/**
 * Whether a command whose exchange failed with `message` goes out again with the same SEQ, once this resolves.
 * ⚠ #1523: after a line error only a read of the state does. Anything else may have printed, and a device that was
 * switched off and on no longer knows the SEQ, so a repeat could be a second receipt.
 */
export async function goesOutAgain(message: string, cmd: number, attempt: number, attempts: number): Promise<boolean> {
  if (!isLineError(message)) return true
  if (!STATE_READS.has(cmd)) return false
  if (attempt < attempts) await new Promise(r => setTimeout(r, LINE_SETTLE_MS * attempt))
  return true
}

/**
 * #1650: whether a command failed because the device said nothing to it. By the words too: a till's shell says "did not answer
 * within", where a page and a TCP connection say "timeout".
 */
export const saidNothing = (e: any): boolean => e?.kind === 'timeout' || /did not answer within/i.test(String(e?.message))

/** Why the last attempt failed, in the words of the refusal, and what to look at. */
export function unanswered(problem: string): { kind: 'timeout' | 'protocol'; message: string } {
  if (/timeout|no valid answer \(nothing/i.test(problem) || !problem) {
    return { kind: 'timeout', message: `no response from the device (timeout). ${NOT_RESPONDING_HINT}` }
  }
  // #1540, FR-20.129: refused by the till's shell or by the page, not garbled on the line.
  if (problem.includes(TILL_SHUT_WORDS) || problem.includes(PAGE_SHUT_WORDS)) return { kind: 'protocol', message: problem }
  return { kind: 'protocol', message: `${problem}. ${isLineError(problem) ? LINE_HINT : GARBLED_HINT}` }
}
