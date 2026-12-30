/**
 * #1833: questions asked in one moment go as one request. A hundred articles ticked in the picker, or another customer
 * chosen on a document of a hundred lines, asked the server for each line by itself.
 *
 * Whoever asks keeps asking about one line and gets its own answer; what is asked before the moment is over (every line
 * of a loop, every field drawn at once) is gathered. A question asked alone goes alone.
 */
export function askedTogether<Q, A>(opts: {
  /** Only questions with the same key share a request (one customer, one org). */
  key: (question: Q) => string
  /** Questions one request carries at most. */
  most: number
  /** The answers, in the order of the questions. */
  send: (questions: Q[]) => Promise<A[]>
}): (question: Q) => Promise<A> {
  type Waiting = { question: Q; resolve: (answer: A) => void; reject: (why: unknown) => void }
  let gathered = new Map<string, Waiting[]>()

  async function sendGroup(group: Waiting[]) {
    try {
      const answers = await opts.send(group.map(w => w.question))
      group.forEach((w, i) => w.resolve(answers[i]))
    } catch (e) {
      for (const w of group) w.reject(e)
    }
  }

  function flush() {
    const groups = gathered
    gathered = new Map()
    for (const all of groups.values()) {
      for (let i = 0; i < all.length; i += opts.most) void sendGroup(all.slice(i, i + opts.most))
    }
  }

  return question => new Promise<A>((resolve, reject) => {
    if (!gathered.size) queueMicrotask(flush)
    const key = opts.key(question)
    gathered.set(key, [...(gathered.get(key) ?? []), { question, resolve, reject }])
  })
}

/** A line as the price routes for many lines read it (`<article>:<quantity>`), or null: it is asked for alone. */
export function pricedLineText(productId: string, quantity?: number): string | null {
  const text = quantity ? `${productId}:${quantity}` : productId
  return /^[0-9a-f]{24}(:\d{1,15}(\.\d{1,9})?)?$/i.test(text) ? text : null
}
