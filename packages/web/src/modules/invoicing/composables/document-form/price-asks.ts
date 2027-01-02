/**
 * #1892: a line's price has two givers, the person and the server's answers, and an answer can come late. This says, of
 * an answer, whether it may still be put on its line:
 *  - ⚠ never over a price a person gave AFTER it was asked for (typed, or picked on the line). What the person gave
 *    before is each form's own rule: a change of the customer prices such a line again, a quantity does not;
 *  - never on a line that is gone, or that names another article by now;
 *  - never over the answer to a later question about the same line.
 *
 * ⚠ The time that counts is the first question's: a pick that asks for the article's price, then for the document-wide
 * one, then for the customer's last one, takes `since` once and hands it on. Taken anew before the second request, a
 * price typed during the first would pass for one from before.
 */
import { getCurrentScope, onScopeDispose, shallowReactive, toRaw } from 'vue'
import type { Line } from './parts/state'

/** Whether the answer may still be put on the line. */
export type StillAsked = () => boolean

export function usePriceAsks(lines: () => Line[]) {
  /** How many times a person gave the line its price. The line's list of prices watches it (`PriceCombobox`). */
  const given = shallowReactive(new WeakMap<object, number>())
  const questions = new WeakMap<object, number>()
  /** How many times the line got the price it should have: from the form's own question, or from its list of prices. */
  const right = shallowReactive(new WeakMap<object, number>())
  // #1895: no save waits for a price of a form that was left.
  let left = false
  if (getCurrentScope()) onScopeDispose(() => { left = true })
  const count = (of: WeakMap<object, number>, line: Line) => of.get(toRaw(line)) ?? 0
  const next = (of: WeakMap<object, number>, line: Line) => {
    const n = count(of, line) + 1
    of.set(toRaw(line), n)
    return n
  }

  /** A person gave this line its price, or its article. */
  function gave(line: Line) {
    next(given, line)
  }

  /** From now: false once the person gives the line a price, the line is gone, or it names another article. */
  function since(line: Line): StillAsked {
    const at = count(given, line)
    const article = line.productId
    return () => !left && count(given, line) === at && line.productId === article && lines().includes(line)
  }

  /** `since` for every line there is now. A line added later was not asked about: undefined. */
  function sinceAll(): (line: Line) => StillAsked | undefined {
    const asked = new Map<object, StillAsked>(lines().map((l) => [toRaw(l), since(l)]))
    return (line) => asked.get(toRaw(line))
  }

  /** The line's price is asked for: false once it is asked for again, or a chosen price is put on it (`settled`). */
  function question(line: Line): StillAsked {
    const mine = next(questions, line)
    return () => count(questions, line) === mine
  }

  /** The line has a chosen price: what was asked before is no longer waited for. */
  function settled(line: Line) {
    next(questions, line)
  }

  /** #1898: the price resolved for the line is on it. */
  function came(line: Line) {
    next(right, line)
  }
  /** From now: true once it came, whichever question it answered. One that got no answer is then no reason not to save. */
  function cameSince(line: Line): () => boolean {
    const at = count(right, line)
    return () => count(right, line) > at
  }
  const cameTo = (line: Line) => count(right, line)
  /** The form is still open. */
  const here = () => !left

  /** That count, for the page. */
  const givenTo = (line: Line) => count(given, line)

  return { gave, givenTo, came, cameSince, cameTo, here, since, sinceAll, question, settled }
}
