/**
 * A document §2.2 means by imported: written by the Files app, the conversion or the API import
 * skills, whose receipt another system printed. They all come through `persistInvoiceDraft`.
 *
 * ⚠ Only its first status entry says so. It is written once, by the import, and neither a copy nor a
 * person can give it to a document. The `ocr-import` tag does not do: "Копирай" carries it, and a
 * user can type it. Nor does `importedFrom`: that is LGR moving its own document between its nodes,
 * and such a document prints like any other.
 *
 * Its own module since #1248, so that the receipt a person brings for an imported invoice
 * (`foreign-receipt.ts`) reads it without importing `payment-receipt.service.ts`, which reads that module.
 * `payment-receipt.service.ts` exports it still. Import-pure.
 */
export function isImportedDocument(doc: any): boolean {
  return doc?.statusHistory?.[0]?.reason === 'ocr_import'
}
