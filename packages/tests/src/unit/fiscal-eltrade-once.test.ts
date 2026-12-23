import { describe, it, expect } from 'bun:test'
import { captureRejection } from '../helpers/capture-rejection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'
import { EltradeFiscalPrinter, ELTRADE_CMD } from 'fiscal/eltrade'
import { stagedPrint } from 'fiscal/print-stage'
import { AFTER_SILENCE, askedAfterSilence } from 'fiscal/eltrade-commands'
import { goesOutAgain } from 'fiscal/eltrade-transport'
import { verdictOfFailedPrint } from 'services/biz/cash-register/print-verdict'

/**
 * #1525: a printing command that went out and got no answer. Every command that prints, against every way its answer
 * can go missing, with what the device printed COUNTED. ⚠ The protocol says a repeated SEQ is replayed and not that the
 * device keeps it over a power cut, so the simulated one forgets it: a repeat of the command itself runs it again.
 */

const UNP = 'ED123456-0001-0000001'

type Fault = 'answer lost' | 'frame lost' | 'power cut after' | 'power cut before' | 'line break' | 'off for good'
const FAULTS: Fault[] = ['answer lost', 'frame lost', 'power cut after', 'power cut before', 'line break', 'off for good']

/** The fault, at the first `cmd` the device meets. */
function arm(sim: EltradeSimulator, cmd: number, fault: Fault): void {
  if (fault === 'power cut after' || fault === 'power cut before') {
    sim.powerCut = { cmd, when: fault === 'power cut after' ? 'after' : 'before', silentFrames: 1 }
    return
  }
  if (fault === 'line break') { sim.breakAfter = cmd; return }
  const inner = sim.exchange
  let done = false
  sim.exchange = async (frame) => {
    if (!done && frame[3] === cmd) {
      done = true
      if (fault === 'answer lost') sim.loseNextAnswers = 1
      if (fault === 'frame lost') sim.loseNextFrames = 1
      if (fault === 'off for good') sim.silent = true
    }
    return inner(frame)
  }
}

const printerFor = (sim: EltradeSimulator) => new EltradeFiscalPrinter(f => sim.exchange(f as Buffer), 'once')

type Print = (p: EltradeFiscalPrinter) => Promise<unknown>

/** A sale of two lines, one with a text under it, paid as `tenders` say. */
const sale = (tenders: Array<['cash' | 'card', number]> = [['cash', 8]]): Print => p => stagedPrint(async (reached) => {
  await p.openFiscalReceipt('0001', 'Op', UNP)
  reached('lines')
  await p.printSaleLine('A', 1, 5, 'Б', undefined, undefined, 'a text')
  await p.printSaleLine('B', 1, 3, 'Б')
  reached('paying')
  for (const [type, amount] of tenders) await p.printPayment(type, amount)
  reached('closing')
  await p.closeFiscalReceipt()
})

const storno: Print = p => p.printStornoReceipt('0001', 'Op', UNP, '100', new Date('2026-07-15T08:00:00Z'), UNP, 'operator_error',
  [{ name: 'A', quantity: 1, price: 5, vatGroup: 'Б', note: 'a text' }, { name: 'B', quantity: 1, price: 3, vatGroup: 'Б' }], { type: 'cash', amount: 8 })

/** What the register does with a print (`register.service.ts#printOnce`): the counter before, and a failure's verdict from the device. */
async function verdictOf(p: EltradeFiscalPrinter, print: Print) {
  const before = await p.getLastReceiptNumber()
  try {
    await print(p)
    return 'printed'
  } catch (e: any) {
    const abandoned = await p.cancelFiscalReceipt().catch(() => undefined)
    const now = await p.getLastReceiptNumber().catch(() => undefined)
    const open = await p.isReceiptOpen().catch(() => undefined)
    return verdictOfFailedPrint({ stage: e?.printStage, before, now, open, abandoned })
  }
}

/** The receipts on paper that count, each as its lines, texts and tenders. */
const paper = (sim: EltradeSimulator) => sim.receipts.filter(r => !r.voided)
  .map(r => `${r.sales.map(s => s.text).join('')}${r.texts.length ? `+${r.texts.length}` : ''} ${r.payments.map(t => `${t.mode}${t.amount}`).join(' ')}`)

const receiptCell = async (cmd: number, fault: Fault, print: Print, tune: (sim: EltradeSimulator) => void = () => {}) => {
  const sim = new EltradeSimulator()
  tune(sim)
  const p = printerFor(sim)
  arm(sim, cmd, fault)
  const verdict = await verdictOf(p, print)
  return `${verdict}: ${paper(sim).join(' | ') || 'nothing'}`
}

/** A document of one command: how it ended, and how many the device printed. */
const single = async (cmd: number, fault: Fault, act: (p: EltradeFiscalPrinter) => Promise<unknown>, count: (sim: EltradeSimulator) => number, cash = 100) => {
  const sim = new EltradeSimulator()
  sim.cash = cash
  const p = printerFor(sim)
  await p.readStatus()
  arm(sim, cmd, fault)
  const how = await act(p).then(() => 'done', (e: any) => e.kind)
  return `${how}: ${count(sim)}`
}

const C = ELTRADE_CMD
const table = async (row: (f: Fault) => Promise<string>) => {
  const out: Record<string, string> = {}
  for (const f of FAULTS) out[f] = await row(f)
  return out
}

/** Whole and once. */
const ONCE = 'printed: AB+1 P8'
const NONE = 'failed: nothing'

describe('a printing command with no answer: what is on paper, counted (#1525)', () => {
  for (const [kind, print] of [['a sale', sale()], ['a storno', storno]] as const) {
    it(`${kind}: its open (90h)`, async () => {
      expect(await table(f => receiptCell(C.OPEN_FISCAL, f, print))).toEqual({
        'answer lost': ONCE, 'frame lost': ONCE, 'power cut after': ONCE, 'power cut before': ONCE, 'line break': NONE, 'off for good': NONE,
      })
    })
    it(`${kind}: a line (31h)`, async () => {
      expect(await table(f => receiptCell(C.SALE, f, print))).toEqual({
        'answer lost': ONCE, 'frame lost': ONCE, 'power cut after': ONCE, 'power cut before': ONCE, 'line break': NONE, 'off for good': NONE,
      })
    })
    it(`${kind}: a text (36h), sent again: twice at worst, and never left out`, async () => {
      expect(await table(f => receiptCell(C.PRINT_FISCAL_TEXT, f, print))).toEqual({
        'answer lost': ONCE, 'frame lost': ONCE, 'power cut after': 'printed: AB+2 P8', 'power cut before': ONCE, 'line break': NONE, 'off for good': NONE,
      })
    })
    it(`${kind}: the subtotal (33h), which prints nothing and is simply asked again`, async () => {
      expect(await table(f => receiptCell(C.SUBTOTAL, f, print))).toEqual({
        'answer lost': ONCE, 'frame lost': ONCE, 'power cut after': ONCE, 'power cut before': ONCE, 'line break': ONCE, 'off for good': 'unknown: nothing',
      })
    })
    it(`${kind}: the payment (35h)`, async () => {
      expect(await table(f => receiptCell(C.TOTAL, f, print))).toEqual({
        'answer lost': ONCE, 'frame lost': ONCE, 'power cut after': ONCE, 'power cut before': ONCE, 'line break': 'printed: AB+1 P8 P0', 'off for good': 'unknown: nothing',
      })
    })
    it(`${kind}: the close (38h)`, async () => {
      expect(await table(f => receiptCell(C.CLOSE_FISCAL, f, print))).toEqual({
        'answer lost': ONCE, 'frame lost': ONCE, 'power cut after': ONCE, 'power cut before': ONCE, 'line break': ONCE, 'off for good': 'unknown: nothing',
      })
    })
  }

  it('a service receipt: its open, a line and its close', async () => {
    const text = async (p: EltradeFiscalPrinter) => { await p.openNonFiscalReceipt('1'); await p.printNonFiscalText('x'); await p.closeNonFiscalReceipt() }
    // Counted as the lines of the slip, 10 for each slip closed.
    const count = (sim: EltradeSimulator) => (sim.lastDocNumber - 100) * 10 + sim.nonFiscalLines.length
    const DONE = 'done: 11'
    expect(await table(f => single(C.OPEN_NON_FISCAL, f, text, count))).toEqual({
      'answer lost': DONE, 'frame lost': DONE, 'power cut after': 'rejected: 0', 'power cut before': DONE, 'line break': 'protocol: 0', 'off for good': 'timeout: 0',
    })
    expect(await table(f => single(C.PRINT_NON_FISCAL_TEXT, f, text, count))).toEqual({
      'answer lost': DONE, 'frame lost': DONE, 'power cut after': 'done: 12', 'power cut before': DONE, 'line break': 'protocol: 1', 'off for good': 'timeout: 0',
    })
    expect(await table(f => single(C.CLOSE_NON_FISCAL, f, text, count))).toEqual({
      'answer lost': DONE, 'frame lost': DONE, 'power cut after': 'rejected: 11', 'power cut before': DONE, 'line break': 'protocol: 11', 'off for good': 'timeout: 1',
    })
  })

  const REPORTS: Array<[string, number, (p: EltradeFiscalPrinter) => Promise<unknown>]> = [
    ['X', C.DAILY_REPORT, p => p.printDailyXReport()],
    ['fiscal memory by number', C.SHORT_FM_REPORT_BY_NUMBER, p => p.printFiscalMemoryReportByNumber(1, 2)],
    ['fiscal memory by date', C.DETAILED_FM_REPORT_BY_DATE, p => p.printFiscalMemoryReportByDate(new Date('2026-07-01'), new Date('2026-07-02'), true)],
  ]
  for (const [name, cmd, act] of REPORTS) {
    it(`a report (${name}), sent again: twice at worst, and never none`, async () => {
      expect(await table(f => single(cmd, f, act, sim => sim.reports.length))).toEqual({
        'answer lost': 'done: 1', 'frame lost': 'done: 1', 'power cut after': 'done: 2', 'power cut before': 'done: 1', 'line break': 'protocol: 1', 'off for good': 'timeout: 0',
      })
    })
  }

  // `single` puts 100 in the till, which a Z zeroes.
  it('a Z: registers that still hold the day\'s cash are a Z that never ran, and it is sent again', async () => {
    const row = (f: Fault) => single(C.DAILY_REPORT, f, p => p.printDailyZReport(), sim => sim.closure - 12)
    expect(await table(row)).toEqual({
      'answer lost': 'done: 1', 'frame lost': 'done: 1', 'power cut after': 'timeout: 1', 'power cut before': 'done: 1', 'line break': 'protocol: 1', 'off for good': 'timeout: 0',
    })
  })

  it('a Z of a card-only day: nothing in the registers says nothing, and it is not sent again', async () => {
    const act = (p: EltradeFiscalPrinter) => p.printDailyZReport()
    for (const [f, printed] of [['frame lost', 0], ['power cut after', 1], ['power cut before', 0]] as const) {
      expect(await single(C.DAILY_REPORT, f, act, (sim) => sim.closure - 12, 0)).toBe(`timeout: ${printed}`)
    }
  })

  for (const amount of [90, -40]) {
    it(`service cash (46h) of ${amount}, its registers read just before as a session's float reads them`, async () => {
      // The fault is the amount's, not the read's.
      const row = async (f: Fault) => {
        const sim = new EltradeSimulator()
        sim.cash = 100
        const p = printerFor(sim)
        await p.readServiceCash()
        arm(sim, C.SERVICE_CASH, f)
        const how = await p.moveServiceCash(amount).then(m => (m.accepted ? 'done' : 'refused'), (e: any) => e.kind)
        return `${how}: ${sim.serviceSlips.join()}`
      }
      expect(await table(row)).toEqual({
        'answer lost': `done: ${amount}`, 'frame lost': `done: ${amount}`, 'power cut after': `done: ${amount}`, 'power cut before': `done: ${amount}`, 'line break': `protocol: ${amount}`, 'off for good': 'timeout: ',
      })
    })
  }
})

describe('what decides it (#1525)', () => {
  const split = sale([['cash', 5], ['card', 3]])
  /** The fault at the second payment. */
  const second = async (when: 'before' | 'after', tune: (sim: EltradeSimulator) => void = () => {}) => {
    const sim = new EltradeSimulator()
    tune(sim)
    let payments = 0
    sim.beforeCommand = (cmd) => { if (cmd === C.TOTAL && ++payments === 2) sim.powerCut = { cmd, when } }
    const verdict = await verdictOf(printerFor(sim), split)
    return `${verdict}: ${paper(sim).join(' | ')}`
  }

  it('a second payment: what was tendered says it (4Ch), and each goes on the paper once', async () => {
    expect(await second('after')).toBe('printed: AB+1 P5 L3')
    expect(await second('before')).toBe('printed: AB+1 P5 L3')
  })

  /** The second payment silent, on a unit that cannot say what was tendered: what the sale is told, and what stands on the device. */
  const unproven = async (when: 'before' | 'after', tune: (sim: EltradeSimulator) => void = (sim) => { sim.refuse4C = true }, print = split, nth = 2) => {
    const sim = new EltradeSimulator()
    tune(sim)
    let payments = 0
    sim.beforeCommand = (cmd) => { if (cmd === C.TOTAL && ++payments === nth) sim.powerCut = { cmd, when } }
    const p = printerFor(sim)
    const verdict = await verdictOf(p, print)
    sim.beforeCommand = null
    return { sim, p, verdict, open: sim.receipt?.payments.map(t => `${t.mode}${t.amount}`).join(' ') }
  }

  it('a second payment nobody can prove: the seller is asked, and no money is put on the receipt', async () => {
    for (const [when, open] of [['after', 'P5 L3'], ['before', 'P5']] as const) {
      const got = await unproven(when)
      expect([got.verdict, got.open, paper(got.sim)]).toEqual(['unknown', open, []])
    }
    // An answer to 4Ch that does not read is no better than none.
    for (const answer of ['', '1', '1,0002,000000800', '1,0002,000000800,?', '0,0002,000000800,000000800', '1,0002,000000800,000000777']) {
      const got = await unproven('before', sim => { sim.answer4C = answer })
      expect([answer, got.verdict, got.open]).toEqual([answer, 'unknown', 'P5'])
    }
  })

  it('that receipt is never finished in cash by the next sale, report or service receipt either, and ends on the device', async () => {
    const { sim, p } = await unproven('before')
    const acts: Print[] = [q => q.clearLeftovers!(), q => sale()(q), q => q.printDailyZReport(), q => q.printDailyXReport(), q => q.openNonFiscalReceipt('1')]
    for (const act of acts) {
      const e = await captureRejection(act(p)) as any
      expect(e.kind).toBe('busy')
      expect(String(e.message)).toContain('finish that receipt there')
    }
    expect(sim.receipt!.payments).toEqual([{ mode: 'P', amount: 5 }])
    expect(sim.closure).toBe(12)
    // The seller finishes it there with the card, and the next sale prints as ever.
    sim.receipts.push({ ...sim.receipt!, payments: [...sim.receipt!.payments, { mode: 'L', amount: 3 }] })
    sim.receipt = null
    sim.lastDocNumber++
    expect(await verdictOf(p, sale())).toBe('printed')
    expect(paper(sim)).toEqual(['AB+1 P5 L3', 'AB+1 P8'])
  })

  it('the same when the printer is silent for the question too, and comes back for the cancel', async () => {
    const sim = new EltradeSimulator()
    let payments = 0
    sim.beforeCommand = (cmd) => { if (cmd === C.TOTAL && ++payments === 2) sim.powerCut = { cmd, when: 'before', silentFrames: 2 } }
    const p = printerFor(sim)
    expect(await verdictOf(p, split)).toBe('unknown')
    expect(sim.receipt!.payments).toEqual([{ mode: 'P', amount: 5 }])
  })

  it('the same when what came back was noise, not silence', async () => {
    const got = await unproven('before', (sim) => {
      sim.refuse4C = true
      const inner = sim.exchange
      sim.exchange = f => inner(f).catch((e) => { if (f[3] === C.TOTAL) return Buffer.from([0x01, 0x2A]); throw e })
    })
    expect([got.verdict, got.open]).toEqual(['unknown', 'P5'])
  })

  it('a first payment in part that nobody can prove, with one still to come: not finished in cash', async () => {
    const got = await unproven('after', (sim) => { sim.refuse33AfterCut = true }, split, 1)
    expect([got.verdict, got.open]).toEqual(['unknown', 'P5'])
  })

  it('a second payment the device REFUSED is known, and ends as before', async () => {
    const sim = new EltradeSimulator()
    const p = printerFor(sim)
    // A card for more than is due: the device says no, and the receipt it holds is finished as it always was.
    const verdict = await verdictOf(p, print => stagedPrint(async (reached) => {
      await print.openFiscalReceipt('0001', 'Op', UNP)
      await print.printSaleLine('A', 1, 5, 'Б')
      reached('paying')
      await print.printPayment('cash', 2)
      sim.paper = false
      sim.beforeCommand = (cmd) => { if (cmd === C.CANCEL_FISCAL) sim.paper = true }
      await print.printPayment('card', 3)
    }))
    expect(`${verdict}: ${paper(sim)}`).toBe('printed: A P2 P3')
  })

  it('a line of a few cents is told from the device\'s own rounding only to the cent', async () => {
    const cell = async (price: number, drift: number, when: 'before' | 'after') => {
      const sim = new EltradeSimulator()
      const p = printerFor(sim)
      await p.openFiscalReceipt('0001', 'Op', UNP)
      await p.printSaleLine('A', 1, 5, 'Б')
      sim.receipt!.total = Math.round((sim.receipt!.total + drift) * 100) / 100
      sim.powerCut = { cmd: C.SALE, when }
      const how = await p.printSaleLine('B', 1, price, 'Б').then(() => 'done', (e: any) => e.kind)
      return `${how}: ${sim.receipt!.sales.length}`
    }
    expect(await cell(0.05, 0, 'before')).toBe('done: 2')
    expect(await cell(0.05, 0, 'after')).toBe('done: 2')
    // 3 cents of rounding beside a line of 5: "with it" and "without it" are both near, so neither is taken.
    expect(await cell(0.05, 0.03, 'before')).toBe('timeout: 1')
    expect(await cell(3, 0.03, 'before')).toBe('done: 2')
    expect(await cell(3, 0.03, 'after')).toBe('done: 2')
  })

  it('one table says which command is asked about and which goes out again', () => {
    const name = Object.fromEntries(Object.entries(C).map(([k, v]) => [v, k]))
    const forms: Record<number, string[]> = { [C.DAILY_REPORT]: ['0', '2'], [C.SERVICE_CASH]: ['0', '90.00', '-40.00'] }
    const asked: string[] = []
    const again: string[] = []
    for (const cmd of Object.keys(AFTER_SILENCE).map(Number)) {
      for (const data of forms[cmd] ?? ['']) (askedAfterSilence(cmd, data) ? asked : again).push(`${name[cmd]} ${data}`.trim())
    }
    expect(asked.sort()).toEqual(['CLOSE_FISCAL', 'DAILY_REPORT 0', 'OPEN_FISCAL', 'SALE', 'SERVICE_CASH -40.00', 'SERVICE_CASH 90.00', 'TOTAL'])
    expect(again.sort()).toEqual([
      'CLOSE_NON_FISCAL', 'DAILY_REPORT 2', 'DETAILED_FM_REPORT_BY_DATE', 'DETAILED_FM_REPORT_BY_NUMBER', 'OPEN_NON_FISCAL', 'PRINT_FISCAL_TEXT',
      'PRINT_NON_FISCAL_TEXT', 'SERVICE_CASH 0', 'SHORT_FM_REPORT_BY_DATE', 'SHORT_FM_REPORT_BY_NUMBER', 'SUBTOTAL',
    ])
    // What the table does not name prints nothing: a new command that prints has to be put in it.
    expect(Object.values(C).filter(c => !(c in AFTER_SILENCE)).map(c => name[c]).sort()).toEqual([
      'CANCEL_FISCAL', 'DIAGNOSTIC_INFO', 'GET_DATE_TIME', 'GET_STATUS', 'GET_TAX_RATES', 'LAST_DOCUMENT_NUMBER', 'PAYMENT_NAME',
      'SET_DATE_TIME', 'SET_OPERATOR', 'TRANSACTION_STATUS',
    ])
  })

  it('a first payment that covers a part keeps what is left', async () => {
    const sim = new EltradeSimulator()
    sim.powerCut = { cmd: C.TOTAL, when: 'after' }
    expect(`${await verdictOf(printerFor(sim), split)}: ${paper(sim)}`).toBe('printed: AB+1 P5 L3')
  })

  it('a unit that replays only the same command: the device\'s state decides, and nothing prints twice', async () => {
    for (const cmd of [C.OPEN_FISCAL, C.SALE, C.PRINT_FISCAL_TEXT, C.TOTAL, C.CLOSE_FISCAL]) {
      expect(await receiptCell(cmd, 'answer lost', sale(), (sim) => { sim.replaysSameCommandOnly = true })).toBe(ONCE)
    }
  })

  it('a close that went through before the power went is not sent again', async () => {
    const sim = new EltradeSimulator()
    sim.powerCut = { cmd: C.CLOSE_FISCAL, when: 'after' }
    await verdictOf(printerFor(sim), sale())
    expect(sim.asked.filter(a => a.cmd === C.CLOSE_FISCAL)).toHaveLength(1)
  })

  it('a receipt the power took: not one line of it is sent again, and the sale is said to have failed', async () => {
    for (const cmd of [C.SALE, C.PRINT_FISCAL_TEXT, C.TOTAL, C.CLOSE_FISCAL]) {
      const sim = new EltradeSimulator()
      sim.powerCut = { cmd, when: 'before', losesReceipt: true }
      const p = printerFor(sim)
      expect(`${await verdictOf(p, sale())}: ${paper(sim)}`).toBe('failed: ')
      expect(`${await verdictOf(p, sale())}: ${paper(sim)}`).toBe(ONCE) // and the seller rings it again
    }
  })

  it('an open refused over a leftover, its answer lost: the leftover is not taken for this document\'s', async () => {
    const sim = new EltradeSimulator()
    const p = printerFor(sim)
    await p.openFiscalReceipt('0001', 'Op', UNP)
    await p.printSaleLine('OLD', 1, 2, 'Б')
    // The clearing did not take, as `(p as any)` stands in for: the open meets the leftover.
    ;(p as any).ensureNoOpenReceipt = async () => {}
    sim.powerCut = { cmd: C.OPEN_FISCAL, when: 'after' }
    const e = await captureRejection(p.openFiscalReceipt('0001', 'Op', UNP)) as any
    expect(e.kind).toBe('timeout')
    expect(String(e.message)).toContain('does not show whether')
    expect(sim.receipt!.sales.map(s => s.text)).toEqual(['OLD'])
  })

  it('a line of 0.00 moves no total: with the number forgotten it is in doubt, never sent again', async () => {
    const sim = new EltradeSimulator()
    const p = printerFor(sim)
    await p.openFiscalReceipt('0001', 'Op', UNP)
    sim.powerCut = { cmd: C.SALE, when: 'after' }
    expect((await captureRejection(p.printSaleLine('GIFT', 1, 0, 'Б')) as any).kind).toBe('timeout')
    expect(sim.receipt!.sales).toHaveLength(1)
  })

  it('service cash with its registers not read just before: in doubt, and one slip at most', async () => {
    const sim = new EltradeSimulator()
    const p = printerFor(sim)
    await p.readServiceCash()
    await p.readStatus() // anything may have happened since
    sim.powerCut = { cmd: C.SERVICE_CASH, when: 'after' }
    expect((await captureRejection(p.moveServiceCash(90)) as any).kind).toBe('timeout')
    expect(sim.serviceSlips).toEqual([90])
  })

  it('a frame refused with a NAK was not taken: it goes out again as it was, and nothing is asked', async () => {
    const sim = new EltradeSimulator()
    const p = printerFor(sim)
    await p.openFiscalReceipt('0001', 'Op', UNP)
    const frames = sim.frames
    sim.nakNext = 1
    await p.printSaleLine('A', 1, 5, 'Б')
    expect(sim.frames - frames).toBe(2)
    expect(sim.receipt!.sales).toHaveLength(1)
  })

  it('a healthy device sees not one frame more, and a lost answer costs one short question', async () => {
    const sent: number[] = []
    const sim = new EltradeSimulator()
    const p = new EltradeFiscalPrinter((f) => { sent.push(f[3]!); return sim.exchange(f) }, 'path')
    await verdictOf(p, sale())
    const GOOD = [0x4A, 0x71, 0x4A, 0x5A, 0x90, 0x31, 0x36, 0x31, 0x33, 0x35, 0x38, 0x71]
    expect(sent).toEqual(GOOD)
    sent.length = 0
    sim.beforeCommand = (cmd) => { if (cmd === C.CLOSE_FISCAL) sim.loseNextAnswers = 1 }
    await verdictOf(p, sale())
    expect(sent).toEqual([0x71, 0x4A, 0x90, 0x31, 0x36, 0x31, 0x33, 0x35, 0x38, 0x4A, 0x71])
  })

  it('a plain silence of a printer that stayed on ends in a finished receipt, a question or two after it', async () => {
    const cost: Record<string, string> = {}
    for (const cmd of [C.OPEN_FISCAL, C.SALE, C.TOTAL, C.CLOSE_FISCAL]) {
      for (const fault of ['answer lost', 'frame lost'] as const) {
        const sent: number[] = []
        const sim = new EltradeSimulator()
        arm(sim, cmd, fault)
        expect(await verdictOf(new EltradeFiscalPrinter((f) => { sent.push(f[3]!); return sim.exchange(f) }, 'cost'), sale())).toBe('printed')
        expect(paper(sim)).toEqual(['AB+1 P8'])
        const at = sent.indexOf(cmd)
        // What went out for this command after the silence, up to where the good path goes on.
        cost[`${cmd.toString(16)} ${fault}`] = sent.slice(at + 1, at + 1 + sent.length - 12).map(c => c.toString(16)).join(' ')
      }
    }
    // Before #1525 each of these was the command itself, once.
    expect(cost).toEqual({
      '90 answer lost': '4a', '90 frame lost': '4a 90', '31 answer lost': '4a', '31 frame lost': '4a 33 31',
      '35 answer lost': '4a', '35 frame lost': '4a 33 35', '38 answer lost': '4a', '38 frame lost': '4a 38',
    })
  })

  it('a report\'s question waits as a read does, not the minutes a report may take', async () => {
    const waits: Array<[number, number | undefined]> = []
    const sim = new EltradeSimulator()
    const p = new EltradeFiscalPrinter((f, o) => { waits.push([f[3]!, o.timeoutMs]); return sim.exchange(f) }, 'waits')
    await p.readStatus()
    sim.beforeCommand = (cmd) => { if (cmd === C.DAILY_REPORT) sim.loseNextAnswers = 1 }
    await p.printDailyZReport()
    expect(waits.slice(-2)).toEqual([[C.DAILY_REPORT, 300_000], [C.GET_STATUS, 30_000]])
  })

  it('after a line error these are asked again, and no other command there is', async () => {
    const again: number[] = []
    for (let cmd = 0x20; cmd <= 0xFF; cmd++) if (await goesOutAgain('Serial line error: Break received', cmd, 3, 3)) again.push(cmd)
    expect(again).toEqual([C.GET_DATE_TIME, C.GET_STATUS, C.DIAGNOSTIC_INFO, C.GET_TAX_RATES, C.LAST_DOCUMENT_NUMBER])
  })
})
