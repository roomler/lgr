import { httpClient } from '../composables/useHttpClient'

/** #1553: what `POST /cash-register/documents/:id/print-receipt` answers: the sale as it stands, and whether its receipt is out. */
export interface PrintedLater { document: any; printed: boolean; receiptError?: string }

/**
 * Prints the receipt of a till sale nothing was ever sent of. ⚠ Pressed twice it prints once: the server claims the sale
 * in the printer's turn, so a lost answer needs no key, only another look.
 */
export async function printReceiptLater(orgUrl: string, id: string): Promise<PrintedLater> {
  const { data } = await httpClient.post(`${orgUrl}/cash-register/documents/${id}/print-receipt`)
  return data
}
