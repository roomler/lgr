import { describe, expect, it } from 'bun:test'
import { decodeCp1251 } from 'fiscal/cp1251'
import { CMD, DatecsFiscalPrinter } from 'fiscal/datecs'
import { EltradeFiscalPrinter } from 'fiscal/eltrade'
import { TREMOL_CMD, TremolFiscalPrinter } from 'fiscal/tremol'
import { WebSocketFiscalPrinter } from 'fiscal/ws-fiscal-printer'
import { WsTremolFiscalPrinter } from 'fiscal/ws-tremol-printer'
import { captureRejection } from '../helpers/capture-rejection'
import { EltradeSimulator } from '../helpers/eltrade-simulator'

/**
 * #1640: what each driver does with the storno of a receipt that ANOTHER device printed. This is why a storno is sent to the
 * sale's own device and no other (`cash-register-till.ts#ownDeviceContext`): the Datecs and Tremol drivers do not look, ask the
 * device nothing, and send all of it, so whether it prints is the device's to say. Only an Eltrade is known to refuse, by the УНП.
 *
 * ⚠ What the devices here answer is this file's: no Datecs or Tremol has been asked. It says what LGR sends.
 */

const SALE = { unp: 'ED123456-0001-0000001', receipt: '101', at: new Date('2026-12-25T10:00:00Z') }
/** Drawn for the storno from the counter of the device it was sent to, as the till did. */
const STORNO_UNP = 'ED654321-0001-0000007'
const storno = (p: any): Promise<any> => p.printStornoReceipt('0001', 'Каса', STORNO_UNP, SALE.receipt, SALE.at, SALE.unp, 'customer_return', [{ name: 'Болт', quantity: 2, price: 12, vatGroup: 'Б', taxRate: 20 }], { type: 'cash', amount: 24 })

type Sent = Array<{ cmd: number; text: string }>
const tremolTakes = (sent: Sent) => async (frame: Buffer | Uint8Array) => {
  const f = Buffer.from(frame)
  sent.push({ cmd: f[3], text: decodeCp1251(f.subarray(4, f.length - 3)) })
  return Buffer.from([0x06])
}
const datecsTakes = (sent: Sent) => async (frame: Buffer) => {
  const cmd = frame[3] - 0x20
  sent.push({ cmd, text: frame.subarray(4, frame.length - 6).toString('utf8') })
  return Buffer.from([0x01, 0x20, 0x20, frame[3], ...Buffer.from(cmd === CMD.CLOSE_RECEIPT ? '77,1' : ''), 0x05, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x03])
}
/** The drivers with a line of their own, at the one method each frame's command goes through. */
const onLine = (p: any, sent: Sent, answer: (cmd: number) => string) => {
  p.transport.sendCommand = async (cmd: number, text = '') => { sent.push({ cmd, text }); return answer(cmd) }
  return p
}

const TREMOL: Record<string, (sent: Sent) => any> = {
  'over the bridge': sent => new WsTremolFiscalPrinter(tremolTakes(sent), 'x'),
  'on a line of its own': sent => onLine(new TremolFiscalPrinter({} as any, 'x'), sent, () => ''),
}
const DATECS: Record<string, (sent: Sent) => any> = {
  'over the bridge': sent => new WebSocketFiscalPrinter(datecsTakes(sent) as any, 'x'),
  'on a line of its own': sent => onLine(new DatecsFiscalPrinter({} as any, 'x'), sent, cmd => (cmd === CMD.CLOSE_RECEIPT ? '77,1' : '')),
}

describe('the storno of a receipt of another device (#1640)', () => {
  for (const [how, make] of Object.entries(TREMOL)) {
    it(`Tremol, ${how}: all of it is sent, and nothing in it says whose receipt it is`, async () => {
      const sent: Sent = []
      expect(await storno(make(sent))).toHaveProperty('fiscalReceiptNumber')

      expect(sent.slice(0, 4).map(s => s.cmd)).toEqual([TREMOL_CMD.OPEN_FISCAL_RECEIPT, TREMOL_CMD.SELL_ARTICLE, TREMOL_CMD.PAYMENT, TREMOL_CMD.CLOSE_RECEIPT])
      // The number and the moment, then the field of the fiscal memory (`FMNum$UNP`): empty, with the УНП drawn for the storno itself.
      expect(sent[0].text).toBe(`1;0000;1;1;E;1;101;25-12-26 12:00:00;$${STORNO_UNP}`)
      expect(sent.map(s => s.text).join()).not.toContain('ED123456')
    })
  }

  for (const [how, make] of Object.entries(DATECS)) {
    it(`Datecs, ${how}: all of it is sent, the sale's УНП in its last field, and nobody compares it`, async () => {
      const sent: Sent = []
      expect((await storno(make(sent))).fiscalReceiptNumber).toBe('77')

      expect(sent.map(s => s.cmd)).toEqual([CMD.OPEN_STORNO, CMD.SALE_LINE, CMD.PAYMENT, CMD.CLOSE_RECEIPT])
      expect(sent[0].text.split('\t')).toEqual(['0001', '0001', STORNO_UNP, '1', '101', '25-12-26', SALE.unp])
    })
  }

  it('Eltrade: opened under its own fiscal memory with the sale\'s УНП, which the device refuses, and nothing prints', async () => {
    const sim = new EltradeSimulator()
    sim.serial = 'ED654321'

    const e: any = await captureRejection(storno(new EltradeFiscalPrinter(sim.exchange, 'x')))

    expect(e.message).toContain('ED123456')
    expect(e.message).toContain('ED654321')
    expect(sim.receipts).toEqual([])
  })
})
