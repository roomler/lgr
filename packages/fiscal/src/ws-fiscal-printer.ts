/**
 * WebSocket-based fiscal printer transport.
 *
 * Implements IFiscalPrinter by routing Datecs binary commands through a
 * WebSocket connection to a browser that has the physical printer connected
 * via Web Serial API.
 *
 * The browser acts as a transparent serial proxy — it receives the raw
 * Datecs frame bytes, writes them to the serial port, reads the response,
 * and sends it back.
 */

import type {
  IFiscalPrinter,
  FiscalDeviceStatus,
  FiscalReceiptResult,
  FiscalStornoResult,
  ZReportResult,
  VatGroup,
  FiscalPaymentType,
  StornoReason,
  FiscalExchangeOptions,
} from './types.js'
import { paymentCode } from './types.js'
import { buildFrame, formatDatecsDate, formatDatecsDateTime, parseDatecsDateTime, parseResponse, CMD, DATECS_NUMBERS } from './datecs.js'
import { logger } from 'services/logger'
import { stagedPrint } from './print-stage.js'
import { assertNotStoodStill, throughTill } from './device-turn.js'
import { BridgedCommands, CommandNumbers } from './late-answers.js'

/** No cash on delivery: it is refused, never printed as cash. */
const PAYMENT_CODE: Partial<Record<FiscalPaymentType, string>> = {
  cash: 'P',
  card: 'N',
  check: 'C',
  voucher: 'D',
}
const DRIVER = "LGR's Datecs driver"

const STORNO_REASON_CODE: Record<StornoReason, number> = {
  operator_error: 0,
  customer_return: 1,
  price_reduction: 2,
  tax_base_reduction: 2,
}

export type SendCommandFn = (frame: Buffer, opts?: FiscalExchangeOptions) => Promise<Buffer>

/**
 * Fiscal printer that routes commands through a WebSocket bridge to a browser.
 */
export class WebSocketFiscalPrinter implements IFiscalPrinter {
  private sendCommand: SendCommandFn
  private commands: BridgedCommands
  private deviceId: string

  constructor(sendCommand: SendCommandFn, deviceId: string) {
    this.sendCommand = throughTill(deviceId, sendCommand)
    this.commands = new BridgedCommands(
      (frame, opts) => this.sendCommand(frame, opts), new CommandNumbers(deviceId, DATECS_NUMBERS), seq => buildFrame(seq, CMD.GET_STATUS), assertNotStoodStill,
    )
    this.deviceId = deviceId
  }

  private async send(cmd: number, data: string = ''): Promise<string> {
    return parseResponse(await this.commands.ask(seq => buildFrame(seq, cmd, data))).data
  }

  async connect(): Promise<void> {
    // No-op — connection managed by WS bridge
  }

  async disconnect(): Promise<void> {
    // No-op — connection managed by WS bridge
  }

  async getStatus(): Promise<FiscalDeviceStatus> {
    try {
      const data = await this.send(CMD.GET_STATUS)
      const parts = data.split(',')
      return {
        connected: true,
        paperPresent: true,
        fiscalMemoryOk: true,
        serialNumber: parts[0] || undefined,
        firmwareVersion: parts[1] || undefined,
        errors: [],
      }
    } catch (e: any) {
      return {
        connected: false,
        paperPresent: false,
        fiscalMemoryOk: false,
        errors: [e.message],
      }
    }
  }

  async openFiscalReceipt(operatorCode: string, operatorName: string, unpNumber: string): Promise<void> {
    const data = `${operatorCode}\t${operatorCode}\t${unpNumber}`
    await this.send(CMD.OPEN_FISCAL_RECEIPT, data)
    logger.info({ deviceId: this.deviceId, operatorCode, unpNumber }, 'Fiscal receipt opened via WS bridge')
  }

  async printSaleLine(name: string, quantity: number, price: number, vatGroup: VatGroup, discount?: number): Promise<void> {
    let data = `${name}\t${vatGroup}${price.toFixed(2)}`
    if (quantity !== 1) data += `*${quantity.toFixed(3)}`
    if (discount && discount > 0) data += `,${discount.toFixed(2)}`
    await this.send(CMD.SALE_LINE, data)
  }

  async printSubtotal(): Promise<{ subtotal: number }> {
    const data = await this.send(CMD.SUBTOTAL)
    return { subtotal: parseFloat(data) || 0 }
  }

  async printPayment(type: FiscalPaymentType, amount: number): Promise<void> {
    const code = paymentCode(PAYMENT_CODE, type, DRIVER)
    await this.send(CMD.PAYMENT, `\t${code}${amount.toFixed(2)}`)
  }

  async closeFiscalReceipt(): Promise<FiscalReceiptResult> {
    const data = await this.send(CMD.CLOSE_RECEIPT)
    const parts = data.split(',')
    const result: FiscalReceiptResult = {
      fiscalReceiptNumber: parts[0] || 'unknown',
      dateTime: new Date(),
    }
    logger.info({ deviceId: this.deviceId, receiptNumber: result.fiscalReceiptNumber }, 'Fiscal receipt closed via WS bridge')
    return result
  }

  async printStornoReceipt(
    operatorCode: string,
    operatorName: string,
    unpNumber: string,
    originalReceiptNumber: string,
    originalDate: Date,
    originalUNP: string,
    reason: StornoReason,
    lines: { name: string; quantity: number; price: number; vatGroup: VatGroup; discount?: number }[],
    payment: { type: FiscalPaymentType; amount: number },
  ): Promise<FiscalStornoResult> {
    return stagedPrint(async (reached) => {
      await reached('refused')
      // A payment this driver cannot print is refused before the storno receipt is opened.
      paymentCode(PAYMENT_CODE, payment.type, DRIVER)
      // Nor is one with no number to cite: "undefined" or "unknown" was sent to the device as it stood.
      if (!/^\d+$/.test(String(originalReceiptNumber ?? ''))) throw new Error('This sale has no fiscal receipt number on record, so its storno has nothing to cite. Nothing was sent to the device.')
      await reached('opening')
      // The day of the receipt it cites, in Bulgarian time.
      const dateStr = formatDatecsDate(originalDate)
      const reasonCode = STORNO_REASON_CODE[reason]

      await this.send(CMD.OPEN_STORNO, `${operatorCode}\t${operatorCode}\t${unpNumber}\t${reasonCode}\t${originalReceiptNumber}\t${dateStr}\t${originalUNP}`)
      await reached('lines')

      for (const line of lines) {
        await this.printSaleLine(line.name, -line.quantity, line.price, line.vatGroup, line.discount)
      }

      await reached('paying')
      await this.printPayment(payment.type, -payment.amount)
      await reached('closing')
      const data = await this.send(CMD.CLOSE_RECEIPT)
      const parts = data.split(',')

      const result: FiscalStornoResult = {
        fiscalReceiptNumber: parts[0] || 'unknown',
        dateTime: new Date(),
      }
      logger.info({ deviceId: this.deviceId, stornoReceiptNumber: result.fiscalReceiptNumber }, 'Storno receipt via WS bridge')
      return result
    })
  }

  async printDailyZReport(): Promise<ZReportResult> {
    const data = await this.send(CMD.DAILY_Z_REPORT)
    const parts = data.split(',')
    return {
      reportNumber: parts[0] || 'unknown',
      dateTime: new Date(),
      totalSales: parseFloat(parts[1]) || 0,
      totalReturns: parseFloat(parts[2]) || 0,
      receiptCount: parseInt(parts[3]) || 0,
      raw: data,
    }
  }

  async readDateTime(): Promise<Date> {
    return parseDatecsDateTime(await this.send(CMD.GET_DATE_TIME))
  }

  async syncDateTime(dateTime: Date): Promise<void> {
    // In Bulgarian time, as the device keeps it: the pod runs in UTC.
    await this.send(CMD.SET_DATE_TIME, formatDatecsDateTime(dateTime))
  }
}
