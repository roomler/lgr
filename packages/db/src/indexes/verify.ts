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
 * B51: and at the supervisor's release of a start held for the confirmation, later in the same process
 * (`migrations/start.ts#releaseHeld`, its `afterRelease`, which `unified.ts` gives `verifyIndexes({ settled: true })`).
 *
 * B51 step 3: an API that stood by connected without building an index ({@link buildDeclaredIndexes}).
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
  /**
   * #1448 (B51): the declared indexes still missing over documents after this verification ({@link
   * missingDeclaredIndexes}). While any is listed, the next version's standby fails its check, so every update of this
   * server takes the restart route (row 7) until it builds: the status and the sys-admin health say so here. Null when it
   * could not be read.
   */
  refuseHandover: Array<{ model: string; index: string }> | null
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

/**
 * What a model's `init()` builds, as `createIndexes` specs: every declared index but one that says `_autoIndex: false`
 * (a unique index that waits for settled, B46), made as {@link verifyIndexes} makes one that waits.
 */
export function declaredIndexSpecs(model: Pick<mongoose.Model<unknown>, 'schema'>) {
  return model.schema.indexes().flatMap(([fields, options]) => {
    const { _autoIndex, background: _, ...createOptions } = (options ?? {}) as Record<string, unknown>
    return _autoIndex === false ? [] : [{ ...createOptions, key: fields as Record<string, 1 | -1> }]
  })
}

/** An index as `collection.indexes()` lists it. */
type ExistingIndex = { name?: string; key: Record<string, unknown> } & Record<string, unknown>

/**
 * The options of an index that change what it holds or refuses: two indexes of one key that differ in one of them are
 * two indexes (a collection may hold the same key plain and unique-partial, `vatregisterentries`, `possessions`).
 */
const ENFORCING = ['unique', 'sparse', 'partialFilterExpression', 'expireAfterSeconds'] as const

/** One value of an index's options, as `collection.indexes()` gives it back: in key order, an id or a date as text. */
const canonical = (v: unknown): string => JSON.stringify(v ?? null)

/** Whether an option is set the same way: `unique: false` is no `unique`, as the server stores it. */
function sameOption(name: (typeof ENFORCING)[number], declared: unknown, existing: unknown): boolean {
  if (name === 'unique' || name === 'sparse') return !!declared === !!existing
  if (name === 'expireAfterSeconds') return (declared === undefined ? undefined : Number(declared)) === (existing === undefined ? undefined : Number(existing))
  return canonical(declared) === canonical(existing)
}

/**
 * #1448 (B51): whether a declared index (`spec`, as {@link declaredIndexSpecs} makes it) is in the collection: an index of
 * its NAME (the one it declares, or the server's default for its key), its key, and every option that changes what it
 * enforces ({@link ENFORCING}; a collation it declares, field by field). Never by the key alone: a key declared twice,
 * plain and unique-partial, was there for both once one of them was. A text index's key is stored as `_fts`/`_ftsx`.
 */
export function declaredIndexThere(existing: readonly ExistingIndex[], spec: { key: Record<string, unknown> } & Record<string, unknown>): boolean {
  const name = typeof spec.name === 'string' ? spec.name : nameOf(spec.key)
  const ix = existing.find(i => i.name === name)
  if (!ix) return false
  const text = Object.values(spec.key).some(v => v === 'text')
  if (text ? ix.key._fts !== 'text' : !sameKey(ix.key, spec.key)) return false
  if (!ENFORCING.every(o => sameOption(o, spec[o], ix[o]))) return false
  const collation = spec.collation as Record<string, unknown> | undefined
  if (collation) {
    const has = (ix.collation ?? {}) as Record<string, unknown>
    if (!Object.entries(collation).every(([k, v]) => canonical(has[k]) === canonical(v))) return false
  }
  return true
}

/**
 * B51 step 3: build every index the models declare, but the unique ones that wait for settled, as a start that serves
 * builds them when its models meet the connection (`autoIndex`). For an API that stood by (`connection.ts#connectDB({
 * readOnly })`), whose models met a connection that built none, and whose `init()` Mongoose never makes again: called by
 * its serve, before its word, after `connection.ts#buildFromNowOn`. What did not build is returned, and said again by the
 * verification its schedulers run. Never throws.
 *
 * ⚠ Bounded only because the standby's check ({@link missingDeclaredIndexes}) passed: every index this builds exists
 * already, and `createIndexes` of one that exists is a round trip. A build over a collection of the shop's documents is
 * minutes, and the serve has 30 s (row 10).
 */
export async function buildDeclaredIndexes(o: { models?: string[] } = {}): Promise<Array<{ model: string; reason: string }>> {
  const failed: Array<{ model: string; reason: string }> = []
  const build = async (name: string) => {
    const model = mongoose.model(name)
    const specs = declaredIndexSpecs(model)
    if (!specs.length) return
    try {
      // One command for the collection: an index that exists already costs nothing, so on the database the version
      // before kept, this is a round trip a collection (the serve has 30 s, row 10).
      await model.collection.createIndexes(specs)
    } catch {
      // Which of them did not build, one by one.
      for (const { key, ...createOptions } of specs) {
        try {
          await model.collection.createIndex(key, createOptions)
        } catch (e) {
          failed.push({ model: name, reason: e instanceof Error ? e.message : String(e) })
        }
      }
    }
  }
  const names = [...(o.models ?? mongoose.modelNames())]
  // A few collections at a time: a small machine's database is not asked for all of them at once.
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let name = names.shift(); name !== undefined; name = names.shift()) await build(name)
  }))
  return failed
}

/**
 * B51 mend 1: what the serve's {@link buildDeclaredIndexes} would BUILD, read only: each declared index (as that builds
 * them) that is not in a collection holding documents. A standby's check of itself (`api/src/front/standby.ts#checkSelf`)
 * fails on any: its serve would build it inside the handover's 30 s with no bound on how long (an index over 600 000
 * documents is seconds to minutes), so that version is switched to by a restart (row 7), as when a step waits.
 *
 * Read after the standby's run of the marked steps (`migrateAtStart`, before its control socket answers), so an index a
 * marked step builds (the way a new version's plain index is built, `connection.ts#connectDB`) is there, not listed. A
 * collection that does not exist, or holds nothing, is not listed: its build is at once. An index is there only with its
 * name, its key and what it enforces ({@link declaredIndexThere}, #1448). Throws when the database cannot be read.
 *
 * ⚠ The serve runs it again before it writes anything (`api/src/front/standby.ts#serve`, its `indexCheck`): the
 * supervisor's status may be 10 s old, and an index dropped meanwhile would be built inside the 30 s.
 */
export async function missingDeclaredIndexes(o: { models?: string[] } = {}): Promise<Array<{ model: string; index: string }>> {
  const missing: Array<{ model: string; index: string }> = []
  // A discriminator shares its base model's collection: each collection's index is said once.
  const seen = new Set<string>()
  await Promise.all((o.models ?? mongoose.modelNames()).map(async name => {
    const model = mongoose.model(name)
    const specs = declaredIndexSpecs(model)
    if (!specs.length) return
    let existing: ExistingIndex[]
    try {
      existing = (await model.collection.indexes()) as ExistingIndex[]
    } catch (e) {
      if ((e as { codeName?: string })?.codeName === 'NamespaceNotFound') return
      throw e
    }
    if ((await model.collection.estimatedDocumentCount()) === 0) return
    for (const spec of specs) {
      // #1448: by its name, key and what it enforces, never by the key alone (`declaredIndexThere`).
      if (declaredIndexThere(existing, spec)) continue
      const given = (spec as Record<string, unknown>).name
      const index = typeof given === 'string' ? given : nameOf(spec.key)
      const id = `${model.collection.collectionName}/${index}`
      if (seen.has(id)) continue
      seen.add(id)
      missing.push({ model: name, index })
    }
  }))
  return missing.sort((a, b) => `${a.model}/${a.index}`.localeCompare(`${b.model}/${b.index}`))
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
    const all = model.schema.indexes()
    const waits = all.filter(([fields, options]) =>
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
    let existing: ExistingIndex[] = []
    try {
      existing = (await model.collection.indexes()) as ExistingIndex[]
    } catch (e) {
      // A collection that does not exist yet has no indexes to read; its build made none either.
      const code = (e as { codeName?: string })?.codeName
      if (code !== 'NamespaceNotFound') reason ||= e instanceof Error ? e.message : String(e)
    }
    for (const entry of all) {
      const [fields, options] = entry
      const key = fields as Record<string, unknown>
      if (Object.values(key).some(v => v === 'text')) continue
      const { _autoIndex: _, background: __, ...asked } = (options ?? {}) as Record<string, unknown>
      // The one that waits, not another index of its key (#1448).
      if (!settled && waits.includes(entry)) continue
      // #1448: by its name, key and what it enforces: a key declared twice is not there for both once one of them is.
      if (declaredIndexThere(existing, { ...asked, key })) continue
      // No collection yet: nothing clashes, the index is made with the first write.
      if (!existing.length && !reason) continue
      const index = (options as { name?: string })?.name ?? nameOf(key)
      const guard = asked.unique ? GUARD_INDEXES.find(g => g.model === name && sameKey(g.key, key)) : undefined
      failures.push({ model: name, index, reason: reason || 'not built', ...(guard ? { guards: guard.guards } : {}) })
    }
  }
  // #1448: what a standby of the next version would list, said where the supervisor and the sys-admin read (B51).
  const refuseHandover = await missingDeclaredIndexes({ models: names }).catch(() => /* cannot say: said as null */ null)
  last = { checkedAt: new Date(), models: names.length, failures, waiting, refuseHandover }
  return last
}
