/**
 * The slip a device that is not fiscalized prints: a sale, a payment, or the storno of either, as lines of text.
 * Out of `cash-register-till.ts`, which stood at the length a file may have (#1566).
 */

/** `text` in lines of `width`, broken at its spaces. */
function wrapped(text: string, width: number): string[] {
  const out: string[] = []
  let line = ''
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line)
      line = ''
    }
    line = line ? `${line} ${word}` : word
  }
  if (line) out.push(line)
  return out
}

/**
 * Format receipt as text lines for non-fiscal printing (testing with non-fiscalized devices).
 * Uses the org locale for translated labels and the given (session) currency for amounts.
 */
export function formatNonFiscalLines(body: any, transactionNumber: string, operatorName: string, locale: string, currency: string, timeZone = 'Europe/Sofia'): string[] {
  const labels: Record<string, Record<string, string>> = {
    en: { subtotal: 'Subtotal:', vat: 'VAT:', total: 'TOTAL:', cash: 'CASH:', card: 'CARD:', cod: 'ON DELIVERY:', change: 'CHANGE:', nonFiscal: '* NON-FISCAL *', operator: 'Op:', storno: 'STORNO', refunded: 'REFUNDED:' },
    bg: { subtotal: 'Междинна сума:', vat: 'ДДС:', total: 'ОБЩО:', cash: 'В БРОЙ:', card: 'КАРТА:', cod: 'НАЛОЖЕН ПЛАТЕЖ:', change: 'РЕСТО:', nonFiscal: '* НЕФИСКАЛЕН *', operator: 'Оп:', storno: 'СТОРНО', refunded: 'ВЪРНАТИ:' },
    de: { subtotal: 'Zwischensumme:', vat: 'MwSt:', total: 'GESAMT:', cash: 'BAR:', card: 'KARTE:', cod: 'NACHNAHME:', change: 'WECHSEL:', nonFiscal: '* NICHT-FISKAL *', operator: 'Op:', storno: 'STORNO', refunded: 'ERSTATTET:' },
    mk: { subtotal: 'Меѓузбир:', vat: 'ДДВ:', total: 'ВКУПНО:', cash: 'ГОТОВИНА:', card: 'КАРТИЦА:', cod: 'ПРИ ДОСТАВА:', change: 'КУСУР:', nonFiscal: '* НЕФИСКАЛЕН *', operator: 'Оп:', storno: 'СТОРНО', refunded: 'ВРАТЕНИ:' },
  }
  const l = labels[locale] || labels.en

  const paymentLabels: Record<string, string> = {
    cash: l.cash,
    card: l.card,
    cash_on_delivery: l.cod,
    mobile: 'MOBILE:',
    voucher: 'VOUCHER:',
  }

  const fmt = (amount: number) => `${amount.toFixed(2)} ${currency}`

  // Tremol M20 adds '# ' prefix and ' #' suffix to each line (4 chars total)
  // 57mm paper = ~32 printable chars, minus 4 for borders = 28 usable
  const W = 28
  const sep = '-'.repeat(W)
  const center = (s: string) => {
    const pad = Math.max(0, Math.floor((W - s.length) / 2))
    return ' '.repeat(pad) + s
  }
  const lr = (left: string, right: string) => {
    const gap = Math.max(1, W - left.length - right.length)
    return left + ' '.repeat(gap) + right
  }
  const lines: string[] = []
  lines.push(center(l.nonFiscal))
  // A storno says so at its head, and what it reverses under its number (owner, 2026-11-08): with only a
  // line under its articles, its slip read as a sale.
  if (body.storno) lines.push(center(l.storno))
  lines.push(sep)
  lines.push(transactionNumber)
  if (body.storno && body.receiptText) lines.push(...wrapped(body.receiptText, W))
  // #454: the org's clock, as the session report reads it (`formatSessionReport`), Sofia when it names none.
  lines.push(new Date().toLocaleString(`${locale}-${locale.toUpperCase()}`, { timeZone }))
  lines.push(`${l.operator} ${operatorName.substring(0, W - l.operator.length - 1)}`)
  lines.push(sep)
  for (const item of body.lines) {
    // A payment's receipt names the invoice in the line: that number is what must not be cut.
    lines.push(...(body.keepNames ? wrapped(item.name, W) : [item.name.substring(0, W)]))
    const qty = ` ${item.quantity}x${item.unitPrice.toFixed(4)}`
    const total = fmt(item.quantity * item.unitPrice)
    lines.push(lr(qty, total))
  }
  // FR-23: „Фактура № …", as a fiscal receipt says it under its lines.
  if (body.receiptText && !body.storno) lines.push(...wrapped(body.receiptText, W))
  lines.push(sep)
  lines.push(lr(l.subtotal, fmt(body.subtotal)))
  lines.push(lr(l.vat, fmt(body.taxTotal)))
  lines.push(lr(l.total, fmt(body.total)))
  lines.push(sep)
  // A storno's money went back to the customer.
  if (body.storno) lines.push(l.refunded)
  for (const p of body.payments) {
    const label = paymentLabels[p.method] || (p.method.toUpperCase() + ':')
    lines.push(lr(label, fmt(p.amount)))
  }
  if (body.changeDue > 0) lines.push(lr(l.change, fmt(body.changeDue)))
  lines.push(sep)
  lines.push(center(l.nonFiscal))
  return lines
}
