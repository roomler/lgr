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
  /**
   * #1448 mend 1: the index that holds this one's NAME with another key or other options, or (mend 2) that has its key
   * and options but another expiry (its name, key and options as text). No build makes the declared one while it is
   * there (MongoDB refuses at once and builds nothing): it needs an operator, who drops it. Absent when the declared
   * index is simply not built.
   */
  conflict?: string
}

export interface IndexReport {
  checkedAt: Date
  models: number
  failures: IndexFailure[]
  /** B46: the unique indexes that wait for the version to be settled, not built yet because it is not. */
  waiting: Array<{ model: string; index: string }>
  /**
   * #1448 (B51): the declared indexes a build would still make over documents after this verification ({@link
   * missingDeclaredIndexes}). While any is listed, the next version's standby fails its check and its serve refuses, so
   * every update of this server takes the restart route (row 7) until it builds: the status and the sys-admin health say
   * so here. Null when it could not be read.
   */
  wouldBuild: Array<{ model: string; index: string }> | null
  /**
   * #1448 mend 1: the declared indexes whose NAME an index of another key or other options holds, or (mend 2) whose key
   * and options an index of another expiry has ({@link declaredIndexGaps}): no build makes them, so they refuse no
   * serve, but each needs an operator, who drops that index (`conflict`). In `failures` too. Null when it could not be
   * read.
   */
  conflicts: IndexConflict[] | null
}

/**
 * #1448 mend 1: a declared index whose name another index holds, or (mend 2) whose key and options another index has
 * with another expiry: `taken` is that index (name, key, options).
 */
export interface IndexConflict {
  model: string
  index: string
  taken: string
  /** What the operator does. */
  needs: string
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

type DeclaredSpec = { key: Record<string, unknown> } & Record<string, unknown>

/** Whether one existing index has a declared one's key (a text index's is stored as `_fts`/`_ftsx`). */
function keyAsDeclared(ix: ExistingIndex, spec: DeclaredSpec): boolean {
  const text = Object.values(spec.key).some(v => v === 'text')
  return text ? ix.key._fts === 'text' : sameKey(ix.key, spec.key)
}

/** Whether one existing index has each field of the collation a declared one gives (none declared: any). */
function collationAsDeclared(ix: ExistingIndex, spec: DeclaredSpec): boolean {
  const collation = spec.collation as Record<string, unknown> | undefined
  if (!collation) return true
  const has = (ix.collation ?? {}) as Record<string, unknown>
  return Object.entries(collation).every(([k, v]) => canonical(has[k]) === canonical(v))
}

/** Whether one existing index is a declared one: its key, every option in {@link ENFORCING}, a declared collation. */
function enforcesAsDeclared(ix: ExistingIndex, spec: DeclaredSpec): boolean {
  return keyAsDeclared(ix, spec) && ENFORCING.every(o => sameOption(o, spec[o], ix[o])) && collationAsDeclared(ix, spec)
}

/**
 * #1448 mend 2: whether one existing index is a declared one but for its expiry: its key, `unique`, `sparse`,
 * `partialFilterExpression` and collation the same (a collation on either side, the same on both), and its
 * `expireAfterSeconds` another or missing on one side. MongoDB 7.0 counts the two as one index ("an equivalent index
 * already exists with a different name and options", error 85) and builds nothing, under any name; any other option
 * that differs makes a second index, which it builds (review 2 of #1450, `rv2-options`).
 */
function differsOnlyInExpiry(ix: ExistingIndex, spec: DeclaredSpec): boolean {
  if (!keyAsDeclared(ix, spec) || sameOption('expireAfterSeconds', spec.expireAfterSeconds, ix.expireAfterSeconds)) return false
  if (!ENFORCING.every(o => o === 'expireAfterSeconds' || sameOption(o, spec[o], ix[o]))) return false
  const has = ix.collation as Record<string, unknown> | undefined
  return spec.collation ? collationAsDeclared(ix, spec) : !has || has.locale === 'simple'
}

/** An existing index as text, for an operator: its name, key and what it enforces. */
function describeIndex(ix: ExistingIndex): string {
  const options = Object.fromEntries([...ENFORCING, 'collation'].filter(o => ix[o] !== undefined).map(o => [o, ix[o]]))
  return `${ix.name} ${canonical(ix.key)}${Object.keys(options).length ? ` ${canonical(options)}` : ''}`
}

/**
 * #1448 (B51): whether a declared index (`spec`, as {@link declaredIndexSpecs} makes it) is in the collection: ANY index of
 * its key and every option that changes what it enforces ({@link ENFORCING}; a collation it declares, field by field).
 * Never by the key alone: a key declared twice, plain and unique-partial, was there for both once one of them was. A text
 * index's key is stored as `_fts`/`_ftsx`.
 *
 * ⚠ Not by its NAME (#1448 mend 1): the same key and options under another name enforce the same, and MongoDB refuses to
 * build them again under the declared name (error 85, `IndexOptionsConflict`), building nothing: such an index is there.
 */
export function declaredIndexThere(existing: readonly ExistingIndex[], spec: DeclaredSpec): boolean {
  return existing.some(ix => enforcesAsDeclared(ix, spec))
}

/**
 * #1448 mend 1: what a build of a declared index that is not there would do. `wouldBuild`: its name is free and no
 * index differs from it only in its expiry, so `createIndex` builds it (over documents, with no bound on how long).
 * `conflict`: `createIndex` fails at once and builds nothing, so an operator drops the index in the way (`taken`): one
 * of another key or other options that holds its name (`by: 'name'`, error 85 or 86), or (mend 2) one under another name
 * that is the declared index but for its `expireAfterSeconds`, another or missing on one side (`by: 'expiry'`, error 85,
 * {@link differsOnlyInExpiry}). Null when the index is there ({@link declaredIndexThere}).
 */
export function declaredIndexGap(existing: readonly ExistingIndex[], spec: DeclaredSpec):
  { kind: 'wouldBuild' } | { kind: 'conflict'; by: 'name' | 'expiry'; taken: string } | null {
  if (declaredIndexThere(existing, spec)) return null
  const name = typeof spec.name === 'string' ? spec.name : nameOf(spec.key)
  const holder = existing.find(i => i.name === name)
  if (holder) return { kind: 'conflict', by: 'name', taken: describeIndex(holder) }
  const otherExpiry = existing.find(ix => differsOnlyInExpiry(ix, spec))
  if (otherExpiry) return { kind: 'conflict', by: 'expiry', taken: describeIndex(otherExpiry) }
  return { kind: 'wouldBuild' }
}

/** What an operator does about a conflict ({@link IndexConflict}). */
const NEEDS_OPERATOR = 'needs an operator: drop it'

/**
 * B51 step 3: build every index the models declare, but the unique ones that wait for settled, as a start that serves
 * builds them when its models meet the connection (`autoIndex`). For an API that stood by (`connection.ts#connectDB({
 * readOnly })`), whose models met a connection that built none, and whose `init()` Mongoose never makes again: called by
 * its serve, before its word, after `connection.ts#buildFromNowOn`. What did not build is returned, and said again by the
 * verification its schedulers run. Never throws.
 *
 * ⚠ Bounded only because the standby's check ({@link missingDeclaredIndexes}) passed: every index this builds exists
 * already, and `createIndexes` of one that exists is a round trip. A build over a collection of the shop's documents is
 * minutes, and the serve has 30 s (row 10). One there under another name, or whose name another index holds, or that
 * another index has but for its expiry (a conflict, #1448 mends 1 and 2), is refused at once and builds nothing (one command fails whole, then each is tried alone).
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
 * them) that is not in a collection holding documents and whose name is free ({@link declaredIndexGaps}' `wouldBuild`).
 * A standby's check of itself (`api/src/front/standby.ts#checkSelf`) fails on any: its serve would build it inside the
 * handover's 30 s with no bound on how long (an index over 600 000 documents is seconds to minutes), so that version is
 * switched to by a restart (row 7), as when a step waits.
 *
 * Read after the standby's run of the marked steps (`migrateAtStart`, before its control socket answers), so an index a
 * marked step builds (the way a new version's plain index is built, `connection.ts#connectDB`) is there, not listed. A
 * collection that does not exist, or holds nothing, is not listed: its build is at once. An index is there by its key
 * and what it enforces, under any name ({@link declaredIndexThere}, #1448). One whose name another index holds, or that
 * another index has but for its expiry, is a conflict, not listed here: no build makes it, so it refuses no serve. Throws when the database cannot be read.
 *
 * ⚠ The serve runs it again before it writes anything (`api/src/front/standby.ts#serve`, its `indexCheck`): the
 * supervisor's status may be 10 s old, and an index dropped meanwhile would be built inside the 30 s.
 */
export async function missingDeclaredIndexes(o: { models?: string[] } = {}): Promise<Array<{ model: string; index: string }>> {
  return (await declaredIndexGaps(o)).wouldBuild
}

/**
 * #1448 mend 1: each declared index that is not there, said apart by what a build of it would do ({@link
 * declaredIndexGap}): `wouldBuild`, over a collection that holds documents ({@link missingDeclaredIndexes}); and
 * `conflicts`, its name held by an index of another key or other options, or (mend 2) its key and options held by an
 * index of another expiry, in any collection that exists: no build makes it, and it needs an operator. Throws when the database cannot be read.
 */
export async function declaredIndexGaps(o: { models?: string[] } = {}): Promise<{ wouldBuild: Array<{ model: string; index: string }>; conflicts: IndexConflict[] }> {
  const wouldBuild: Array<{ model: string; index: string }> = []
  const conflicts: IndexConflict[] = []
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
    let holdsDocuments: boolean | undefined
    for (const spec of specs) {
      const gap = declaredIndexGap(existing, spec)
      if (!gap) continue
      const given = (spec as Record<string, unknown>).name
      const index = typeof given === 'string' ? given : nameOf(spec.key)
      const id = `${model.collection.collectionName}/${index}`
      if (seen.has(id)) continue
      if (gap.kind === 'conflict') {
        seen.add(id)
        conflicts.push({ model: name, index, taken: gap.taken, needs: NEEDS_OPERATOR })
        continue
      }
      holdsDocuments ??= (await model.collection.estimatedDocumentCount()) > 0
      if (!holdsDocuments) continue
      seen.add(id)
      wouldBuild.push({ model: name, index })
    }
  }))
  const order = (a: { model: string; index: string }, b: { model: string; index: string }) => `${a.model}/${a.index}`.localeCompare(`${b.model}/${b.index}`)
  return { wouldBuild: wouldBuild.sort(order), conflicts: conflicts.sort(order) }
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
      // #1448: by its key and what it enforces, under any name: a key declared twice is not there for both once one of
      // them is.
      const gap = declaredIndexGap(existing, { ...asked, key })
      if (!gap) continue
      // No collection yet: nothing clashes, the index is made with the first write.
      if (!existing.length && !reason) continue
      const index = (options as { name?: string })?.name ?? nameOf(key)
      const guard = asked.unique ? GUARD_INDEXES.find(g => g.model === name && sameKey(g.key, key)) : undefined
      // #1448 mends 1 and 2: its name held by another index, or its key and options by one of another expiry: no build
      // makes it, whatever the build said; an operator drops that index.
      const conflict = gap.kind === 'conflict'
        ? { reason: `${NEEDS_OPERATOR}: ${gap.by === 'name' ? 'its name is held by another index' : 'another index has its key and options but another expiry'} (${gap.taken}), so no build makes it`, conflict: gap.taken }
        : { reason: reason || 'not built' }
      failures.push({ model: name, index, ...conflict, ...(guard ? { guards: guard.guards } : {}) })
    }
  }
  // #1448: what a standby of the next version would refuse on, and what needs an operator, said where the supervisor and
  // the sys-admin read (B51).
  const gaps = await declaredIndexGaps({ models: names }).catch(() => /* cannot say: said as null */ null)
  last = { checkedAt: new Date(), models: names.length, failures, waiting, wouldBuild: gaps?.wouldBuild ?? null, conflicts: gaps?.conflicts ?? null }
  return last
}
