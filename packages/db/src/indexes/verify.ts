import { mongoose } from '../connection.js'
import { GUARD_INDEXES, sameKey } from './guard-indexes.js'
import { NEW_UNIQUE_INDEXES, type NewUniqueIndex } from './unique-indexes.js'

/**
 * FR-29.24: the indexes every model declares, verified after connect.
 *
 * `autoIndex` builds each schema's indexes in the background once a model meets its connection, and nothing awaited
 * those builds or read their errors. A unique index that cannot build over rows that clash is simply absent. Here every
 * model's build (`Model.init()`) is awaited, and each declared index is looked for in the collection: one that is not
 * there is a failure, with the model, the index and the build's reason. Guard indexes (`./guard-indexes.ts`) are
 * flagged apart (FR-29.25, D-7). The server starts regardless; health says what is missing.
 *
 * B46 (FR-20.123): a unique index that waits (`./unique-indexes.ts`) is built here, and only when the API was told that
 * its version is settled ({@link toldSettled}); until then it is said apart (`waiting`), never as a failure.
 * ⚠ As built that is a start of the API told settled: a start held for the confirmation is released later in the same
 * process (`migrations/start.ts#releaseHeld`), which does not call this. The call at the release is left to B51, which
 * changes that file. Until then a waiting index is built at the API's next start told settled, which is safe because no
 * code relies on an index that waits (`unique-indexes.ts`, and `integration/waiting-index.flow.test.ts`).
 */
export interface IndexFailure {
  model: string
  index: string
  reason: string
  /** What the index guards, when it is a guard index (FR-29.25). */
  guards?: string
}

export interface IndexReport {
  checkedAt: Date
  models: number
  failures: IndexFailure[]
  /** B46: the unique indexes that wait for the version to be settled, not built yet because it is not. */
  waiting: Array<{ model: string; index: string }>
}

/**
 * B46: whether the supervisor told this API that its version is settled. `LGR_MIGRATIONS_CONTRACT=hold` says it is not
 * (`migration_hold.rs#decide`: watched, confirmed and not settled, or a state it cannot read), and so does a value this
 * API does not know, as `migrations/start.ts#startModeFromEnv` reads it. `try`, or no word at all (lgrai.app, a
 * development server, where nothing goes back), is settled.
 */
export function toldSettled(env: Record<string, string | undefined> = process.env): boolean {
  const said = env.LGR_MIGRATIONS_CONTRACT?.trim()
  return !said || said === 'try'
}

let last: IndexReport | null = null

/** The last verification's report, or null before the first. */
export function lastIndexReport(): IndexReport | null {
  return last
}

const nameOf = (key: Record<string, unknown>) => Object.entries(key).map(([k, v]) => `${k}_${v}`).join('_')

/**
 * Await every model's index build and report what is missing. Never throws. `settled` (B46): whether to build the unique
 * indexes that wait, by default what the supervisor told this API ({@link toldSettled}); `declared`: their declarations.
 */
export async function verifyIndexes(opts: { models?: string[]; settled?: boolean; declared?: readonly NewUniqueIndex[] } = {}): Promise<IndexReport> {
  const names = opts.models ?? mongoose.modelNames()
  const settled = opts.settled ?? toldSettled()
  const declared = opts.declared ?? NEW_UNIQUE_INDEXES
  const failures: IndexFailure[] = []
  const waiting: IndexReport['waiting'] = []
  for (const name of names) {
    const model = mongoose.model(name)
    let reason = ''
    try {
      await model.init()
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e)
    }
    // B46: what waits for settled, which `init()` (autoIndex) never builds: built now, or said apart.
    const waits = model.schema.indexes().filter(([fields, options]) =>
      (options as { _autoIndex?: boolean } | undefined)?._autoIndex === false &&
      declared.some(d => d.release === 'waits' && d.model === name && sameKey(d.key, fields as Record<string, unknown>)))
    for (const [fields, options] of waits) {
      const key = fields as Record<string, 1 | -1>
      if (!settled) {
        waiting.push({ model: name, index: (options as { name?: string })?.name ?? nameOf(key) })
        continue
      }
      const { _autoIndex: _, background: __, ...createOptions } = options as Record<string, unknown>
      try {
        await model.collection.createIndex(key, createOptions)
      } catch (e) {
        reason ||= e instanceof Error ? e.message : String(e)
      }
    }
    let existing: Array<{ key: Record<string, unknown> }> = []
    try {
      existing = (await model.collection.indexes()) as Array<{ key: Record<string, unknown> }>
    } catch (e) {
      // A collection that does not exist yet has no indexes to read; its build made none either.
      const code = (e as { codeName?: string })?.codeName
      if (code !== 'NamespaceNotFound') reason ||= e instanceof Error ? e.message : String(e)
    }
    for (const [fields, options] of model.schema.indexes()) {
      const key = fields as Record<string, unknown>
      if (Object.values(key).some(v => v === 'text')) continue
      if (!settled && waits.some(([w]) => sameKey(w as Record<string, unknown>, key))) continue
      if (existing.some(ix => sameKey(ix.key, key))) continue
      // No collection yet: nothing clashes, the index is made with the first write.
      if (!existing.length && !reason) continue
      const index = (options as { name?: string })?.name ?? nameOf(key)
      const guard = GUARD_INDEXES.find(g => g.model === name && sameKey(g.key, key))
      failures.push({ model: name, index, reason: reason || 'not built', ...(guard ? { guards: guard.guards } : {}) })
    }
  }
  last = { checkedAt: new Date(), models: names.length, failures, waiting }
  return last
}
