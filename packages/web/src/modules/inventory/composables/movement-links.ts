import { appHref } from 'ui-shared/nav/navigate'

/** FR-22.31: the supplier bill that holds a receipt, in invoicing. */
export function billHref(id: string): string {
  return appHref('invoicing', `/invoicing/bills/${id}/edit`)
}

/** FR-22.61: the sales invoice that holds a dispatch, in invoicing. */
export function saleHref(id: string): string {
  return appHref('invoicing', `/invoicing/invoices/${id}/edit`)
}
