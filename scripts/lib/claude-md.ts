/**
 * FR-32.13 (#797): `CLAUDE.md` is an index since #1197, and the full rules and the traps are in rule files; each
 * area's history is in `docs/history/<area>.md`, and its traps (⚠) in the path-scoped rule file
 * `.claude/rules/<area>.md` too. What both the check (`unit/claude-md.test.ts`)
 * and the comparison script (`scripts/claude-md-warnings.ts`) read.
 *
 * A trap is found by its words: the rest of its line from each ⚠, with spaces folded, so a block moved and
 * re-indented is still the same trap.
 *
 * #1186: an area whose rule file would pass `RULE_MAX_CHARS` keeps its sub-areas in parts,
 * `.claude/rules/<area>/<part>.md`, each with narrower paths. `<area>.md` stays, with the table of its parts and
 * what binds the whole area. A part is a rule file like any other: `ruleFiles` lists it and `ruleTexts` reads it.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** #1197: `CLAUDE.md` is an index, one line a rule and a table of what to read; the full texts are in rule files and docs. */
export const CLAUDE_MD_MAX_LINES = 100
/**
 * The most characters a rule file holds. Claude Code hands a session only the start of a path-scoped rule that is
 * longer, on a 200k context window (on a 1M window the cut comes at 150 000). Below it, a rule also stays a size
 * a session can afford beside the two or three others that one file may load.
 */
export const RULE_MAX_CHARS = 40_000
const KEY_CHARS = 90

/** Whitespace folded, so the same words match across a line break or another indentation. */
export const fold = (text: string) => text.replace(/\s+/g, ' ')

/** Backticks and quotes dropped: a ⚠ inside a code block is quoted in a rule file with its backticks made quotes. */
const plain = (text: string) => text.replace(/[`']/g, '')

/**
 * Each ⚠ of a text, as the words that follow it on its line (one key per ⚠, at most a fixed length). A line is the
 * unit a rule file keeps whole, so the key never runs into a neighbour the rule file did not take with it.
 */
export function warningKeys(text: string): string[] {
  const keys: string[] = []
  for (const line of text.split(/\r?\n/)) {
    for (let i = line.indexOf('⚠'); i >= 0; i = line.indexOf('⚠', i + 1)) {
      keys.push(plain(fold(line.slice(i))).trim().slice(0, KEY_CHARS).trim())
    }
  }
  return keys
}

/**
 * Every rule file, as a path from the root with `/`: the area files of `.claude/rules/`, each followed by its parts
 * in `.claude/rules/<area>/`.
 */
export function ruleFiles(root: string): string[] {
  const dir = join(root, '.claude', 'rules')
  if (!existsSync(dir)) return []
  const md = (d: string) => readdirSync(d).filter(f => f.endsWith('.md')).sort()
  const files = md(dir).map(f => `.claude/rules/${f}`)
  const folders = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  for (const area of folders) files.push(...md(join(dir, area)).map(f => `.claude/rules/${area}/${f}`))
  return files.sort()
}

/** The texts a trap may live in: `CLAUDE.md` and every rule file, an area's parts among them, folded the same way. */
export function ruleTexts(root: string): string {
  const parts = [readFileSync(join(root, 'CLAUDE.md'), 'utf8')]
  for (const f of ruleFiles(root)) parts.push(readFileSync(join(root, f), 'utf8'))
  return plain(fold(parts.join('\n')))
}

/** The keys of `before` that `after` (as `ruleTexts` returns it) does not hold. */
export function missingWarnings(before: string, after: string): string[] {
  return warningKeys(before).filter(k => !after.includes(k))
}
