import { ELTRADE_CMD as C } from './eltrade-commands.js'
import type { EltradeStatus } from './eltrade.js'

/**
 * #1525: whether an Eltrade command that moves money or a register, and got no answer, was carried out. Which commands
 * those are: `AFTER_SILENCE` (`eltrade-commands.ts`). Every other one is sent again as it was.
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

export const UNCLEAR_HINT = 'The device answers again, but does not show whether it carried this out.'

/** What the next document or report hears while a receipt stands open whose payment nobody can prove. */
export const UNSETTLED_RECEIPT = 'A receipt is open on this device, and nothing shows whether its last payment was taken, so LGR does not finish it and printed nothing now. '
  + 'Look at the device: finish that receipt there with the payment the customer made, then try again.'

/**
 * Whether a payment that failed with `e` leaves the receipt to a person: the device was silent, nothing shows whether it
 * took the payment, and finishing the receipt in cash would put money on it that LGR only guesses at. `paid` was taken
 * before it, `due` was left, `tender` is what it paid of that.
 *
 * ⚠ Not the only payment of a receipt, for all that is due: 3Ch voids it, or refuses because the payment was taken, and
 * then nothing is left to pay. ⚠ Nor one the device refused, or a break on the line: those are known, or ruled as before.
 */
export function leavesMoneyUnproven(e: any, p: { paid: number; tender: number; due: number }): boolean {
  if (e?.kind !== 'timeout' && e?.kind !== 'unreachable' && !e?.unclear) return false
  return p.paid > 0 || p.tender < p.due - 0.004
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.005
const done = (ran: boolean, data = ''): Ran => (ran ? { ran: data } : 'not')

export async function hasRun(q: Asked): Promise<Ran> {
  const { cmd, before, now } = q
  switch (cmd) {
    // Its open flag, unless one was open already: that is what an earlier document left, and this open was refused.
    case C.OPEN_FISCAL: return !now.fiscalReceiptOpen ? 'not' : before?.fiscalReceiptOpen === false ? done(true) : 'unclear'
    // ⚠ Not open is no proof of a close: the power may have taken the receipt. The counter says it (`print-verdict.ts`).
    case C.CLOSE_FISCAL: return now.fiscalReceiptOpen ? 'not' : 'unclear'
    case C.SALE: return now.fiscalReceiptOpen && q.proof?.kind === 'line' ? lineRan(q, q.proof) : 'unclear'
    case C.TOTAL:
      if (q.proof?.kind === 'payment') return paymentRan(q, q.proof)
      // A Tab alone pays what is left, so a second one pays nothing.
      return q.data === '\t' && now.fiscalReceiptOpen ? 'not' : 'unclear'
    case C.SERVICE_CASH: return q.proof?.kind === 'cash' ? cashMoved(q, q.proof) : 'unclear'
    case C.DAILY_REPORT: return q.data === '0' ? zRan(q) : 'unclear'
    default: return 'unclear'
  }
}

/** The receipt's own total is the one before the line or the one with it. A line of 0.00 moves neither. */
async function lineRan(q: Asked, p: Extract<Proof, { kind: 'line' }>): Promise<Ran> {
  const total = await subtotal(q)
  if (typeof total !== 'number') return 'unclear'
  const [fromBefore, fromAfter] = [Math.abs(total - p.before), Math.abs(total - p.after)]
  const line = Math.abs(p.after - p.before)
  if (line < 0.005) return 'unclear'
  // The device rounds for itself, so its total may be some cents from ours. ⚠ Beside a line of a few cents that reads as
  // the line itself, so such a line has to agree to the cent.
  const close = line >= 0.5 ? 0.05 : 0.004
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
 * them (`owed-z.ts`). ⚠ And no reading says "done": the answer, with the closure's number, is gone, and the owed Z
 * settles it.
 *
 * ⚠ Empty ones say nothing: a card-only day has none to zero. No other read makes up for them:
 * - 71h stands still: one fiscalized A3 moved it by two over a Z (2026-12-06). It says that no Z FINISHED. A power cut
 *   inside a Z may have closed the day before the number moved, and nobody has seen when it moves;
 * - the fresh answer under the Z's SEQ: that the frame never came, OR that the power went. The same cut again;
 * - 3Eh: the clock runs on through a cut. An X would show the day's turnover, and prints. 4Ch speaks of receipts.
 * Each of them reads the same after a Z cut short as after one that never came, so two together prove no more than one.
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
