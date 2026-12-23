#!/usr/bin/env bun
/**
 * The clean scans of `packages/tests/src/fixtures/pdf-reading/` (FR-20 B33, #1529): the invented invoices of
 * `packages/tests/src/helpers/scan-reading.ts`, each an A4 page at 300 dpi as one picture in a PDF, so
 * nothing in it is text and the reader must see it.
 *
 *   bun scripts/make-scan-fixture.ts <out.pdf>              # invoice-scan-clean.pdf: its table is ruled, as most are
 *   bun scripts/make-scan-fixture.ts <out.pdf> --no-rules   # invoice-scan-no-rules.pdf: the same page, no lines drawn
 *   bun scripts/make-scan-fixture.ts <out.pdf> --grid       # invoice-scan-grid.pdf: small print, all boxed, a shaded header, askew
 *   bun scripts/make-scan-fixture.ts <out.pdf> --lines      # invoice-scan-lines.pdf: lines across only, shaded rows, the total underlined
 *
 * ⚠ The committed file is the fixture: the letters are this machine's Arial, so another machine draws
 * another picture. Never draw it again to make a reading pass.
 */
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { PRINTED, PRINTED_GRID, PRINTED_LINES } from '../packages/tests/src/helpers/scan-reading.ts'

const out = process.argv[2]
const [grid, lines] = [process.argv.includes('--grid'), process.argv.includes('--lines')]
const p = grid ? PRINTED_GRID : lines ? PRINTED_LINES : PRINTED
const rule = process.argv.includes('--no-rules') ? 'transparent' : '#333'
if (!out) {
  console.error('usage: bun scripts/make-scan-fixture.ts <out.pdf> [--no-rules | --grid | --lines]')
  process.exit(2)
}

const cells = (tag: string, values: string[]) => `<tr>${values.map(v => `<${tag}>${v}</${tag}>`).join('')}</tr>`
const totals = [['Данъчна основа:', p.net], ['ДДС 20 %:', p.vat], ['Сума за плащане:', p.gross]]
const html = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; padding: 72px 57px; width: 680px; font: 14.5px Arial, sans-serif; color: #000; background: #fff }
  h1 { font-size: 25px; margin: 0 0 20px } .parties { display: flex; justify-content: space-between; margin: 18px 0 26px; line-height: 1.2 }
  table { width: 100%; border-collapse: collapse; margin-bottom: 26px } th, td { border: 1px solid ${rule}; padding: 6px; text-align: left }
  :is(th, td):nth-child(n + 5) { text-align: right } p { margin: 0 0 16px }
${grid ? `body { font-size: 11.5px; transform: rotate(.7deg) } th { background: #d4d4d4 } th, td { border-color: #000; padding: 2px 5px } td[colspan] { text-align: right }` : ''}
${lines ? `th { background: #bbb } tr:nth-child(odd) td { background: #eee } th, td { border-width: 1px 0; border-color: #777 } u { text-decoration-thickness: 2px }` : ''}
</style>
<h1>ФАКТУРА № ${p.number}</h1>
<div>Дата: ${p.date} г. &nbsp; Падеж: ${p.due} г. &nbsp; Оригинал</div>
<div class="parties"><div><b>Доставчик</b><br>${p.supplier.name}<br>ЕИК ${p.supplier.eik}<br>${grid ? 'гр. Пловдив, ул. Тестова 5' : lines ? 'гр. Варна, ул. Моделна 18' : 'гр. Пазарджик, ул. Примерна 12'}</div>
<div><b>Получател</b><br>${p.customer.name}<br>ЕИК ${p.customer.eik}<br>${grid ? 'гр. Русе, ул. Макетна 31' : lines ? 'гр. Бургас, ул. Скица 44' : 'гр. София, бул. Измислен 7'}</div></div>
<table>${cells('th', ['№', 'Код', 'Наименование на стоката', 'Мярка', 'Кол.', 'Ед. цена', 'Стойност'])}
${p.lines.map((l, i) => cells('td', [String(i + 1), l.code, l.name, l.unit, l.quantity, l.unitPrice, l.total])).join('')}${grid ? totals.map(([what, sum]) => `<tr><td colspan="6">${what}</td><td style="text-align: right">${sum}</td></tr>`).join('') : ''}</table>
${grid ? '' : `<p>Данъчна основа: ${p.net} EUR</p><p>ДДС 20 %: ${p.vat} EUR</p><p><b>${lines ? '<u>' : ''}Сума за плащане: ${p.gross} EUR${lines ? '</u>' : ''}</b></p>`}
<p>Словом: ${grid ? 'двеста и четиридесет' : lines ? 'триста' : 'сто и двадесет'} евро и 0 цента</p><p>Плащане по банков път. Съставил: Иван Примеров</p>`

// The browser that prints LGR's own PDFs, from the package that has it.
const { default: puppeteer } = await import(createRequire(join(import.meta.dir, '..', 'packages', 'reporting', 'package.json')).resolve('puppeteer'))
const browser = await puppeteer.launch({ headless: true })
try {
  const page = await browser.newPage()
  // A4 at 96 px to the inch, drawn at 300.
  await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 300 / 96 })
  await page.setContent(html)
  const jpeg = Buffer.from(await page.screenshot({ type: 'jpeg', quality: 90 }))
  // The size the picture says it has: the first baseline frame (FF C0).
  const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]))
  const [h, w] = [jpeg.readUInt16BE(frame + 5), jpeg.readUInt16BE(frame + 7)]
  const box = `${(w * 72 / 300).toFixed(2)} 0 0 ${(h * 72 / 300).toFixed(2)}`
  const content = `q ${box} 0 0 cm /Scan Do Q`
  const objects = [
    ['<< /Type /Catalog /Pages 2 0 R >>'],
    ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${(w * 72 / 300).toFixed(2)} ${(h * 72 / 300).toFixed(2)}] /Contents 4 0 R /Resources << /XObject << /Scan 5 0 R >> >> >>`],
    [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`],
    [`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, jpeg, '\nendstream'],
  ]
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const size = () => parts.reduce((n, b) => n + b.length, 0)
  const offsets = objects.map((o, i) => {
    const at = size()
    parts.push(Buffer.from(`${i + 1} 0 obj\n`), ...o.map(x => Buffer.from(x as string)), Buffer.from('\nendobj\n'))
    return at
  })
  const xref = size()
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`))
  writeFileSync(out, Buffer.concat(parts))
  console.log(`${out}: ${w} x ${h} px, ${(size() / 1000).toFixed(0)} KB`)
} finally {
  await browser.close()
}
