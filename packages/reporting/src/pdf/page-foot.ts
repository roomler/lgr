import { escHtml as esc } from './base.pdf.js'
import { PAGE_SIDE_MARGIN } from './page-margins.js'
import { productCredit } from '../product-credit.js'

/**
 * The page foot of the document forms (the invoicing family, the companion documents and the
 * stock movements): the issuer line on the left, the software credit on the right and a rule over
 * both, on every page.
 *
 * Chrome prints it in the page's bottom margin, as the render's footer template. Until 2026-12-15
 * (#1256) each form painted it as a `position: fixed` box at the bottom of its page area. Chrome
 * repeats such a box on every page, but lays the lines out as if it were not there, so every page
 * but the last ran its lines under it: a 43-line proforma printed its 33rd line through the rule
 * and the credit. The forms' bottom padding did not help, because a body's padding is laid out
 * once, at the end of the document, not at the foot of each page. Chrome never lays a line out in
 * the margin, so the foot can no longer meet one.
 *
 * ⚠ A footer template is a document of its own: every style is inline and the font is named
 * again. It spans the whole sheet, so it is set in by the side margin, with a MARGIN and at
 * `width:100%` (`footerTemplate` in house-style.ts says why).
 *
 * ⚠ Never lift it to the top of its box (`align-self: flex-start`). Chrome's box for the template
 * is as tall as the bottom margin but ends 19.5 px (5.2 mm) above the sheet's edge, so its top
 * reaches that far into the page's last lines (measured on chrome-headless-shell 151, the browser
 * production prints with, under 8, 14 and 30 mm margins). At the foot of the box, where Chrome
 * puts it, its rule is at 1089 px of the 1122.5 px sheet: below the lines of any page whose
 * bottom margin is over 9 mm (the forms' 14 mm end them at 1069.6 px). The lists' foot prints in
 * the same place. `unit/pdf-page-foot.test.ts` measures it on every kind of PDF.
 */
export function formFootTemplate(text: string, locale?: string): string {
  return `<div style="width:100%;margin:0 ${PAGE_SIDE_MARGIN};font-family:'DejaVu Sans','Liberation Sans',Arial,sans-serif;font-size:7.5pt;color:#000;display:flex;justify-content:space-between;gap:8px;border-top:1px solid #000;padding-top:3px;">
    <span>${esc(text)}</span>
    <span style="white-space:nowrap">${esc(productCredit(locale))}</span>
  </div>`
}
