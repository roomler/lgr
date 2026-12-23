import { ELTRADE_CMD as C } from './eltrade-commands.js'
import type { EltradeStatus } from './eltrade.js'

/**
 * #1525: whether an Eltrade command that prints, and got no answer, was carried out.
 *
 * The protocol (v1.1.1): a frame with the SEQ of the last one is not carried out, the last answer is sent again. It does
 * not say that the device keeps that SEQ when its power goes, so the command itself is never sent again after a silence.
 * What goes out is a status read UNDER THE COMMAND'S SEQ (`eltrade.ts#transact`), and it has two answers:
 *
 * - the command's own: the device did it and remembers. The lost answer has come, and nothing is asked here;
 * - a status: the device knows no such SEQ. The command never came, or its power went since. Then what the device
 *   holds decides, here: `ran`, with the answer it would have had; `not` (it is sent again); or `unclear`.
 *
 * ⚠ `unclear` is never sent again and never taken for done. It fails as a silence always did, and the register's
 * verdict, the session's owed Z and the float read the device for themselves.
 * ⚠ Another question first would lose the replay: any other SEQ makes the device forget this one.
 */
export type Ran = { ran: string } | 'not' | 'unclear'

/** What the driver knew before the command went out, where the status bits alone cannot tell. */
export type Proof =
  /** 31h: what the lines came to before it, and with it. */
  | { kind: 'line'; before: number; after: number }
  /** 35h: what was tendered before it, what it tenders, and what was due. */
  | { kind: 'payment'; paid: number; tender: number; due: number }
  /** 46h: its registers, read just before it. */
  | { kind: 'cash'; serviceIn: number; serviceOut: number; amount: number }

export interface Asked {
  cmd: number
  data: string
  /** The status before the command, and the one it left. */
  before: EltradeStatus | null
  now: EltradeStatus
  proof?: Proof
  /** A read of the device. */
  ask: (cmd: number, data: string) => Promise<{ data: string; status: EltradeStatus }>
  amount: (raw: string | undefined) => number | null
}

/** Commands that leave something on paper or in the registers, so a second one is a second document, line or payment. */
const PRINTS: ReadonlySet<number> = new Set([
  C.OPEN_NON_FISCAL, C.PRINT_NON_FISCAL_TEXT, C.CLOSE_NON_FISCAL,
  C.OPEN_FISCAL, C.SALE, C.PRINT_FISCAL_TEXT, C.TOTAL, C.CLOSE_FISCAL,
  C.DAILY_REPORT, C.DETAILED_FM_REPORT_BY_NUMBER, C.SHORT_FM_REPORT_BY_NUMBER, C.DETAILED_FM_REPORT_BY_DATE, C.SHORT_FM_REPORT_BY_DATE,
])

/** Whether a command must not be sent again on the chance that it was not done. 46h with an amount of 0 is a read. */
export function printsOnce(cmd: number, data: string): boolean {
  return PRINTS.has(cmd) || (cmd === C.SERVICE_CASH && Number(data) !== 0)
}

export const UNCLEAR_HINT = 'The device answers again, but does not show whether it carried this out.'

const near = (a: number, b: number) => Math.abs(a - b) < 0.005
const done = (ran: boolean, data = ''): Ran => (ran ? { ran: data } : 'not')

export async function hasRun(q: Asked): Promise<Ran> {
  const { cmd, before, now } = q
  switch (cmd) {
    // Its open flag, unless one was open already: that is what an earlier document left, and this open was refused.
    case C.OPEN_FISCAL: return !now.fiscalReceiptOpen ? 'not' : before?.fiscalReceiptOpen === false ? done(true) : 'unclear'
    case C.OPEN_NON_FISCAL: return !now.nonFiscalReceiptOpen ? 'not' : before?.nonFiscalReceiptOpen === false ? done(true) : 'unclear'
    case C.CLOSE_NON_FISCAL: return now.nonFiscalReceiptOpen ? 'not' : before?.nonFiscalReceiptOpen ? done(true) : 'unclear'
    // ⚠ Not open is no proof of a close: the power may have taken the receipt. The counter says it (`print-verdict.ts`).
    case C.CLOSE_FISCAL: return now.fiscalReceiptOpen ? 'not' : 'unclear'
    // How an article sold, under its line. It may be missing from the paper, which is not worth the receipt.
    case C.PRINT_FISCAL_TEXT: return now.fiscalReceiptOpen ? done(true) : 'unclear'
    case C.SALE: return now.fiscalReceiptOpen && q.proof?.kind === 'line' ? lineRan(q, q.proof) : 'unclear'
    case C.TOTAL:
      if (q.proof?.kind === 'payment') return paymentRan(q, q.proof)
      // A Tab alone pays what is left, so a second one pays nothing.
      return q.data === '\t' && now.fiscalReceiptOpen ? 'not' : 'unclear'
    case C.SERVICE_CASH: return q.proof?.kind === 'cash' ? cashMoved(q, q.proof) : 'unclear'
    case C.DAILY_REPORT: return q.data === '0' ? zRan(q) : 'unclear'
    default: return 'unclear' // a fiscal-memory report leaves no mark that can be read without printing
  }
}

/** The receipt's own total is the one before the line or the one with it. A line of 0.00 moves neither. */
async function lineRan(q: Asked, p: Extract<Proof, { kind: 'line' }>): Promise<Ran> {
  const total = await subtotal(q)
  if (typeof total !== 'number') return 'unclear'
  const [fromBefore, fromAfter] = [Math.abs(total - p.before), Math.abs(total - p.after)]
  // The device rounds for itself, so a few cents apart from ours, and never as far as half the line.
  const close = Math.min(0.05, Math.abs(p.after - p.before) / 2 - 0.001)
  return fromAfter <= close ? done(true) : fromBefore <= close ? 'not' : 'unclear'
}

/**
 * ⚠ Once a payment is taken the device refuses 33h (the protocol, 35h), so a subtotal is proof that none was. After an
 * earlier part payment 33h is refused either way, and the sum tendered says it (4Ch, „to restore and complete" a receipt
 * „as a result of a power failure"). No unit has been asked 4Ch: one that does not know it leaves the payment unclear.
 */
async function paymentRan(q: Asked, p: Extract<Proof, { kind: 'payment' }>): Promise<Ran> {
  const left = Math.round((p.due - p.tender) * 100) / 100
  const paid = () => done(true, left > 0 ? `D${left.toFixed(2)}` : `R${(-left).toFixed(2)}`)
  if (near(p.paid, 0)) {
    const total = await subtotal(q)
    return total === 'refused' ? paid() : total === null ? 'unclear' : 'not'
  }
  const { data } = await q.ask(C.TRANSACTION_STATUS, 'T')
  const fields = data.split(',')
  const tendered = fields[0]?.trim() === '1' ? q.amount(fields[3]) : null
  if (tendered === null) return 'unclear'
  return near(tendered, p.paid + p.tender) ? paid() : near(tendered, p.paid) ? 'not' : 'unclear'
}

/** 33h, neither printed nor shown. `refused`: not allowed now, and the receipt is still open. Null: no answer to go by. */
async function subtotal(q: Asked): Promise<number | 'refused' | null> {
  const { data, status: s } = await q.ask(C.SUBTOTAL, '00')
  if (!s.fiscalReceiptOpen || s.syntaxError || s.invalidCommand) return null
  return s.notAllowed ? 'refused' : q.amount(data.split(',')[0])
}

/**
 * A Z zeroes the registers of 46h, so registers that still hold anything are a Z that never ran, as `judgeLostZ` reads
 * them (`owed-z.ts`). ⚠ Empty ones say nothing: a card-only day has none to zero. Nor does a document number that stands
 * still: that every unit's Z takes one is not proven. ⚠ And no reading says "done": the answer, with the closure's
 * number, is gone, and the owed Z settles it.
 */
async function zRan(q: Asked): Promise<Ran> {
  const [code, ...registers] = (await q.ask(C.SERVICE_CASH, '0')).data.split(',').map(f => f.trim())
  const held = registers.map(q.amount)
  return code === 'P' && held.length === 3 && !held.includes(null) && held.some(a => a !== 0) ? 'not' : 'unclear'
}

/** `ServIn` or `ServOut` grew by the amount, or neither moved. */
async function cashMoved(q: Asked, p: Extract<Proof, { kind: 'cash' }>): Promise<Ran> {
  const { data } = await q.ask(C.SERVICE_CASH, '0')
  const [code, , serviceIn, serviceOut] = data.split(',')
  const [into, out] = [q.amount(serviceIn), q.amount(serviceOut)]
  if (code?.trim() !== 'P' || into === null || out === null) return 'unclear'
  if (near(into, p.serviceIn + Math.max(0, p.amount)) && near(out, p.serviceOut + Math.max(0, -p.amount))) return done(true, data)
  return near(into, p.serviceIn) && near(out, p.serviceOut) ? 'not' : 'unclear'
}
