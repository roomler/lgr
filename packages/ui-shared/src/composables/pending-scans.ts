/**
 * FR-33.21 (#1833): the scanned codes that wait for their answer, for what must not run before their lines are there: a
 * document saved or confirmed while a code was looked up went without its article, and nothing was said.
 *
 * Told by the page and not by provide/inject: `EntityFormShell`, which runs a form's actions, is above the lines on a
 * document and under the view that listens to the scanner on a movement.
 */
export interface FormScans {
  /** Nothing waits: null. Else resolves once nothing does: did every code of that wait give its line? */
  settled: () => Promise<boolean> | null
  /** How many codes gave no article so far. */
  missed?: () => number
}

const forms = new Set<FormScans>()

/** A form listens to a scanner, until the returned function is called. */
export function listensToScans(form: FormScans): () => void {
  forms.add(form)
  return () => { forms.delete(form) }
}

/** More than before: a code gave no article meanwhile, though none waits any more (#1897). */
export const codesMissed = (): number => [...forms].reduce((n, f) => n + (f.missed?.() ?? 0), 0)

/** Null when no code waits, so that an action runs in the very click; else whether every code gave its line. */
export function scansSettled(): Promise<boolean> | null {
  const waits = [...forms].map((f) => f.settled()).filter((w) => w !== null)
  return waits.length ? Promise.all(waits).then((all) => all.every(Boolean)) : null
}
