import { httpClient } from 'ui-shared/composables/useHttpClient'
import type { DocType } from 'ui-shared/composables/useInvoicingExport'
import { orgPath } from './org-path'

/**
 * `api/src/invoicing/controllers/invoice-export.controller.ts`, `POST /org/:orgId/invoicing/export/documents` (#1431):
 * the documents a list export of the same body holds, in its order, for the Export's „Original / ZIP". Nothing matching
 * is 404; more than one ZIP holds is 422 `too_many_documents`.
 */
export interface ExportDocument {
  _id: string
  invoiceNumber: string
  type: string
  direction: string
  currency: string
  status: string
  stockSource: { marker: string } | null
}

export interface ExportDocumentsBody {
  docType: DocType
  direction?: 'outgoing' | 'incoming'
  types?: string
  status?: string
  contactId?: string
  tags?: string | string[]
  startDate?: string
  endDate?: string
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
}

export async function exportDocuments(body: ExportDocumentsBody): Promise<{ documents: ExportDocument[] }> {
  const { data } = await httpClient.post(orgPath('/invoicing/export/documents'), body)
  return data
}
