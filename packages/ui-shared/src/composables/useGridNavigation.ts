import { nextTick } from 'vue'
import { productSearchMenuOpen } from './useProductSearchMenu'

/**
 * Spreadsheet-like keyboard navigation for a document's line grid — the invoicing forms' and the
 * goods receipt's (FR-22.28; moved here from the invoicing module for that, unchanged).
 *
 * One capture-phase `keydown` handler on the table wrapper does a DOM-walk (resilient to the
 * dynamically rendered columns), so no per-cell wiring is needed:
 *   - Tab / Shift+Tab        → next / previous editable cell (wraps across rows)
 *   - Enter / Shift+Enter     → same column, next / previous row
 *   - Arrow Up / Down         → same column, previous / next row (SKIPPED on number fields so
 *                               the native spinner still works; deferred while a dropdown is open)
 *   - Arrow Left / Right      → previous / next cell, but ONLY when the text caret is already at
 *                               the start / end of the field (otherwise the caret just moves)
 *   - Tab/Enter/Down past the last cell of the last row → append a row and focus it
 *       (only if the last row has content, so blanks never stack; Tab then leaves the grid)
 *
 * When a Vuetify dropdown is OPEN (`aria-expanded="true"`) we defer entirely, letting the
 * combobox/autocomplete navigate its list and commit on Tab/Enter natively. Tab off the grid's last
 * cell is the exception (#1833): the price's list opens as its field takes the cursor, so every Tab
 * there would go to whatever stands under the grid. The field left keeps what was typed in it and
 * its list closes, as on any blur. The non-input action
 * buttons (magnify, delete) carry `tabindex="-1"` so native Tab order also lands on cell inputs.
 */
export function useGridNavigation(opts: {
  addLine: () => void
  getLines: () => any[]
  /** #1833: a row out of view is text (`rows-in-view.ts`): its fields are drawn before the cursor goes there. */
  drawRow?: (row: Element) => Promise<void>
}) {
  function rowInputs(row: Element): HTMLInputElement[] {
    return (Array.from(row.querySelectorAll('td input')) as HTMLInputElement[])
      .filter((i) => !i.disabled && !i.readOnly && i.type !== 'hidden')
  }

  function focusCell(input?: HTMLInputElement | null) {
    if (!input) return
    input.focus()
    try { input.select() } catch { /* not all inputs support select() */ }
  }

  async function moveRow(rows: Element[], rowIdx: number, colIdx: number, dir: number): Promise<boolean> {
    const targetRow = rows[rowIdx + dir]
    if (!targetRow) return false
    if (opts.drawRow) await opts.drawRow(targetRow)
    const cell = (targetRow.children[colIdx] as Element | undefined)?.querySelector('input') as HTMLInputElement | null
    focusCell(cell && !cell.disabled && !cell.readOnly ? cell : rowInputs(targetRow)[0])
    return true
  }

  function lastHasContent(): boolean {
    const lines = opts.getLines()
    const last = lines[lines.length - 1]
    return !!last && (!!last.productId || String(last.description || '').trim() !== '')
  }

  async function appendAndFocus(tbody: Element, colIdx: number): Promise<boolean> {
    if (!lastHasContent()) return false // no blank row under a blank one
    opts.addLine()
    await nextTick()
    const rows = Array.from(tbody.querySelectorAll(':scope > tr'))
    const newRow = rows[rows.length - 1]
    if (!newRow) return true
    if (opts.drawRow) await opts.drawRow(newRow)
    const byCol = (newRow.children[colIdx] as Element | undefined)?.querySelector('input') as HTMLInputElement | null
    focusCell(byCol && !byCol.disabled && !byCol.readOnly ? byCol : rowInputs(newRow)[0])
    return true
  }

  // Caret at the very start / end of a text field (number inputs report null selection → false).
  function atStart(i: HTMLInputElement) { return !figureField(i) && i.selectionStart === 0 && i.selectionEnd === 0 }
  function atEnd(i: HTMLInputElement) { const n = (i.value ?? '').length; return !figureField(i) && i.selectionStart === n && i.selectionEnd === n }
  /** A `DecimalField` is one also while it shows a text (#1882): the arrows do there what they do in every other. */
  function figureField(i: HTMLInputElement) { return i.type === 'number' || !!i.closest('.decimal-field') }

  async function onGridKeydown(e: KeyboardEvent) {
    const k = e.key
    if (!['Tab', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(k)) return
    // A product line-search menu is open → yield ↑/↓/Enter/Esc to it (it drives its own
    // results list + commits on Enter). DOM-independent: works regardless of where focus
    // sits or whether the menu list is teleported out of the table.
    if (productSearchMenuOpen.value > 0 && ['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(k)) return
    const target = e.target as HTMLInputElement | null
    if (!target || target.tagName !== 'INPUT') return
    const td = target.closest('td')
    const tr = td?.closest('tr')
    const tbody = tr?.closest('tbody')
    if (!td || !tr || !tbody) return
    const rows = Array.from(tbody.querySelectorAll(':scope > tr'))
    const rowIdx = rows.indexOf(tr)
    const inputs = rowInputs(tr)
    const inputIdx = inputs.indexOf(target)
    if (inputIdx === -1) return
    const offTheEnd = k === 'Tab' && !e.shiftKey && inputIdx === inputs.length - 1 && rowIdx === rows.length - 1
    if (target.getAttribute('aria-expanded') === 'true' && !offTheEnd) return // defer to an open dropdown
    if (offTheEnd && !lastHasContent()) return // the browser's own Tab leaves the grid
    const colIdx = Array.from(tr.children).indexOf(td)
    /** The row's first field, or its last. */
    const enterRow = async (row: Element, end: 'first' | 'last') => {
      if (opts.drawRow) await opts.drawRow(row)
      const cells = rowInputs(row)
      focusCell(cells[end === 'first' ? 0 : cells.length - 1])
    }

    // ── Horizontal ──
    if (k === 'Tab' && !e.shiftKey) {
      e.preventDefault()
      if (inputIdx < inputs.length - 1) focusCell(inputs[inputIdx + 1])
      else if (rows[rowIdx + 1]) await enterRow(rows[rowIdx + 1], 'first')
      else await appendAndFocus(tbody, 0)
      return
    }
    if (k === 'Tab' && e.shiftKey) {
      e.preventDefault()
      if (inputIdx > 0) focusCell(inputs[inputIdx - 1])
      else if (rows[rowIdx - 1]) await enterRow(rows[rowIdx - 1], 'last')
      return
    }
    if (k === 'ArrowRight') {
      if (atEnd(target) && inputIdx < inputs.length - 1) { e.preventDefault(); focusCell(inputs[inputIdx + 1]) }
      return
    }
    if (k === 'ArrowLeft') {
      if (atStart(target) && inputIdx > 0) { e.preventDefault(); focusCell(inputs[inputIdx - 1]) }
      return
    }

    // ── Vertical ──
    // Arrow Up/Down are skipped on number fields so the native spinner keeps working.
    if ((k === 'ArrowUp' || k === 'ArrowDown') && figureField(target)) return

    if (k === 'Enter' || k === 'ArrowDown') {
      const dir = (k === 'Enter' && e.shiftKey) ? -1 : 1
      e.preventDefault()
      if (dir === 1) {
        if (!(await moveRow(rows, rowIdx, colIdx, 1)) && rowIdx === rows.length - 1) await appendAndFocus(tbody, colIdx)
      } else {
        await moveRow(rows, rowIdx, colIdx, -1)
      }
      return
    }
    if (k === 'ArrowUp') {
      e.preventDefault()
      await moveRow(rows, rowIdx, colIdx, -1)
    }
  }

  return { onGridKeydown }
}
