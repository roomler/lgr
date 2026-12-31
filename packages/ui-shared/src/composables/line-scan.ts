import { nextTick, onBeforeUnmount, onMounted, ref, toRaw } from 'vue'
import { httpClient, quietly } from './useHttpClient'
import { typedChanges } from './line-state'
import { listensToScans } from './pending-scans'
import { formatUpTo, readFigure } from './price-precision'
import { textOf } from './typed-insert'
import {
  SCAN_IDLE_MS, SCAN_KEY_GAP_MS, SCAN_MIN_CHARS, SCAN_PACE_MS, SCAN_PAUSE_MS, TYPED_ON_MS, isScannedCode, paceOf, type KeyRun, type ScanEnd, type ScanField,
} from './scan-burst'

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
 * - **A code that waits for its answer is shown** (`waiting`), what acts on the form waits for it (`pending-scans.ts`),
 *   and a key typed where the code was read is not entered: it would be the line above's. That is said in `missed` too.
 * - **A scanner that stops inside a code** (`SCAN_PAUSE_MS`): the two runs are one code, and the first is taken back too.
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
/** A code whose answer takes longer is shown as waiting. */
const SHOW_WAITING_MS = 300

export interface MissedScan {
  code: string
  /**
   * The server answered that the code names no one article, or it did not answer. `early`: no code but what a person typed
   * before the line of the code read last was there.
   */
  why: 'unknown' | 'failed' | 'early'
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

interface Burst extends KeyRun {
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
  changes: Pick<ReturnType<typeof typedChanges>, 'before' | 'after' | 'undo'>
  /** The run that ended just before this one, in the same field, as no code: this one may be the rest of its code. */
  before: Burst | null
  /** The code taken just before this run for its pause: this run may be the rest of it. */
  rest: Burst | null
  /** Its end was dealt with; it is kept for a key that still comes within its pace. */
  ended: boolean
  /** Its keys were not entered: a code was waiting for its line. */
  held: boolean
  /** Taken as a code: its line is made, or it is said, or (`off`) a longer code took its place. */
  put: boolean
  off: boolean
  /** The code this one is the whole of. */
  replaces: Burst | null
  /** What was said of its keys, taken back: they are a code after all. */
  unsay: (() => void) | null
}

/** Fields that hold a figure though they are no number fields: a line's price and its tax rate, and a `DecimalField` that shows a text (#1882). */
const FIGURE_LISTS = '.price-combobox, [data-testid="tax-rate-combobox"], .decimal-field'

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
  /** The codes whose answer takes long. */
  const waiting = ref<string[]>([])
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
  let pending = 0
  /** What was said since codes began to wait: an action asked for meanwhile does not run. */
  let refused = 0
  /** The code taken last, and what the person had done until then. */
  let latest: { scan: Burst; seen: number; entered: boolean } | null = null
  /** Its line is made and the cursor has not got there yet. */
  let onItsWay = 0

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

  /** A key typed now, where the last code was read, is for that code's line, which is not there yet. */
  function tooEarly(target: EventTarget | null): boolean {
    if (!latest || hand !== latest.seen || !(pending || onItsWay)) return false
    const { input } = latest.scan
    return input?.isConnected ? target === input : target === document.body || !(target instanceof HTMLInputElement)
  }

  function start(at: NonNullable<ReturnType<typeof fieldOf>>, now: number): Burst {
    const { input } = at
    const whole = !!input && (input.value === '' || (input.selectionStart === 0 && input.selectionEnd === input.value.length))
    const line = input && opts.lineOf(input)
    const typedOn = at.field === 'text' && !!input && typedAt?.input === input && now - typedAt.at < TYPED_ON_MS
    const rest = latest && !latest.entered && now - latest.scan.last <= SCAN_PAUSE_MS ? latest.scan : null
    return {
      ...at, typedOn, typed: '', first: now, last: now, line, here: at.article && !!line && whole, fields: new Map(), changes: typedChanges(),
      before: null, rest, ended: false, held: false, put: false, off: false, replaces: null, unsay: null,
    }
  }

  /** The two runs of one code: read where the first was, and taken back from where both were. */
  function joined(a: Burst, b: Burst): Burst {
    return {
      ...a, typed: a.typed + b.typed, last: b.last, put: false, off: false, replaces: null, fields: new Map([...b.fields, ...a.fields]),
      changes: { ...b.changes, undo: () => { b.changes.undo(); a.changes.undo() } },
    }
  }

  /** The code this run is, or ends; null: a person's. */
  function scanOf(b: Burst, how: ScanEnd): Burst | null {
    if (b.rest && b.typed.length < SCAN_MIN_CHARS && paceOf(b) <= SCAN_PACE_MS) return { ...joined(b.rest, b), replaces: b.rest }
    const a = b.before
    if (a && !a.typedOn && !a.before && paceOf(a, b) <= SCAN_PACE_MS && isScannedCode(a.typed + b.typed, b.field, how, paceOf(a, b))) return joined(a, b)
    return !b.typedOn && isScannedCode(b.typed, b.field, how, paceOf(b)) ? b : null
  }

  /** A run of keys is not over: its end is told a little after `SCAN_IDLE_MS`. */
  const typing = () => !!burst && !burst.ended && performance.now() - burst.last < 2 * SCAN_IDLE_MS

  /** The form does not hold its stored record yet (`EntityFormShell`): a line put on it now went with the ones the record replaced (#1914). */
  const filling = () => !!document.querySelector('.form-record-load:disabled')

  function notEntered(e: KeyboardEvent) {
    e.preventDefault()
    e.stopPropagation()
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.isComposing || ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'NumLock'].includes(e.key)) return
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey
    const at = opts.enabled() ? fieldOf(e.target, (el) => !!opts.lineOf(el)) : null
    if (!at) {
      byHand()
      return
    }
    const early = plain && tooEarly(e.target)
    const last = burst
    let before: Burst | null = null
    if (burst && e.timeStamp - burst.last > SCAN_KEY_GAP_MS[at.field]) {
      end('idle')
      // Not taken as a code by its end. The field may be another: the cursor follows the code before to its line, and a
      // person who went there would have ended the run (`moved`).
      if (burst && e.timeStamp - burst.last <= SCAN_PAUSE_MS) before = burst
      burst = null
    }
    if (plain && !e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
      const own = e.key === 'Enter' && e.timeStamp <= lateEnterUntil
      const scan = burst && scanOf(burst, e.key === 'Enter' ? 'enter' : 'tab')
      lateEnterUntil = 0
      if (own || scan) {
        notEntered(e)
        if (scan) take(scan, true)
      } else if (early && last?.held) {
        // The Enter of a figure that was not entered.
        notEntered(e)
        end('tab')
        burst = null
      } else moved()
      return
    }
    lateEnterUntil = 0
    // A key held down repeats at a scanner's pace.
    if (!plain || e.repeat || e.key.length !== 1) {
      if (early && (e.key.length === 1 || ['Backspace', 'Delete'].includes(e.key))) notEntered(e)
      else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) moved()
      else byHand()
      return
    }
    burst ??= { ...start(at, e.timeStamp), before }
    if (at.field === 'number') burst.field = 'number'
    const { fields, changes } = burst
    if (early) {
      // Not entered, so there is nothing to take back: what came on that line meanwhile was emptied (#1914).
      notEntered(e)
      burst.held = true
    } else {
      if (at.input && !fields.has(at.input)) fields.set(at.input, textOf(at.input))
      const line = at.input && opts.lineOf(at.input)
      if (line) changes.before(line)
    }
    burst.typed += e.key
    burst.last = e.timeStamp
    burst.ended = false
    if (idle) clearTimeout(idle)
    // Twice: the keys of a slow page wait in its queue, and are heard before a timer set now.
    const mine = burst
    idle = setTimeout(() => { idle = setTimeout(() => { if (burst === mine) end('idle') }, 20) }, SCAN_IDLE_MS)
  }

  /** The run of keys is over with no Enter of its own. */
  function end(how: ScanEnd) {
    const b = burst
    if (!b || b.ended) return
    const scan = scanOf(b, how)
    if (scan) {
      lateEnterUntil = b.last + 2 * SCAN_IDLE_MS
      take(scan, false)
      return
    }
    // Kept until its next key: one that comes within the pace goes on with it (`onKeydown`).
    b.ended = true
    if (b.held) {
      // Key by key, for a person who types slowly: one text.
      const was = missed.value.find((m) => m.why === 'early')
      tell({ code: (was?.code ?? '') + b.typed, why: 'early' })
      b.unsay = () => {
        refused--
        missed.value = [...missed.value.filter((m) => m.why !== 'early'), ...(was ? [was] : [])]
      }
      return
    }
    typedAt = { input: b.input, at: b.last }
    hand++
    // Typed again, now that there is a line for it.
    if (b.input && missed.value.some((m) => m.why === 'early')) missed.value = missed.value.filter((m) => m.why !== 'early')
  }

  /** Said until the person closes it. */
  function tell(miss: MissedScan) {
    refused++
    missed.value = [...missed.value.filter((m) => m.code !== miss.code && (m.why !== 'early' || miss.why !== 'early')), miss]
  }

  const onDone = () => burst?.changes.after()

  async function takeBack(b: Burst) {
    b.changes.undo()
    await nextTick()
    for (const [input, held] of b.fields) {
      if (!input.isConnected) continue
      const figure = input.type === 'number'
      // ⚠ #1882: the text may have been „1 234,5", in a field that is a number field again by now: handed that, it is
      // empty, and 0 was stored. So the figure it stands for; a text that is none is typed again, for the field to mark.
      const read = figure ? readFigure(held) : null
      if (Number.isNaN(read)) {
        if (document.activeElement !== input) continue
        input.select()
        document.execCommand('insertText', false, held)
        continue
      }
      const was = figure ? (read === null ? '' : formatUpTo(read, 15)) : held
      // A number field shows the line's figure by now, `2.5` or `2.5000`; what it could not read, it says nothing of.
      if (figure ? input.validity.badInput : false) input.value = was
      else if (figure ? Number(input.value) !== Number(was) || !input.value !== !was : input.value !== was) typeInto(input, was)
      if (figure && document.activeElement === input) input.select()
    }
  }

  function take(b: Burst, entered: boolean) {
    burst = null
    typedAt = null
    b.unsay?.()
    // The rest of a code whose line is made already: its article was found by what came before the pause.
    if (b.replaces?.put) {
      void takeBack(b)
      return
    }
    if (b.replaces) b.replaces.off = true
    if (!pending++) refused = 0
    const code = b.typed
    const seen = hand
    latest = { scan: b, seen, entered }
    const held = b.line?.productId
    const back = takeBack(b)
    const shown = setTimeout(() => { waiting.value = [...waiting.value, code] }, SHOW_WAITING_MS)
    // Quietly: a failure is said over the lines, and what it stops says its own word.
    const answer = httpClient
      .get(`${opts.orgUrl()}/warehouse/product/lookup`, quietly({ params: { code }, timeout: LOOKUP_TIMEOUT_MS }))
      .then(({ data }) => ({ product: data?.product ?? null, why: 'unknown' as const }), () => ({ product: null, why: 'failed' as const }))
    queue = queue.then(async () => {
      const [{ product, why }] = await Promise.all([answer, back])
      // With no Enter behind it, the rest of the code may still come.
      while (!entered && performance.now() - b.last <= SCAN_PAUSE_MS && !gone) await wait(20)
      const asked = performance.now()
      while (filling() && performance.now() - asked < LOOKUP_TIMEOUT_MS && !gone) await wait(20)
      // Nothing is put on a line under the keys of the next code.
      while (typing() && !gone) await wait(20)
      if (gone || b.off) return
      b.put = true
      if (product) await put(b, product, held, seen)
      else await say(b, { code, why })
    }).catch((e) => {
      console.error('A scanned code could not be put on its line', e)
      tell({ code, why: 'failed' })
    }).finally(() => {
      pending--
      clearTimeout(shown)
      const at = waiting.value.indexOf(code)
      if (at >= 0) waiting.value = waiting.value.filter((_, i) => i !== at)
    })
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
    onItsWay++
    setTimeout(async () => {
      while (typing() && !gone) await wait(20)
      onItsWay--
      if (!gone && hand === seen && toRaw(tail) === toRaw(line)) opts.focusQuantity(line)
    }, FOCUS_DELAY_MS)
  }

  /** FR-33.11: the code stays in the search it was read into, its list open on what it finds, unless another follows. */
  async function say(b: Burst, miss: MissedScan) {
    tell(miss)
    if (!b.article || !b.input || pending > 1 || burst || document.activeElement !== b.input || b.input.value !== '') return
    typeInto(b.input, miss.code)
    await nextTick()
    // The next code takes its place.
    b.input.select()
  }

  /** Pressed right behind a code that has no Enter: the code first. */
  function onPointerdown() {
    end('idle')
    moved()
  }

  const settled = () => (pending
    ? (async () => {
        while (pending && !gone) await queue
        return !gone && !refused
      })()
    : null)

  const listeners: Array<[string, (e: any) => void]> = [['keydown', onKeydown], ['pointerdown', onPointerdown]]
  // What a key does is done when its event has come up here: the fields' own handlers are below.
  const done = ['input', 'change', 'keydown', 'focusout']
  let unlisten = () => {}
  onMounted(() => {
    unlisten = listensToScans({ settled })
    for (const [type, on] of listeners) document.addEventListener(type, on, true)
    for (const type of done) document.addEventListener(type, onDone)
  })
  onBeforeUnmount(() => {
    gone = true
    unlisten()
    if (idle) clearTimeout(idle)
    for (const [type, on] of listeners) document.removeEventListener(type, on, true)
    for (const type of done) document.removeEventListener(type, onDone)
  })

  return { missed, waiting, clearMissed: () => { missed.value = [] } }
}

/**
 * Where a scanned article goes among a form's lines: `line` itself (`here`, or a free line), else the first free line
 * under it, else a new one at the end: never between two lines, so the document keeps the order the codes were read in.
 * With no line: the last one, when it is free.
 *
 * `firstKept` (#1914): the first line waits for the article the form is opened with. A code read before that came took it, and one
 * of the two was lost; the code's line is the next one, at once.
 */
export function lineForScan<L extends { productId?: string }>(lines: L[], line: L | null, here: boolean, blank: () => L, isFree: (l: L) => boolean, firstKept = false): number {
  const kept = firstKept && lines[0] && isFree(lines[0]) ? toRaw(lines[0]) : null
  const free = (l: L) => isFree(l) && toRaw(l) !== kept
  const at = line ? lines.findIndex((l) => toRaw(l) === toRaw(line)) : -1
  const from = at >= 0 ? at : lines.length - 1
  if (lines[from] && ((here && at >= 0 && toRaw(lines[from]) !== kept) || free(lines[from]))) return from
  const next = lines.findIndex((l, i) => i > from && free(l))
  return next >= 0 ? next : lines.push(blank()) - 1
}
