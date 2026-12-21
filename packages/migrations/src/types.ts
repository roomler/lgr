/**
 * A data migration (FR-20.19): a change a release needs in the data, shipped in the codebase and
 * run by every node, instead of a `scripts/migrate-*.ts` someone runs by hand. A master has no
 * operator to run one.
 *
 * ⚠ Rules every migration follows:
 * - **Idempotent.** Running it twice changes nothing the second time. AC 8 runs every registered
 *   migration twice on a seeded database and compares.
 * - **Expand, then contract, across one release.** It only adds what the new code reads, and the
 *   previous release keeps working on the result (FR-20.20: a binary rollback must not meet data it
 *   cannot read). Removing the old shape is a later migration.
 * - **Never edited once released.** The runner records a checksum of the migration's file and
 *   refuses to start if an applied migration's code changed. A fix is a new migration.
 * - **Scoped by `ctx.orgFilter`** when it touches org data, so a node migrates only its own orgs.
 * - **Convergent.** Run again after the previous release has written more data, it treats that data
 *   as it treated the rest. A master whose update failed its confirmation goes back to the version
 *   before, which writes in the old shape again, and the next update applies again what the failed
 *   one applied (#980, `RunOptions.failedVersions`).
 * - **A contract step is named in the registry's `CONTRACT`**: one that removes what an earlier
 *   release reads, declares or writes (a field, an index, a collection). A master holds those while
 *   an update is watched (#980). Nothing outside that list may depend on a step in it.
 */
export interface Migration {
  /** `NNNN-kebab-name`. The registry runs them in this order; ids are never reused. */
  id: string
  /** One line: what it changes and why. */
  description: string
  up(ctx: MigrationContext): Promise<void>
  /**
   * What `up` would do, a line per change, writing nothing: `bun run migrate --dry-run`. Optional: a
   * migration that decides per org has an answer worth reading before it runs, and a schema change
   * does not.
   */
  preview?(ctx: MigrationContext): Promise<string[]>
  /**
   * The SHA-256 of the migration's file (`fingerprints.json`, attached by the registry). The
   * runner's checksum is taken over it, never over `up`, which a bundle prints differently. A
   * migration without one (a test's) is checksummed over `up` as before.
   */
  fingerprint?: string
  /**
   * #980: a contract step (the registry's `CONTRACT`, attached like `fingerprint`, so a released
   * file never changes). Held while an update is watched, applied once it is confirmed.
   */
  contract?: boolean
  /**
   * B51: marked as safe beside the version before (the registry's `BESIDE`, attached like `contract`). It adds and
   * never changes what the version before reads, so an API that stands by beside that version runs it, and runs it
   * once more as it begins to serve, over what was written since: `MigrationContext.since`.
   */
  beside?: boolean
}

export interface MigrationContext {
  /**
   * The native driver's database: migrations run before models matter, and bypass their hooks.
   *
   * ⚠ Untyped on purpose (#797). It was `Db` from `'mongodb'`, which this package cannot resolve (it
   * does not depend on the driver), so the type checker read it as `any` all along. The driver's
   * real type (`mongo.Db` from mongoose, as `runner.ts` uses) raises errors inside RELEASED
   * migrations (0004 TS2559, 0017 TS2322), which are never edited: their fingerprints are recorded
   * on every node. So the type migrations see stays what it was. The runner types its own code.
   */
  db: any
  log: (message: string, extra?: Record<string, unknown>) => void
  /**
   * Merge into every org-data filter. `{}` today, which is every org. FR-20.5 (plan step P0b-3)
   * narrows it to the orgs whose home is this node, so a master never rewrites mirrored data.
   */
  orgFilter: Record<string, unknown>
  /**
   * B51: set only for a step marked `beside` that has run before: the time from which the documents it treats were
   * written, its last run's beginning less the runner's margin (`runner.ts#WRITE_LAG_MS`). The step finds them by an
   * index that holds a time field, from this time on, and never by a scan of the collection: the second run, in the
   * handover's hold, takes seconds however long the first took. Unset: the whole collection, as at a first run.
   */
  since?: Date
  /**
   * B51: set with `since`: the filter of what was written since, to merge into the step's own: the time field the step
   * names (`updatedAt` when it names none) from `since` on, OR an `_id` built from `since` on. The second catches an
   * insert of the version before that stamped no time field (a raw driver insert): its `ObjectId` was stamped as the
   * document was built (a string `_id` carries no time, and is not caught). Both are indexed, so the database takes each
   * by its index. An update that stamps nothing is caught by neither: see `runner.ts#WRITE_LAG_MS`.
   */
  sinceFilter?: (field?: string) => Record<string, unknown>
}

/** A row of `_migrations`. `_id` is the migration id. */
export interface MigrationRecord {
  _id: string
  description: string
  appliedAt: Date
  durationMs: number
  appVersion: string
  checksum: string
  /**
   * #980: the earlier runs of a step applied again, oldest first: the version that applied it,
   * which then failed its confirmation, and when it did.
   */
  earlier?: Array<{ appVersion: string; appliedAt: Date }>
  /**
   * B51: when the last run of a step marked `beside` began, which the next one is bounded by (`MigrationContext.since`).
   * Written by a standby's run (`RunOptions.standby`), and by any run that takes an unfinished record again.
   */
  ranFrom?: Date
  /**
   * B51: the FINISH mark of a step marked `beside`: an API carrying it began to serve (`runner.ts#finishMarked`, after
   * its word), or a normal run applied it, whose API serves next. A record with `ranFrom` and none is unfinished, and any
   * later run takes it again from `ranFrom` (`runner.ts#unfinished`); one with it is never run again (but by #980's
   * `failedVersions`). ⚠ Expand-then-contract: a version from before B51 does not know `ranFrom` or this field, and
   * reads a record by its id, checksum and `appVersion` alone: it never runs a step it does not know, and a marked step
   * it does know (released before it) it reads as applied, as it reads every record.
   */
  finishedAt?: Date
}
