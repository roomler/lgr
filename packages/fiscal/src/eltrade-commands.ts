/** The commands of the Eltrade protocol that LGR sends, and what each is called in an error and in the log. */

export const ELTRADE_CMD = {
  OPEN_NON_FISCAL: 0x26,
  CLOSE_NON_FISCAL: 0x27,
  PRINT_NON_FISCAL_TEXT: 0x2A,
  SALE: 0x31,
  SUBTOTAL: 0x33,
  TOTAL: 0x35,
  PRINT_FISCAL_TEXT: 0x36,
  CLOSE_FISCAL: 0x38,
  CANCEL_FISCAL: 0x3C,
  SET_DATE_TIME: 0x3D,
  GET_DATE_TIME: 0x3E,
  DAILY_REPORT: 0x45,
  SERVICE_CASH: 0x46,
  DETAILED_FM_REPORT_BY_NUMBER: 0x49,
  GET_STATUS: 0x4A,
  SHORT_FM_REPORT_BY_DATE: 0x4F,
  PAYMENT_NAME: 0x55,
  DIAGNOSTIC_INFO: 0x5A,
  DETAILED_FM_REPORT_BY_DATE: 0x5E,
  SHORT_FM_REPORT_BY_NUMBER: 0x5F,
  GET_TAX_RATES: 0x61,
  SET_OPERATOR: 0x66,
  TRANSACTION_STATUS: 0x4C,
  LAST_DOCUMENT_NUMBER: 0x71,
  OPEN_FISCAL: 0x90,
} as const

const COMMAND_NAME: Record<number, string> = {
  0x26: 'open non-fiscal receipt',
  0x27: 'close non-fiscal receipt',
  0x2A: 'print non-fiscal text',
  0x31: 'register sale',
  0x33: 'subtotal',
  0x35: 'payment',
  0x36: 'print fiscal text',
  0x38: 'close fiscal receipt',
  0x3C: 'cancel fiscal receipt',
  0x3D: 'set date/time',
  0x3E: 'read date/time',
  0x45: 'daily report',
  0x46: 'service cash',
  0x49: 'detailed FM report by number',
  0x4A: 'read status',
  0x4C: 'read fiscal transaction',
  0x4F: 'short FM report by date',
  0x55: 'payment type name',
  0x5A: 'read diagnostic info',
  0x5E: 'detailed FM report by date',
  0x5F: 'short FM report by number',
  0x61: 'read tax rates',
  0x66: 'set operator',
  0x71: 'read last document number',
  0x90: 'open fiscal receipt',
}

/**
 * #1525: what follows a silence after a command that prints. The one place that says which is which.
 *
 * - `ask`: it moves money or a register. It is never sent again on a chance: the device is asked what became of it
 *   (`eltrade-ran.ts`), and where it cannot say, the document is in doubt and a person looks.
 * - `again`: it goes out as it was, under its SEQ. A device that lost its power may print it twice, and a second harmless
 *   slip is better than a failed one. ⚠ 36h is one of them though it prints in a fiscal receipt: it carries how an article
 *   sold („5 x 0.00864") under a line given as one amount, which the receipt has nowhere else, so it is never left out.
 *
 * Any other command prints nothing and is sent again.
 */
export const AFTER_SILENCE: Readonly<Record<number, 'ask' | 'again' | ((data: string) => 'ask' | 'again')>> = {
  [ELTRADE_CMD.OPEN_FISCAL]: 'ask', // a sale's, and a storno's
  [ELTRADE_CMD.SALE]: 'ask',
  [ELTRADE_CMD.TOTAL]: 'ask',
  [ELTRADE_CMD.CLOSE_FISCAL]: 'ask',
  [ELTRADE_CMD.DAILY_REPORT]: data => (data.startsWith('2') ? 'again' : 'ask'), // an X, and a Z
  [ELTRADE_CMD.SERVICE_CASH]: data => (Number(data) === 0 ? 'again' : 'ask'), // the registers read, and cash in or out
  [ELTRADE_CMD.PRINT_FISCAL_TEXT]: 'again',
  [ELTRADE_CMD.SUBTOTAL]: 'again',
  [ELTRADE_CMD.OPEN_NON_FISCAL]: 'again',
  [ELTRADE_CMD.PRINT_NON_FISCAL_TEXT]: 'again',
  [ELTRADE_CMD.CLOSE_NON_FISCAL]: 'again',
  [ELTRADE_CMD.DETAILED_FM_REPORT_BY_NUMBER]: 'again',
  [ELTRADE_CMD.SHORT_FM_REPORT_BY_NUMBER]: 'again',
  [ELTRADE_CMD.DETAILED_FM_REPORT_BY_DATE]: 'again',
  [ELTRADE_CMD.SHORT_FM_REPORT_BY_DATE]: 'again',
}

/** Whether a command that got no answer is asked about, rather than sent again. */
export function askedAfterSilence(cmd: number, data: string): boolean {
  const rule = AFTER_SILENCE[cmd]
  return (typeof rule === 'function' ? rule(data) : rule) === 'ask'
}

export const cmdLabel = (cmd: number) => `"${COMMAND_NAME[cmd] ?? 'command'}" (${cmd.toString(16).toUpperCase()}h)`
