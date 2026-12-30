import { isGrouped, plainFigure } from './price-precision'

/**
 * #1882: what goes into a number field that its browser cannot take. An `<input type="number">` drops a space and a
 * second sign as they are typed, so „1.234,50" was 1.23450 there, and nothing said so.
 *
 * `DecimalField` shows such a text itself. Every other number field gets the figure the text stands for, here: „1.234,"
 * becomes `1234.` under the cursor, and a pasted „1 234,50" is `1234.50`. The reader is the same one (`plainFigure`).
 */

const SIGN = /[.,]/

/** What a number field shows, and where its cursor is: `value` holds neither („12." is `12` there, „-" is nothing). */
export function shownIn(input: HTMLInputElement): { before: string; picked: string; after: string } {
  const at = input.ownerDocument.getSelection()
  if (!at || input.ownerDocument.activeElement !== input) return { before: input.value, picked: '', after: '' }
  const picked = at.toString()
  if (picked) at.modify('move', 'backward', 'character')
  at.modify('extend', 'backward', 'lineboundary')
  const before = at.toString()
  if (before) at.modify('move', 'forward', 'character')
  at.modify('extend', 'forward', 'lineboundary')
  const rest = at.toString()
  if (rest) at.modify('move', 'backward', 'character')
  for (let i = 0; i < picked.length; i++) at.modify('extend', 'forward', 'character')
  // A browser that keeps a field's text to itself.
  if (!before && !rest && input.value) return { before: input.value, picked: '', after: '' }
  return { before, picked, after: rest.slice(picked.length) }
}

/** The field's text: a number field says '' for „-", and for „12," where decimals are written with a comma. */
export const textOf = (input: HTMLInputElement): string =>
  (input.type === 'number' && input.validity.badInput ? Object.values(shownIn(input)).join('') : input.value)

/** The text typed or pasted by this event; null for any other. */
export function insertedText(e: InputEvent): string | null {
  if (!e.cancelable || e.isComposing || !e.data) return null
  return ['insertText', 'insertFromPaste', 'insertFromDrop'].includes(e.inputType) ? e.data : null
}

/** One insertion into a number field that is no `DecimalField`. True when it was replaced. */
function groupedInsertion(e: InputEvent, doc: Document, commas: WeakSet<EventTarget>): boolean {
  const input = e.target as HTMLInputElement | null
  if (input?.tagName !== 'INPUT' || input.type !== 'number' || input.closest('.decimal-field')) return false
  if (e.inputType.startsWith('delete')) commas.delete(input)
  const text = insertedText(e)
  if (!text) return false
  if (text.length > 1) {
    const figure = plainFigure(text)
    // „3,,50" was 350 where the browser drops a comma. Nothing goes in: what the field holds is what is seen.
    if (figure === null ? (text.match(/[.,]/g) ?? []).length < 2 : !isGrouped(text)) return false
    e.preventDefault()
    if (figure) doc.execCommand('insertText', false, figure)
    return true
  }
  if (!SIGN.test(text)) return false
  const native = doc.defaultView?.__LGR_DECIMAL_COMMA__ === 'native'
  const { before, picked, after } = shownIn(input)
  if (!SIGN.test(before + after)) {
    commas.delete(input)
    if (text !== ',' || native) return false
    // As `decimal-comma.ts` puts it in, and remembered: „1.234" on the screen was typed „1,234".
    e.preventDefault()
    doc.execCommand('insertText', false, '.')
    commas.add(input)
    return true
  }
  const typed = (commas.has(input) ? before.replace('.', ',') : before) + text
  if (picked || after || !isGrouped(typed)) return false
  e.preventDefault()
  commas.delete(input)
  input.select()
  // „1234." is nothing to a browser that writes decimals with a comma, until the next digit.
  const figure = plainFigure(typed)!
  doc.execCommand('insertText', false, native ? figure.replace('.', ',') : figure)
  return true
}

/** Once per page, before `installDecimalComma`: its listener must not see what this one replaced. */
export function installGroupedFigures(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  const commas = new WeakSet<EventTarget>()
  doc?.addEventListener('beforeinput', (e) => {
    if (groupedInsertion(e as InputEvent, doc, commas)) e.stopImmediatePropagation()
  }, true)
}
