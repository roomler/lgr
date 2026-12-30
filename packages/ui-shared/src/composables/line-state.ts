import { toRaw } from 'vue'

/**
 * FR-33.21 (#1833): what typing changed on a line, so that it can be taken back.
 *
 * A key typed in a line's field changes more than its figure: a typed price is pinned, a quantity marks a count's line
 * as counted. So what is taken back is the line, not the field: of each of its values that the keys changed, the one
 * before the first of them. A value something else wrote meanwhile (a price that arrived) stays.
 */
type Snapshot = Map<string, string | undefined>

function snapshot(line: Record<string, any>): Snapshot {
  return new Map(Object.keys(line).map((key) => [key, JSON.stringify(line[key])]))
}

/** Put `was` back into what the line holds: into the same objects and rows, which the page knows by identity. */
function putBack(holder: any, key: string | number, was: any) {
  const now = holder[key]
  if (Array.isArray(now) && Array.isArray(was) && now.length === was.length) {
    was.forEach((v, i) => putBack(now, i, v))
  } else if (now && was && typeof now === 'object' && typeof was === 'object' && !Array.isArray(now) && !Array.isArray(was)) {
    for (const k of Object.keys(now)) if (!(k in was)) delete now[k]
    for (const k of Object.keys(was)) putBack(now, k, was[k])
  } else if (JSON.stringify(now) !== JSON.stringify(was)) {
    holder[key] = was
  }
}

export function typedChanges() {
  const lines = new Map<unknown, { line: Record<string, any>; last: Snapshot; changed: Snapshot }>()
  return {
    /** A key is about to land on `line`. */
    before(line: Record<string, any>) {
      const now = snapshot(line)
      const seen = lines.get(toRaw(line))
      if (!seen) {
        lines.set(toRaw(line), { line, last: now, changed: new Map() })
        return
      }
      // Written since the last key, by something else: that is the value to go back to.
      for (const key of seen.changed.keys()) if (now.get(key) !== seen.last.get(key)) seen.changed.set(key, now.get(key))
      seen.last = now
    },
    /** The key (or the field left behind) has done what it does. */
    after() {
      for (const seen of lines.values()) {
        const now = snapshot(seen.line)
        for (const key of new Set([...now.keys(), ...seen.last.keys()])) {
          if (now.get(key) !== seen.last.get(key) && !seen.changed.has(key)) seen.changed.set(key, seen.last.get(key))
        }
        seen.last = now
      }
    },
    undo() {
      for (const { line, changed } of lines.values()) {
        for (const [key, was] of changed) putBack(line, key, was === undefined ? undefined : JSON.parse(was))
      }
      lines.clear()
    },
  }
}
