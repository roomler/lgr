/** #1425: a step of the confirm did not answer before its deadline. Never shown to a person: the answer is `busy`. */
export class TurnDeadlineError extends Error {
  constructor() {
    super('The turn\'s second question ran past its deadline')
    this.name = 'TurnDeadlineError'
  }
}

/**
 * #1425: `p`, or `TurnDeadlineError` once `left()` milliseconds have passed, whichever comes first: the client's own
 * bound on a step (a read waiting for a connection of the pool, a hop, a write), beside the server's `maxTimeMS`. The
 * step itself goes on; what it answers after the deadline is answered to nobody.
 */
export function within<T>(p: Promise<T>, left: () => number): Promise<T> {
  const ms = Math.floor(left())
  if (ms <= 0) {
    p.catch(() => /* past the deadline before it began: its outcome is read by nobody */ undefined)
    return Promise.reject(new TurnDeadlineError())
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TurnDeadlineError()), ms) })
  p.catch(() => /* a step that fails after its deadline: answered to nobody */ undefined)
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}
