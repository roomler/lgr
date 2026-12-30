import { httpClient } from '../composables/useHttpClient'

/** #1553: what `POST /cash-register/documents/:id/print-receipt` answers: the sale as it stands, and whether its receipt is out. */
export interface PrintedLater { document: any; printed: boolean; receiptError?: string }

/**
 * Prints the receipt of a till sale nothing was ever sent of. ⚠ Pressed twice it prints once: the server claims the sale
 * in the printer's turn, so a lost answer needs no key, only another look. `noReceiptByHand`: the person was asked whether the
 * device printed one by hand, and said no (`ByHandFirst.vue`): of a sale made with the printer away the server prints none without it.
 */
export async function printReceiptLater(orgUrl: string, id: string, noReceiptByHand = false): Promise<PrintedLater> {
  const { data } = await httpClient.post(`${orgUrl}/cash-register/documents/${id}/print-receipt`, noReceiptByHand ? { noReceiptByHand } : undefined)
  return data
}
