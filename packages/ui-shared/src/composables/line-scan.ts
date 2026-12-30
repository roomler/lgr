import { nextTick, onBeforeUnmount, onMounted, ref, toRaw } from 'vue'
import { httpClient } from './useHttpClient'
import { typedChanges } from './line-state'
import { SCAN_IDLE_MS, SCAN_KEY_GAP_MS, TYPED_ON_MS, isScannedCode, type ScanEnd, type ScanField } from './scan-burst'

/**
 * FR-33.21 (#1833): a scanner on a form's lines, wherever the cursor stands on them.
 *
 * Every pick leaves the cursor in its line's quantity (FR-28.27), so the next code was typed there: the line's quantity
 * became 3 800 123 456 789 and nothing was said. A code read while the one before was still being looked up landed
 * behind it in the search, and neither was taken. Now each code gives its line:
 *
 * - **What the code's keys changed is taken back** (`typedChanges`), and its Enter goes no further.
 * - **The server names the article** (`GET /warehouse/product/lookup`, FR-22.55: the exact barcode, else the exact SKU,
 *   else the one article the search finds). The codes are asked for at once and placed in the order read.
 * - **The article's line**: the one whose empty (or wholly selected) search the code was read into, else the next free
 *   one under the line the cursor was on. Codes read one after another follow each other, wherever the cursor has got to.
 * - **A code that names none, or several, is said** in `missed`, which stays until the person closes it.
 *
 * ⚠ Only number fields, the article's search, a line's lists and a cursor that is in no field (after a click on a button,
 * whose own click the code's Enter would be) are listened to. A plain text field keeps what is scanned into it:
 * a bill's and a receipt's code columns are filled with a scanner.
 * ⚠ The pace is read from the events' own time, never the clock's: on a long document the keys of a person queue behind
 * a slow redraw and are heard all at once.
 */

/** The longest a code waits for its answer; past it, it is said as not taken. */
const LOOKUP_TIMEOUT_MS = 10_000
/** When the cursor follows to the quantity: as after a pick, past the search closing. */
const FOCUS_DELAY_MS = 200

export interface MissedScan {
  code: string
  /** The server answered that the code names no one article, or it did not answer. */
  why: 'unknown' | 'failed'
}

export interface LineScanOptions {
  orgUrl: () => string
  /** Lines can be added and changed now. */
  enabled: () => boolean
  /** The line a field stands on; null outside the lines. */
  lineOf: (field: Element) => Record<string, any> | null
  /**
   * Put the article on `line` itself (`here`), or on the next free line under it; with no line, on the last free one.
   * Resolves with the line it went to.
   */
  place: (product: any, line: any | null, here: boolean) => any
  /** The cursor to that line's quantity, its figure selected. */
  focusQuantity: (line: any) => void
}

interface Burst {
  typed: string
  last: number
  /** None: the cursor is in no field. */
  input: HTMLInputElement | null
  field: ScanField
  article: boolean
  /** It goes on with what a person was typing in this text field. */
  typedOn: boolean
  line: any | null
  /** The article's search was empty, or its whole text was selected: the code is for this very line. */
  here: boolean
  /** The fields its keys landed in (the cursor may move under them), and what each held. */
  fields: Map<HTMLInputElement, string>
  changes: ReturnType<typeof typedChanges>
}

/** Fields that hold a figure though they are lists: a line's price and its tax rate. */
const FIGURE_LISTS = '.price-combobox, [data-testid="tax-rate-combobox"]'

function fieldOf(el: EventTarget | null, onLine: (el: Element) => boolean): { input: HTMLInputElement | null; field: ScanField; article: boolean } | null {
  if (el === document.body || (el instanceof HTMLElement && el.closest('button') && !el.closest('.v-overlay'))) {
    return document.querySelector('.v-dialog.v-overlay--active') ? null : { input: null, field: 'text', article: false }
  }
  if (!(el instanceof HTMLInputElement) || el.closest('.v-overlay, [data-tree-editor]')) return null
  if (el.type === 'number' || el.closest(FIGURE_LISTS)) return { input: el, field: 'number', article: false }
  if (el.closest('[data-testid="product-field"]')) return { input: el, field: 'text', article: true }
  // A list on a line (its unit, its warehouse). Not the document's: a customer is searched for by a nine-digit number.
  if (el.closest('.v-select, .v-autocomplete, .v-combobox') && onLine(el)) return { input: el, field: 'text', article: false }
  return null
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function typeInto(input: HTMLInputElement, text: string) {
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

export function useLineScan(opts: LineScanOptions) {
  const missed = ref<MissedScan[]>([])
  let burst: Burst | null = null
  /** Where a person typed last, and when. */
  let typedAt: { input: HTMLInputElement | null; at: number } | null = null
  let idle: ReturnType<typeof setTimeout> | null = null
  /** An Enter this soon after a code taken for its pause is the code's own, come late. */
  let lateEnterUntil = 0
  /** Counts what a person does: the cursor follows a scan only while nobody has touched anything since. */
  let hand = 0
  let queue: Promise<void> = Promise.resolve()
  let gone = false
  /** The lines of the codes read one after another, and the last of them. */
  let run = new Set<unknown>()
  let tail: any = null
  let waiting = 0

  function byHand() {
    hand++
    burst = null
  }
  /** The person has gone somewhere: the next code follows the line they are on. */
  function moved() {
    byHand()
    run = new Set()
    tail = null
  }

  function start(at: NonNullable<ReturnType<typeof fieldOf>>, now: number): Burst {
    const { input } = at
    const whole = !!input && (input.value === '' || (input.selectionStart === 0 && input.selectionEnd === input.value.length))
    const line = input && opts.lineOf(input)
    const typedOn = at.field === 'text' && !!input && typedAt?.input === input && now - typedAt.at < TYPED_ON_MS
    return { ...at, typedOn, typed: '', last: 0, line, here: at.article && !!line && whole, fields: new Map(), changes: typedChanges() }
  }

  const isScan = (b: Burst, how: ScanEnd) => !b.typedOn && isScannedCode(b.typed, b.field, how)

  function onKeydown(e: KeyboardEvent) {
    if (e.isComposing || ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'NumLock'].includes(e.key)) return
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey
    const at = opts.enabled() ? fieldOf(e.target, (el) => !!opts.lineOf(el)) : null
    if (!at) {
      byHand()
      return
    }
    if (burst && e.timeStamp - burst.last > SCAN_KEY_GAP_MS[at.field]) {
      end('idle')
      burst = null
    }
    if (plain && !e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
      const own = e.key === 'Enter' && e.timeStamp <= lateEnterUntil
      const scanned = !!burst && isScan(burst, e.key === 'Enter' ? 'enter' : 'tab')
      lateEnterUntil = 0
      if (own || scanned) {
        e.preventDefault()
        e.stopPropagation()
        if (scanned) take(burst!)
      } else moved()
      return
    }
    lateEnterUntil = 0
    // A key held down repeats at a scanner's pace.
    if (!plain || e.repeat || e.key.length !== 1) {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) moved()
      else byHand()
      return
    }
    burst ??= start(at, e.timeStamp)
    if (at.field === 'number') burst.field = 'number'
    const { fields, changes } = burst
    if (at.input && !fields.has(at.input)) fields.set(at.input, at.input.value)
    const line = at.input && opts.lineOf(at.input)
    if (line) changes.before(line)
    burst.typed += e.key
    burst.last = e.timeStamp
    if (idle) clearTimeout(idle)
    // Twice: the keys of a slow page wait in its queue, and are heard before a timer set now.
    const mine = burst
    idle = setTimeout(() => { idle = setTimeout(() => { if (burst === mine) end('idle') }, 20) }, SCAN_IDLE_MS)
  }

  /** The run of keys is over with no Enter of its own. */
  function end(how: ScanEnd) {
    if (!burst) return
    if (isScan(burst, how)) {
      lateEnterUntil = burst.last + 2 * SCAN_IDLE_MS
      take(burst)
    } else {
      // Kept until its next key: one that comes within the pace goes on with it (`onKeydown`).
      typedAt = { input: burst.input, at: burst.last }
      hand++
    }
  }

  const onDone = () => burst?.changes.after()

  async function takeBack(b: Burst) {
    b.changes.undo()
    await nextTick()
    for (const [input, was] of b.fields) {
      if (!input.isConnected) continue
      const figure = input.type === 'number'
      // A number field shows the line's figure by now, `2.5` or `2.5000`; what it could not read, it says nothing of.
      if (figure ? input.validity.badInput : false) input.value = was
      else if (figure ? Number(input.value) !== Number(was) || !input.value !== !was : input.value !== was) typeInto(input, was)
      if (figure && document.activeElement === input) input.select()
    }
  }

  function take(b: Burst) {
    burst = null
    waiting++
    const code = b.typed
    const seen = hand
    const held = b.line?.productId
    const back = takeBack(b)
    const answer = httpClient
      .get(`${opts.orgUrl()}/warehouse/product/lookup`, { params: { code }, timeout: LOOKUP_TIMEOUT_MS })
      .then(({ data }) => ({ product: data?.product ?? null, why: 'unknown' as const }), () => ({ product: null, why: 'failed' as const }))
    queue = queue.then(async () => {
      const [{ product, why }] = await Promise.all([answer, back])
      // Nothing is put on a line under the keys of the next code.
      while (burst && performance.now() - burst.last < SCAN_IDLE_MS && !gone) await wait(20)
      if (gone) return
      if (product) await put(b, product, held, seen)
      else await say(b, { code, why })
    }).catch((e) => {
      console.error('A scanned code could not be put on its line', e)
      missed.value = [...missed.value, { code, why: 'failed' }]
    }).finally(() => { waiting-- })
  }

  async function put(b: Burst, product: any, held: unknown, seen: number) {
    const follows = !!tail && run.has(toRaw(b.line))
    const here = b.here && !follows && b.line.productId === held
    const line = await opts.place(product, follows ? tail : b.line, here)
    missed.value = missed.value.filter((m) => m.code !== b.typed)
    if (hand === seen) {
      run.add(toRaw(b.line)).add(toRaw(line))
      tail = line
    }
    setTimeout(async () => {
      while (burst && performance.now() - burst.last < SCAN_IDLE_MS && !gone) await wait(20)
      if (!gone && hand === seen && toRaw(tail) === toRaw(line)) opts.focusQuantity(line)
    }, FOCUS_DELAY_MS)
  }

  /** FR-33.11: the code stays in the search it was read into, its list open on what it finds, unless another follows. */
  async function say(b: Burst, miss: MissedScan) {
    missed.value = [...missed.value.filter((m) => m.code !== miss.code), miss]
    if (!b.article || !b.input || waiting > 1 || burst || document.activeElement !== b.input || b.input.value !== '') return
    typeInto(b.input, miss.code)
    await nextTick()
    // The next code takes its place.
    b.input.select()
  }

  const listeners: Array<[string, (e: any) => void]> = [['keydown', onKeydown], ['pointerdown', moved]]
  // What a key does is done when its event has come up here: the fields' own handlers are below.
  const done = ['input', 'change', 'keydown', 'focusout']
  onMounted(() => {
    for (const [type, on] of listeners) document.addEventListener(type, on, true)
    for (const type of done) document.addEventListener(type, onDone)
  })
  onBeforeUnmount(() => {
    gone = true
    if (idle) clearTimeout(idle)
    for (const [type, on] of listeners) document.removeEventListener(type, on, true)
    for (const type of done) document.removeEventListener(type, onDone)
  })

  return { missed, clearMissed: () => { missed.value = [] } }
}

/**
 * Where a scanned article goes among a form's lines: `line` itself (`here`, or a free line), else the first free line
 * under it, else a new one at the end: never between two lines, so the document keeps the order the codes were read in.
 * With no line: the last one, when it is free.
 */
export function lineForScan<L extends { productId?: string }>(lines: L[], line: L | null, here: boolean, blank: () => L, free: (l: L) => boolean): number {
  const at = line ? lines.findIndex((l) => toRaw(l) === toRaw(line)) : -1
  const from = at >= 0 ? at : lines.length - 1
  if (lines[from] && ((here && at >= 0) || free(lines[from]))) return from
  const next = lines.findIndex((l, i) => i > from && free(l))
  return next >= 0 ? next : lines.push(blank()) - 1
}
