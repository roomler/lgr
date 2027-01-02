/**
 * FR-31.5: a line's price lookup that waits for the typing in its quantity to stop.
 *
 * `PriceCombobox` looks the price up again when the quantity changes, 250 ms after the last keystroke: typing „120"
 * makes one lookup, not three. While one waits it is registered here, so that leaving the quantity field or saving
 * runs it at once (`flushPriceLookups`): what is saved is the price of the quantity on the screen, never the price of
 * a quantity that was already replaced.
 */

export const PRICE_LOOKUP_DELAY_MS = 250

/** What a line's price was asked for, as one key: another article, customer or quantity is another question. */
export function priceQuestion(productId?: string, contactId?: string | null, quantity?: number): string {
  return `${productId || ''}|${contactId || ''}|${quantity ?? ''}`
}

const waiting = new Set<() => Promise<void>>()

/** A lookup is waiting; `run` does it now. Returns the way to say it no longer waits. */
export function waitingPriceLookup(run: () => Promise<void>): () => void {
  waiting.add(run)
  return () => {
    waiting.delete(run)
  }
}

/** Run every waiting lookup now, and wait for their answers. */
export async function flushPriceLookups(): Promise<void> {
  await Promise.all([...waiting].map((run) => run()))
}

/**
 * #1895: the prices asked for, for what stores a document: saved before the answer it had the price from before.
 * `wanted` says whether the answer would still go on its line: a price typed since is not waited for. One that got no
 * answer stays here until it is told (`pricesSettled`), or is asked for again and unwanted.
 *
 * #1898: `stands` says of one that got no answer whether the page's price is right all the same: it came another way. `notRun`
 * is what is said of one that is no price: the document or the article a form fills itself from.
 */
interface AskedFor { stands?: () => boolean; notRun?: string }
interface PriceAsk extends AskedFor { wanted: () => boolean; done: Promise<void>; failed: boolean; at: number }
export const SOURCE_NOT_READ = 'linePrice.sourceNotRead'
const asked = new Set<PriceAsk>()
const PRICE_WAIT_MS = 10_000

/** A role that may not read prices is refused each one: that is an answer, else it could save nothing at one press. */
export const priceRefused = (e: unknown) => (e as { response?: { status?: number } } | null)?.response?.status === 403

/** Ask for a price and put it on its line, both in `run`; it throws when no answer came. Never rejects: undefined then. */
export function priceAsked<T>(run: () => Promise<T>, wanted: () => boolean, more: AskedFor = {}): Promise<T | undefined> {
  const ask: PriceAsk = { ...more, wanted, done: Promise.resolve(), failed: false, at: Date.now() }
  asked.add(ask)
  const answer = run().then((value) => { asked.delete(ask); return value }, (e) => {
    if (priceRefused(e)) asked.delete(ask)
    else ask.failed = true
    return undefined
  })
  ask.done = answer.then(() => {})
  return answer
}

/**
 * Null when no price is waited for, so that an action runs in the very click; else '' once each came, or what to say, within 10 s. ⚠ Of its own
 * asking too: one that had its ten seconds while the press waited for a scanned code gets no ten more (#1897).
 */
export function pricesSettled(): Promise<string> | null {
  void flushPriceLookups()
  const late = (a: PriceAsk) => a.failed || Date.now() >= a.at + PRICE_WAIT_MS
  const open = () => {
    for (const a of asked) if (!a.wanted() || (late(a) && a.stands?.())) asked.delete(a)
    return [...asked]
  }
  if (!open().length) return null
  return (async () => {
    const until = Date.now() + PRICE_WAIT_MS
    for (;;) {
      const now = open()
      const waits = now.filter((a) => !late(a))
      if (!waits.length || Date.now() >= until) {
        // Told once: the next press goes on with what the page shows.
        for (const a of now) asked.delete(a)
        return now.length ? now[0].notRun ?? 'linePrice.notRun' : ''
      }
      // Looked at again meanwhile: a price typed during the wait ends it.
      await Promise.race([Promise.all(waits.map((a) => a.done)), new Promise((r) => setTimeout(r, 200))])
    }
  })()
}
