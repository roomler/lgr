import { DocFile, File as FileModel } from 'db/models'
import { commitDocuments } from 'services/biz/doc-import/commit'
import { warningKey } from 'ui-shared/composables/docWarningText'
import { createTestContact } from './factories'
import { shop, type Shop } from './import-shop'

/** #1700: papers of two suppliers that number their documents alike, as an analysis maps them, and what an import answers. */
export interface World extends Shop { a: string; b: string }
export async function world(): Promise<World> {
  const s = await shop()
  for (const n of ['Болт', 'Гайка']) await s.article(n, 2, 100)
  return { ...s, a: await supplier(s, 'Алфа ЕООД', '111111113'), b: await supplier(s, 'Бета ООД', '222222226') }
}
export const supplier = async (s: Shop, companyName: string, taxNumber?: string) =>
  String((await createTestContact(s.org._id, { companyName, type: 'supplier', taxNumber, vatNumber: undefined } as any))._id)

let seq = 1000
export const next = () => String(++seq)
export const paper = (w: World, number: string, from: Record<string, unknown>, over: Record<string, unknown> = {}, quantity = 5): any => ({
  type: 'invoice', direction: 'incoming', reference: number, issueDate: '2026-12-10', currency: 'EUR', exchangeRate: 1, paymentMethod: 'bank_transfer', tags: ['ocr-import'],
  lines: [{ productId: w.ids['Болт'], warehouseId: w.warehouseId, description: 'Болт', quantity, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: quantity * 2, lineTotal: quantity * 12 }],
  subtotal: quantity * 10, taxTotal: quantity * 2, total: quantity * 12, billingAddress: { street: '-', city: '-', postalCode: '-', country: '-' }, ...from, ...over,
})
export const delivery = (w: World, number: string, from: Record<string, unknown>, quantity = 5): any => ({
  type: 'receipt', date: '2026-12-10', toWarehouseId: w.warehouseId, marker: `stokrazp:${number}`, notes: `Стокова разписка — 2026-12-10 (stokrazp:${number})`, reference: `stokrazp_${number}`,
  lines: [{ productId: w.ids['Болт'], productName: 'Болт', quantity, unitCost: 2 }], totalAmount: quantity * 2, newProducts: [], ...from,
})
export const send = async (w: World, target: any, mapped: any, options: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) =>
  (await commitDocuments(w.orgId, w.uid, target, [{ mapped: structuredClone(mapped), options: { convert: true, ...options }, ...rest }]))[0]!
export const said = (r: any) => [r.ok, !!r.duplicate, !!r.unfinished, r.code, warningKey(String(r.error ?? ''))?.key]
/** Asked: it may be the same paper; and the paper names somebody else. */
export const ASKED = [false, true, true, 'import_supplier_unsure', 'paperUnsure'], ASKED_WHOSE = [...ASKED.slice(0, 4), 'supplierUnsure']
export const HERE = [false, true, false, undefined, 'duplicateIssued']

export async function fileOf(w: World, target: string, mapped: any) {
  const file = await FileModel.create({ orgId: w.orgId, module: 'files', originalName: 'd.pdf', storagePath: 'd.pdf', filename: 'd.pdf', mimeType: 'application/pdf', size: 1, uploadedBy: w.uid } as any)
  const row: any = await DocFile.create({ size: 1, mimeType: 'application/pdf', currentPath: 'd.pdf', docDate: '2026-12-10', orgId: w.orgId, fileId: file._id, originalName: 'd.pdf', docNumber: next(), docType: target === 'movement' ? 'goods_receipt' : 'invoice', status: 'analyzed', isActive: true, version: 1, currentChecksum: 'c', uploadedBy: w.uid, analysis: { target, mapped } } as any)
  return { id: String(row._id), fileId: String(file._id), row: () => DocFile.findById(row._id).lean() as Promise<any> }
}
