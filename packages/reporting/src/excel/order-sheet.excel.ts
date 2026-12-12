import ExcelJS from 'exceljs'
import { NUM_FMT, createWorkbook, finalizeWorkbook } from './base.excel.js'
import { orderSheetI18n, type OrderSheetCtx } from '../order-sheet.i18n.js'
import { sheetCodeColumns } from '../print-line-columns.js'

/**
 * Per-supplier-group Order sheets.
 *
 *  - variant 'supplier': offer sheet the supplier fills in — product/qty/unit plus
 *    BLANK price/total/delivery columns. No warehouse or client data (redacted).
 *  - variant 'internal': full breakdown — per line, per warehouse allocation, per
 *    client reservation, with received and free quantities. For warehouse storage
 *    and transport planning.
 */
export async function generateOrderSheetXLSX(ctx: OrderSheetCtx, variant: 'supplier' | 'internal'): Promise<Buffer<ArrayBuffer>> {
  const t = orderSheetI18n(ctx.locale)
  const { workbook, tmpFile } = await createWorkbook()
  const ws = workbook.addWorksheet(variant === 'supplier' ? t.titleSupplier : t.titleInternal)

  const title = variant === 'supplier' ? t.titleSupplier : t.titleInternal
  const lines: any[] = ctx.group.lines || []

  // ── document header block ──
  const headerPairs: Array<[string, string]> = [
    [t.orderNo, String(ctx.order.orderNumber || '')],
    [t.date, ctx.order.issueDate ? new Date(ctx.order.issueDate).toISOString().split('T')[0] : ''],
  ]
  if (ctx.order.expectedDate) headerPairs.push([t.expectedDate, new Date(ctx.order.expectedDate).toISOString().split('T')[0]])
  headerPairs.push([t.buyer, ctx.org.name + (ctx.org.taxNumber ? ` (${t.taxId} ${ctx.org.taxNumber})` : '')])
  headerPairs.push([t.supplier, ctx.supplierName + (ctx.supplierTaxId ? ` (${t.taxId} ${ctx.supplierTaxId})` : '')])
  if (ctx.group.reference) headerPairs.push([t.notes, String(ctx.group.reference)])

  const titleRow = ws.addRow([title])
  titleRow.font = { bold: true, size: 14 }
  titleRow.commit()
  for (const [label, value] of headerPairs) {
    const r = ws.addRow([label, value])
    r.getCell(1).font = { bold: true }
    r.commit()
  }
  ws.addRow([]).commit()

  const styleHeader = (row: ExcelJS.Row) => {
    row.font = { bold: true, color: { argb: 'FF000000' }, size: 12 }
    row.alignment = { vertical: 'middle', horizontal: 'center' }
  }

  // The order tree's code columns (`lineColumns`), right after the article: every column after it moves along by `n`.
  const codes = sheetCodeColumns(ctx.lineColumns, ctx.locale)
  const n = codes.length
  const at = <T>(values: T[], inserted: T[]): T[] => [...values.slice(0, 2), ...inserted, ...values.slice(2)]
  const codeWidths = codes.map((c) => ({ width: c.key === 'code' ? 16 : 14 }))
  const codesOf = (p: any) => codes.map((c) => c.of(p))
  const noCodes = codes.map(() => '')

  if (variant === 'supplier') {
    ws.columns = at<any>([
      { width: 6 }, { width: 50 }, { width: 16 }, { width: 12 }, { width: 10 },
      { width: 18 }, { width: 16 }, { width: 18 },
    ], codeWidths) as any
    const header = ws.addRow(at(['№', t.product, t.sku, t.qty, t.unit, t.offerPrice, t.offerTotal, t.deliveryTime], codes.map((c) => c.heading)))
    styleHeader(header)
    header.commit()

    lines.forEach((line, i) => {
      const p = line.productId ? ctx.productInfo[String(line.productId)] : undefined
      const r = ws.addRow(at<any>([
        i + 1,
        line.description || p?.name || '',
        line.sku || p?.sku || '',
        Number(line.quantity) || 0,
        line.unit || p?.unit || '',
        '', // supplier fills the price
        '', // supplier fills the total
        '', // supplier fills the delivery time
      ], codesOf(p)))
      r.getCell(4 + n).alignment = { horizontal: 'right' }
      r.commit()
    })
    ws.addRow([]).commit()
    const hint = ws.addRow([t.fillInHint])
    hint.getCell(1).font = { italic: true }
    hint.commit()
  } else {
    ws.columns = at<any>([
      { width: 6 }, { width: 44 }, { width: 14 }, { width: 12 }, { width: 9 }, { width: 14 },
      { width: 22 }, { width: 13 }, { width: 12 }, { width: 26 }, { width: 12 }, { width: 11 },
    ], codeWidths) as any
    const header = ws.addRow(at([
      '№', t.product, t.sku, t.qty, t.unit, t.expectedPrice,
      t.warehouse, t.allocated, t.received, t.reservedFor, t.reservedQty, t.free,
    ], codes.map((c) => c.heading)))
    styleHeader(header)
    header.commit()
    /** The expected price is a unit price: four decimals, the figure itself unchanged (`NUM_FMT.price`). */
    const priced = (row: ExcelJS.Row): ExcelJS.Row => {
      row.getCell(6 + n).numFmt = NUM_FMT.price
      return row
    }
    const lineBlanks = at(['', '', '', '', '', ''], noCodes)

    lines.forEach((line, i) => {
      const p = line.productId ? ctx.productInfo[String(line.productId)] : undefined
      const base = at<any>([
        i + 1,
        line.description || p?.name || '',
        line.sku || p?.sku || '',
        Number(line.quantity) || 0,
        line.unit || p?.unit || '',
        line.expectedUnitPrice != null ? Number(line.expectedUnitPrice) : '',
      ], codesOf(p))
      const allocations: any[] = line.allocations || []
      if (!allocations.length) {
        priced(ws.addRow([...base, '', '', '', '', '', ''])).commit()
        return
      }
      let firstOfLine = true
      for (const alloc of allocations) {
        const whName = ctx.warehouseNames[String(alloc.warehouseId)] || ''
        const reservations: any[] = ctx.reservations?.[String(alloc._id)] || []
        const reservedSum = reservations.reduce((s: number, r: any) => s + (Number(r.quantity) || 0), 0)
        const free = Math.max(0, (Number(alloc.quantity) || 0) - reservedSum)
        if (!reservations.length) {
          const r = priced(ws.addRow([
            ...(firstOfLine ? base : lineBlanks),
            whName, Number(alloc.quantity) || 0, Number(alloc.receivedQuantity) || 0, '', '', free,
          ]))
          if (firstOfLine) r.font = { bold: false }
          r.commit()
          firstOfLine = false
          continue
        }
        let firstOfAlloc = true
        for (const res of reservations) {
          const clientName = ctx.contactNames[String(res.contactId)] || ''
          priced(ws.addRow([
            ...(firstOfLine ? base : lineBlanks),
            firstOfAlloc ? whName : '',
            firstOfAlloc ? Number(alloc.quantity) || 0 : '',
            firstOfAlloc ? Number(alloc.receivedQuantity) || 0 : '',
            clientName,
            Number(res.quantity) || 0,
            firstOfAlloc ? free : '',
          ])).commit()
          firstOfLine = false
          firstOfAlloc = false
        }
      }
      // Unallocated remainder, if the line isn't fully split across warehouses.
      const allocated = allocations.reduce((s: number, a: any) => s + (Number(a.quantity) || 0), 0)
      const unallocated = Math.max(0, (Number(line.quantity) || 0) - allocated)
      if (unallocated > 0) {
        const r = ws.addRow([...lineBlanks, t.unallocated, unallocated, '', '', '', ''])
        r.getCell(7 + n).font = { italic: true }
        r.commit()
      }
    })
  }

  if (ctx.order.notes) {
    ws.addRow([]).commit()
    const r = ws.addRow([`${t.notes}: ${ctx.order.notes}`])
    r.commit()
  }
  if (ctx.order.terms && variant === 'supplier') {
    const r = ws.addRow([`${t.terms}: ${ctx.order.terms}`])
    r.commit()
  }

  return finalizeWorkbook(workbook, tmpFile)
}
