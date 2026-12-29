/**
 * FR-13.31–13.37 (#24) — restore from a bundle. The most destructive thing this product does.
 *
 * ⚠ SERVER-ONLY. Reads the uploads PV and writes every tenant-scoped collection.
 *
 * The sequence is lifted from the desktop shell, which already solved this problem correctly
 * and is the in-tree precedent (`desktop/src-tauri/src/archive.rs:78-146`): verify the format,
 * verify the integrity, take a safety copy, write, verify again, roll back from the safety
 * copy on any failure. `archive.rs:120-133` renames the live database to `.pre-restore` and
 * renames it BACK if the install fails; everything below is that idea against MongoDB.
 *
 * Four hazards this file exists to prevent, each of which is invisible until it is expensive:
 *
 *  1. **Numbering that moves backwards** (FR-13.35). A bundle three weeks old carries a
 *     `Sequence.lastNumber` three weeks behind. Writing it back reissues invoice numbers that
 *     are already in customers' hands and breaks the per-family continuity the NRA expects
 *     (and that FR-11's digest checks nightly). Every writing path clamps to
 *     `max(live, bundle)` and reports the clamp — never the bundle's value, never silently.
 *  2. **Rows nothing can see** (FR-13.32). A bundle carries its origin `orgId`. Restore it
 *     into another org unchanged and `tenantPlugin` filters every one of those documents out
 *     of every query: data that exists, occupies the PV, rides along in every future backup,
 *     and appears nowhere in the UI. Refused unless remap is asked for explicitly.
 *  3. **Deleting issued fiscal documents** (FR-13.36). Наредба Н-18 / Приложение 29 forbid it
 *     (`docs/supto/COMPLIANCE-CHECKLIST.md` rows 21–24). Replace is blocked outright for an
 *     org with an active `FiscalDevice` or a `locked` fiscal year in range. Merge, which can
 *     only ever insert, stays available — and Merge is what the common real need
 *     ("something was deleted by mistake") actually wants.
 *  4. **A restore that half-happened** (FR-13.34). A mandatory, VERIFIED safety bundle is
 *     taken first; a failure part-way rolls back from it and says so.
 *
 * ⚠ Inspect writes nothing. Not "writes almost nothing" — the mode exists so an operator can
 * see the diff before choosing, and FR-13.33 makes running it a precondition of both writing
 * modes. `applyRestore` will not act on a bundle this process has not inspected.
 */

import { planPersonalDataRestore } from '../personal-data/restore.js'
import { join, resolve, sep } from 'node:path'
import { rm, stat } from 'node:fs/promises'
import { config, nodeRole } from 'config'
import { mongoose } from 'db/connection'
import { assertHomeIsHere } from 'db/home/home'
import { lockLegalSeries, replaceRefusedHere } from '../home/series-lock.service.js'
import { BackupRun, FiscalDevice, FiscalYear, Identity, Invoice, Org, RestoreRun, type IRestoreRun } from 'db/models'
import { logger } from '../../logger/logger.js'
import { createAuditEntry } from '../audit-log.service.js'
import {
  PEOPLE_MODEL, buildBundle, bundledRows, bundleDir, shaOfFile, tenantCollections, bundleExclusion,
} from './backup-bundle.service.js'
import { BUNDLE_FORMAT, type BackupBundleManifest } from './backup-bundle.types.js'
import { assertRoomForFiles, assertUploadedSidecar, buildFilesSidecar, restoreFilesSidecar, verifyFilesSidecar } from './backup-files.service.js'
import { normalizeStored } from '../files/stored-path.js'
import { copyCashRegisterOrg } from '../cash-register/copy-org.js'
import { hashDoc } from './row-hash.js'
import { rewritten } from './restore-remap.js'
import { openBundle, ReaderEndedError, type OpenedBundle } from './bundle-rows.js'
import { inTurn, personOf, timeFor } from './restore-queue.js'
import { asKept } from './restore-report.js'
import { roomForRows, withinSafetyRoom } from './backup-room.js'
import { filesBundlesOf, pruneRestoreHalves, pruneSafety } from './backup-uploads.js'
import { countDangling } from './restore-dangling.js'
import { insertDocs, putBack } from './restore-insert.js'
import { assertOnlyRestore, keepAlive } from './restore-alive.js'
import { assertBounded, boundedPeople, boundsWarnings, isOrgSection, keptWarning, liveInviteCodes, membershipWarnings, rowsToWrite, sectionKept, untrustedPlan, withoutCredentials } from './restore-bounds.js'

/** #1729: zstd's level for the copy a restore waits for: 19, the nightly's, is most of a restore's time over a large org. */
const SAFETY_LEVEL = 3

export interface RestoreSourceRef {
  type: 'run' | 'path' | 'upload'
  /** A `BackupRun._id` — the org's own listed bundle, restored without a browser round trip. */
  runId?: string
  /** A path under the org's backup directory, including `uploads/` and `safety/`. */
  path?: string
}

export interface RestoreActor {
  userId?: string
  email?: string
}

/**
 * Turn a source reference into an absolute path, refusing anything outside the org's own
 * backup tree.
 *
 * ⚠ `path` is operator input that becomes a filesystem read whose CONTENT is then written
 * into the database. The same reasoning as `BUNDLE_DATE_RE` on the create side, one step
 * sharper: there, a bad value wrote a file somewhere odd; here, it chooses which file becomes
 * this organisation's data. `resolve` + prefix comparison, and the org's own directory only —
 * a sys admin may restore org B's bundle into org A, but they do it by uploading it, so that
 * the act is explicit and leaves an artifact, rather than by typing a path across tenants.
 */
export async function resolveSource(
  orgId: string,
  src: RestoreSourceRef,
): Promise<{ absolutePath: string; filename: string; expectedSha?: string; run?: any }> {
  const root = resolve(bundleDir(orgId))

  if (src.type === 'run') {
    if (!src.runId || !mongoose.Types.ObjectId.isValid(src.runId)) {
      throw new Error('no such backup run')
    }
    const run: any = await BackupRun.findOne({ _id: src.runId, orgId }).lean().exec()
    if (!run?.filename) throw new Error('no such backup run')
    // `run.path` carries the subdirectory for out-of-band bundles; `filename` alone would
    // resolve a safety bundle to the wrong directory.
    const absolutePath = run.path
      ? join(config.upload.dir, run.path)
      : join(root, run.filename)
    assertUnder(root, absolutePath)
    return { absolutePath, filename: run.filename, expectedSha: run.sha256, run }
  }

  const raw = String(src.path || '')
  if (!raw) throw new Error('no bundle was named')
  // Accept either an absolute path or one relative to the org's backup directory; both are
  // resolved and then checked, so neither form is trusted.
  const absolutePath = resolve(raw.startsWith(config.upload.dir) ? raw : join(root, raw))
  assertUnder(root, absolutePath)
  await stat(absolutePath)   // a missing file must fail here, not halfway through a restore
  return { absolutePath, filename: absolutePath.split(/[\\/]/).pop() || 'bundle' }
}

function assertUnder(root: string, target: string): void {
  const t = resolve(target)
  if (t !== root && !t.startsWith(root + sep)) {
    throw new Error('refusing a bundle path outside this organisation’s backup directory')
  }
}

/** The bundle's ids as the model holds them. One it cannot hold names no document of it. */
function idsFor(model: mongoose.Model<any>, given: unknown[]): any[] {
  const path: any = model.schema.path('_id')
  return given.flatMap(id => { try { return id == null ? [] : [path.cast(id)] } catch { return [] } })
}

/** The org's live documents among a batch of the bundle's, hashed by `_id`, read through a cursor. */
async function liveHashes(modelName: string, orgId: string, bundled: unknown[]): Promise<Map<string, string>> {
  const model = mongoose.models[modelName]
  const out = new Map<string, string>()
  const ids = model ? idsFor(model, bundled) : []
  if (!ids.length) return out
  for await (const doc of bundledRows(modelName, orgId, ids) as any) out.set(String(doc._id), hashDoc(doc))
  return out
}

/** #1773: how many of these invoices have a line with the cost of its day. For those the bundle has without one: a Replace takes it from them. */
async function costedLive(orgId: string, bundled: unknown[]): Promise<number> {
  const ids = idsFor(Invoice, bundled)
  return ids.length ? Invoice.countDocuments({ orgId, _id: { $in: ids }, 'lines.unitCost': { $type: 'number' } }).exec() : 0
}

/** Which documents of a batch of the bundle's the org has live. */
async function liveIds(modelName: string, orgId: string, docs: any[]): Promise<Set<string>> {
  const model = mongoose.models[modelName]
  const ids = idsFor(model, docs.map(d => d?._id))
  const live = ids.length ? await model.find({ orgId, _id: { $in: ids } }, { _id: 1 }).lean().exec() : []
  return new Set(live.map((d: any) => String(d._id)))
}

/**
 * The live people a bundle names, hashed by `_id` (see `PEOPLE_MODEL`).
 *
 * ⚠ Not `liveHashes`: an identity has no `orgId`, so `find({ orgId })` matches nothing (or, under
 * a non-strict query, EVERY person in the database). The only live people that matter are the ones
 * this bundle carries. Read through the driver so `select: false` does not hide the password,
 * which would make every person look different from their bundled copy.
 */
async function livePeopleHashes(bundled: unknown[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const ids = bundled
    .map(id => String(id ?? ''))
    .filter(id => mongoose.Types.ObjectId.isValid(id))
    .map(id => new mongoose.Types.ObjectId(id))
  if (!ids.length) return out
  for await (const doc of Identity.collection.find({ _id: { $in: ids } }) as any) {
    out.set(String(doc._id), hashDoc(doc))
  }
  return out
}

export interface RestoreOptions {
  mode: 'merge' | 'replace'
  /** FR-13.32 — rewrite `orgId` (and the paths that embed it) onto the target org. */
  remap?: boolean
  /** FR-13.33 — the org's own slug, typed by the operator. Required for Replace. */
  confirmSlug?: string
  /** FR-13.33 — the completed Inspect that authorises this apply. */
  inspectionId: string
  actor?: RestoreActor
  /** FR-13.29 — also put the `docs/` bytes back, when the bundle came with a sidecar. */
  restoreFiles?: boolean
  bounded?: boolean   // FR-13.26 P2: a role-holder's restore (`backup.restore`), not an operator's: `restore-bounds.ts`
}

/**
 * FR-13.33's read-only mode, and the precondition for both writing ones.
 *
 * Writes exactly one document: its own `RestoreRun` row. Every count below is computed from
 * live reads and the bundle, and nothing in a tenant collection is touched — the test for
 * this compares per-collection counts AND the maximum `updatedAt` before and after, because a
 * count is unchanged by an update.
 */
export async function inspectBundle(
  orgId: string,
  src: RestoreSourceRef,
  actor?: RestoreActor,
  opts: { bounded?: boolean } = {},   // FR-13.26 P2: a role-holder's, which reads this org's data only
): Promise<any> {
  const started = Date.now()
  const resolved = await resolveSource(orgId, src)

  const row: any = await RestoreRun.create({
    orgId,
    mode: 'inspect',
    status: 'running',
    source: { type: src.type, runId: src.runId, path: resolved.absolutePath, filename: resolved.filename },
    actorUserId: actor?.userId,
    actorEmail: actor?.email,
    startedAt: new Date(),
  })
  const alive = keepAlive(row._id)
  try {
    return await inTurn(await placeOf(orgId, row._id, actor), () => inspectInTurn({ orgId, actor, opts, started, resolved, row }))
  } catch (e: any) {
    if (e instanceof ReaderEndedError) e.message += '. Nothing was changed'
    await RestoreRun.updateOne({ _id: row._id }, {
      $set: asKept({ status: 'failed', error: e?.message || 'inspect failed', completedAt: new Date() }), $unset: { ahead: 1 },
    }).exec()
    throw e
  } finally {
    alive.stop()
  }
}

/** A run's place in line, and its row, which says how many are before it for as long as it waits. */
async function placeOf(orgId: string, runId: unknown, actor?: RestoreActor) {
  return {
    orgId,
    person: await personOf(orgId, actor),
    moved: (ahead: number) => void RestoreRun.updateOne({ _id: runId, status: 'running' }, ahead ? { $set: { ahead } } : { $unset: { ahead: 1 } }).exec()
      .catch((e: any) => logger.warn({ runId: String(runId), err: e?.message }, 'A restore could not write its place in line')),
  }
}

/** Everything a run does is done by then, or its bundle is no longer read and it ends as one that failed. */
const boundTime = (rows: OpenedBundle) => rows.endsAt(performance.now() + timeFor({ bytes: rows.bytes, rows: rows.names().reduce((n, name) => n + rows.count(name), 0) }))

/** What an inspection and a restore begin with: the bundle, and the row that tells of the run. */
interface Begun { orgId: string; started: number; resolved: Awaited<ReturnType<typeof resolveSource>>; row: any }

async function inspectInTurn({ orgId, actor, opts, started, resolved, row }: Begun & { actor?: RestoreActor; opts: { bounded?: boolean } }): Promise<any> {
  // FR-13.31 step 1 — integrity BEFORE anything else. A bundle whose own manifest does not
  // reproduce is not evidence of anything, and one flipped byte must stop the process here,
  // not at the first insert.
  const rows = await openBundle(resolved.absolutePath, { expectedSha: resolved.expectedSha })
  try {
    boundTime(rows)
    const { manifest } = rows
    const warnings: string[] = []

    // FR-13.31 step 3 — the version gate. A bundle written by NEWER code can carry fields and
    // shapes this deployment does not understand; an older one is a normal, expected thing to
    // restore. So: refuse forward, warn backward, and say which is which.
    const runningTag = process.env.LGR_IMAGE_TAG || process.env.IMAGE_TAG || 'unknown'
    if (manifest.schemaVersion !== BUNDLE_FORMAT) {
      throw new Error(
        `bundle schema ${manifest.schemaVersion} is not ${BUNDLE_FORMAT} — this deployment cannot read it`,
      )
    }
    if (manifest.appImageTag && runningTag !== 'unknown' && manifest.appImageTag !== runningTag) {
      warnings.push(
        `the bundle was written by image ${manifest.appImageTag}; this deployment runs ${runningTag}`,
      )
    }
    if (runningTag === 'unknown') {
      // Worth saying out loud: the comparison FR-13.31 asks for cannot happen at all until
      // `LGR_IMAGE_TAG` is set in the prod configmap.
      warnings.push('LGR_IMAGE_TAG is not set on this deployment, so the version check could not run')
    }

    // FR-13.32 — stated, not enforced, at Inspect time: seeing the mismatch is the whole
    // point of a read-only mode. `applyRestore` is where it becomes a refusal.
    const crossOrg = String(manifest.orgId) !== String(orgId)
    if (crossOrg) {
      warnings.push(
        `this bundle belongs to organisation ${manifest.orgId} (${manifest.orgSlug || 'unknown'}), not this one — ` +
        `restoring it requires an explicit remap`,
      )
    }

    if (opts.bounded) warnings.push(...await boundsWarnings(orgId, manifest, rows), ...keptWarning(rows))   // FR-13.26 P2, said before apply
    const collections: any[] = []
    let costsLacking = 0
    for (const name of new Set([...rows.names(), ...tenantCollections()])) {
      // Never restored (see `applyRestore`): an older bundle may still carry them.
      if (bundleExclusion(name) || (opts.bounded && !isOrgSection(name))) continue
      const people = name === PEOPLE_MODEL
      const model = mongoose.models[name]
      // For the people section, `inLive` counts only the bundle's own people that exist live:
      // every other person in the database is outside this org's backup by design.
      let inLive = people || !model ? 0 : await model.countDocuments({ orgId }).exec()
      const inBundle = rows.count(name)
      if (!inBundle && !inLive) continue

      let missing = 0
      let differing = 0
      for await (const hashed of rows.hashes(name)) {
        const bundled = hashed.map(([id]) => id)
        const live = people ? await livePeopleHashes(bundled) : await liveHashes(name, orgId, bundled)
        if (people) inLive += live.size
        if (name === 'Invoice') costsLacking += await costedLive(orgId, hashed.filter(([, , costed]) => !costed).map(([id]) => id))
        for (const [id, hash] of hashed) {
          // ⚠ Compared on the bundle's OWN ids, even for a cross-org bundle. A remap mints new
          // ids (`OpenedBundle#giveIds`), so every document in a cross-org bundle is genuinely
          // missing from the target and the diff below says so — which is the honest answer,
          // not a degraded one: a remap inserts everything, and an operator reading "0 missing"
          // before one would be reading a lie.
          const liveHash = live.get(String(id))
          if (liveHash === undefined) missing++
          else if (liveHash !== hash) differing++
        }
      }
      collections.push({ name, inBundle, inLive, missing, differing, inserted: 0, deleted: 0, skipped: 0 })
    }
    collections.sort((a, b) => a.name.localeCompare(b.name))

    if (!rows.count('DocFile')) {
      // Not a warning about this bundle so much as about the mode: say it before the operator
      // chooses, not in the report afterwards.
      warnings.push('this bundle carries no DocFile rows')
    }

    const bundleSha = rows.sha256
    // #1411, as the apply says it; mend 4: with the people and roles it adds (`admits`).
    const untrusted = opts.bounded ? null : await untrustedPlan(bundleSha, manifest, rows, warnings, { orgId, inserted: [], refuse: false })
    await RestoreRun.updateOne({ _id: row._id }, {
      $set: asKept({
        status: 'completed',
        manifestOrgId: String(manifest.orgId),
        bundleSha256: bundleSha,
        bundleDate: manifest.date,
        bundleKind: manifest.kind,
        bundleAppImageTag: manifest.appImageTag,
        runningAppImageTag: runningTag,
        collections,
        ...(costsLacking ? { costsLacking } : {}),
        warnings,
        ...(untrusted ? { admits: untrusted.admits } : {}),
        completedAt: new Date(),
        durationMs: Date.now() - started,
      }),
    }).exec()

    // FR-13.37 — even the mode that writes nothing is an operator reaching into live data,
    // and the audit trail is how the people who did not perform it find out.
    if (actor?.userId) {
      createAuditEntry({
        orgId, userId: actor.userId, action: 'view', module: 'admin',
        entityType: 'restore', entityId: String(row._id), entityName: `inspect ${resolved.filename}`,
      })
    }

    return RestoreRun.findById(row._id).lean().exec()
  } finally {
    await rows.close()
  }
}

/**
 * FR-13.32 — a document of another organisation's bundle, as it is written into this one. Every `_id` in the bundle is
 * replaced (`OpenedBundle#giveIds`, before anything is written), and the references are rewritten to match.
 *
 * ⚠ Every `_id` is replaced, and it took a failing test to establish that it has to be. The
 * tempting design is to keep the ids — then every cross-collection reference stays correct by
 * construction and no reference graph has to be walked. That reasoning holds only if the
 * bundle's rows are landing in a database that does not already contain them, and in LGR they
 * are not: this is a single-database multi-tenant deployment, so org A's `contacts` and org
 * B's `contacts` are the SAME physical collection. Remapping org B's bundle into org A while
 * keeping `_id` collides with B's own live rows on the `_id` index — silently, as a
 * `writeErrors` entry inside an unordered bulk insert, which reads as "0 documents inserted"
 * and nothing else.
 */
export function remapDoc(doc: any, targetOrgId: string | null, originOrgId: string, idMap?: Map<string, any>): any {
  return storedPaths(targetOrgId ? rewritten(doc, targetOrgId, originOrgId, idMap) : doc)
}

/**
 * FR-20.24 (P0b-8): a restored file path is written in the stored form, relative to the upload
 * root, whichever release wrote the bundle. A path under no known root is left as it is: the
 * restore goes on, and the reader names the file when it is opened. Another provider's
 * `storagePath` is a key, not a path, and is never touched.
 */
function storedPaths(doc: any): any {
  let out = doc
  for (const key of ['currentPath', 'storagePath'] as const) {
    const value = doc?.[key]
    if (typeof value !== 'string' || !value) continue
    if (key === 'storagePath' && doc.storageProvider && doc.storageProvider !== 'local') continue
    try {
      const stored = normalizeStored(value)
      if (stored !== value) { if (out === doc) out = { ...doc }; out[key] = stored }
    } catch { /* under no known root: left as it is */ }
  }
  return out
}

/**
 * FR-13.36 — may this org be Replaced at all?
 *
 * Returns the reason it may not, or `null`. Merge never asks: it cannot delete anything, so
 * none of what the ordinance forbids is reachable from it.
 */
export async function replaceBlockedReason(
  orgId: string,
  covers: { from?: Date; to?: Date },
): Promise<string | null> {
  const device: any = await FiscalDevice.findOne({ orgId, isActive: true }, { deviceNumber: 1 }).lean().exec()
  if (device) {
    return `this organisation has an active fiscal device (${device.deviceNumber}); ` +
      `Наредба Н-18 forbids deleting completed sales, so Replace is not available. Merge is.`
  }

  // A locked year INSIDE the bundle's window. With no window recorded — a first-ever run —
  // any locked year at all counts: an unbounded window cannot be proven not to overlap.
  const q: any = { orgId, status: 'locked' }
  if (covers.from) q.endDate = { $gte: covers.from }
  if (covers.to) q.startDate = { $lte: covers.to }
  const year: any = await FiscalYear.findOne(q, { name: 1 }).lean().exec()
  if (year) {
    return `fiscal year ${year.name} is locked and falls inside this bundle's range; ` +
      `Replace would delete documents from a closed period. Merge is available.`
  }
  return null
}

/**
 * FR-13.34 — the mandatory pre-restore safety bundle.
 *
 * ⚠ It is verified before it counts. An unverified safety copy is not a safety copy, and a
 * restore that cannot take one MUST abort (FR-13.34) rather than proceed hopefully — this is
 * the one moment where refusing to act is unambiguously the safe choice.
 *
 * #1729: it is verified by being opened, and stays open until the restore has ended: the way back then needs no room on the
 * disk and no memory that it has not already. A disk with no room for it refuses the restore, before anything is changed.
 *
 * #1804: `replaced`, the files whose bytes a Replace writes over, go beside it as its files bundle, before the first is replaced: the way
 * back puts them back, and so does a restore of the safety copy with its files.
 *
 * Written to `backups/safety/`, outside the directory `pruneBundles` walks, so nightly
 * retention can never evict the copy taken immediately before an operator changed live data.
 */
async function takeSafetyBundle(orgId: string, replaced: FilesPlan['replaced'] = []): Promise<{
  path: string; filename: string; absolutePath: string; bytes: number; sha256: string; documentCount: number; copy: OpenedBundle; files?: string
}> {
  const now = new Date()
  const date = now.toISOString().slice(0, 10)
  const built = await withinSafetyRoom(orgId, beforeWriting => buildBundle(orgId, {
    kind: 'full', date, subdir: 'safety', beforeWriting,
    level: SAFETY_LEVEL,
    filenameSuffix: `pre-restore-${now.toISOString().replace(/[:.]/g, '-')}`,
  }))
  let copy: OpenedBundle | undefined
  const files = replaced.length ? built.absolutePath.replace(/\.ndjson\.zst$/, '.files.ndjson.zst') : undefined
  try {
    copy = await openBundle(built.absolutePath, { expectedSha: built.sha256, own: true })
    await copy.rehearse()
    if (files) {
      const kept = await withinSafetyRoom(orgId, beforeWriting => buildFilesSidecar(orgId, built.filename.replace(/\.ndjson\.zst$/, ''), { subdir: 'safety', entries: replaced, level: SAFETY_LEVEL, mode: 0o600, beforeWriting }))
      const read = await verifyFilesSidecar(files, { sha256: kept.sha256, count: replaced.length })
      if (!read.ok) throw new Error(read.problems[0])
    }
  } catch (e: any) {
    await copy?.close()
    for (const made of [built.absolutePath, files]) if (made) await rm(made, { force: true })   // nothing was changed that it could undo, and it may be what fills the disk
    if (e?.code === 'restore_safety_no_room') throw e
    throw new Error(`the pre-restore safety bundle failed its own verification (${e?.message}) — refusing to restore`)
  }
  return {
    copy,
    files,
    path: built.path,
    filename: built.filename,
    absolutePath: built.absolutePath,
    bytes: built.bytes,
    sha256: built.sha256,
    documentCount: built.manifest.documentCount,
  }
}

/**
 * FR-13.35 — `Sequence` rows are never restored, only raised.
 *
 * ⚠ This is why `Sequence` is handled outside the ordinary insert path in BOTH modes. A merge
 * would skip an existing sequence row and leave live alone, which is accidentally correct; a
 * replace would delete and reinstate the bundle's value, which is the fiscal defect §8
 * forbids. Making it explicit means neither mode can regress into the other's behaviour, and
 * every clamp is recorded with what it kept and what it refused.
 */
async function reconcileSequences(
  orgId: string,
  rows: OpenedBundle,
  onto: (raw: any[]) => Promise<any[]>,
): Promise<{ clamps: any[]; inserted: number }> {
  const model = mongoose.models.Sequence
  const bundleRows = await rows.whole('Sequence')
  if (!model || !bundleRows.length) return { clamps: [], inserted: 0 }
  const clamps: any[] = []
  let inserted = 0

  for (const row of await onto(bundleRows)) {
    const live: any = await model.findOne(
      { orgId: row.orgId, prefix: row.prefix, year: row.year },
      { lastNumber: 1 },
    ).lean().exec()

    if (!live) {
      await model.collection.insertOne((await rows.cast('Sequence', [row]))[0])
      inserted++
      continue
    }
    const liveLast = Number(live.lastNumber) || 0
    const bundleLast = Number(row.lastNumber) || 0
    const kept = Math.max(liveLast, bundleLast)
    if (kept !== liveLast || bundleLast !== liveLast) {
      clamps.push({ prefix: row.prefix, year: row.year, live: liveLast, bundle: bundleLast, kept })
    }
    if (kept !== liveLast) {
      await model.updateOne({ _id: live._id }, { $set: { lastNumber: kept } }).exec()
    }
  }
  return { clamps, inserted }
}

/**
 * The people a bundle carries (see `PEOPLE_MODEL`): the missing ones are inserted and the rest are
 * left exactly as they are, in BOTH modes, and none is remapped.
 *
 * ⚠ A person is shared by every org they work in, so the live row is always the authority:
 *  - Replace deleting one would sign them out of orgs this restore is not about;
 *  - updating one would put back an old password (perhaps the very one they changed because it
 *    leaked) and an old `tokenVersion`, which brings back sessions the change had ended.
 * All a restore must guarantee is that every membership it brings back has its person.
 *
 * Returns the ids it inserted, so a rollback removes exactly those and nobody else.
 */
async function restorePeople(rows: OpenedBundle, bundleDocs: any[], opts: { trusted: boolean }): Promise<{
  inBundle: number
  present: number
  inserted: number
  conflicts: number
  insertedIds: any[]
}> {
  const live = await livePeopleHashes(bundleDocs.map(d => d?._id))
  // A restored person starts with no live sessions: with the bundle's `tokenVersion` unchanged, a
  // token issued before they were lost would validate again the moment they reappear.
  const absent = bundleDocs
    .filter(d => !live.has(String(d?._id)))
    .map(d => ({ ...(opts.trusted ? d : withoutCredentials(d)), tokenVersion: (Number(d?.tokenVersion) || 0) + 1 }))
  const { inserted, conflicts } = await insertDocs(PEOPLE_MODEL, absent, rows)
  // Which of the absent ones exist NOW. One refused by the unique email index (the person exists
  // under another record) did not land, and must not be rolled back either.
  const landed = await livePeopleHashes(absent.map(d => d?._id))
  return {
    inBundle: bundleDocs.length,
    present: live.size,
    inserted,
    conflicts,
    insertedIds: [...landed.keys()].map(id => new mongoose.Types.ObjectId(id)),
  }
}

/** `replaced`: the files here that a Replace writes over. */
interface FilesPlan { path?: string; onlyMissing: boolean; replaced?: Array<{ path: string; abs: string }>; problem?: Error }

/**
 * #1744: the files bundle beside a backup, an uploaded one's too, looked at before anything is written. Throws only where the disk has
 * no room for it. A bundle that cannot be used for another reason (`problem`) costs nobody the rows: the report says it.
 */
async function filesPlan(orgId: string, bundlePath: string, ofOrg: string, opts: RestoreOptions): Promise<FilesPlan> {
  const [sidecar] = await filesBundlesOf(orgId, bundlePath)
  // #1804: a merge only adds, and so does a files bundle that a role-holder uploaded.
  const onlyMissing = opts.mode === 'merge' || (!!sidecar?.uploaded && !!opts.bounded)
  if (!sidecar || !(await stat(sidecar.path).then(() => true, () => false))) return { onlyMissing }
  const plan = { path: sidecar.path, onlyMissing }
  try {
    if (sidecar.uploaded) await assertUploadedSidecar(sidecar.path, ofOrg)
    return { ...plan, replaced: await assertRoomForFiles(sidecar.path, orgId, { onlyMissing, keepsReplaced: !onlyMissing, besides: (await roomForRows(orgId)).making }) }
  } catch (e: any) {
    if (e?.code === 'restore_files_no_room') throw Object.assign(e, { message: `${e.message}. Nothing was changed` })
    return { ...plan, problem: e }
  }
}

/**
 * Undo a part-way restore from the safety bundle (FR-13.34).
 *
 * Deliberately narrow: only the collections the restore actually touched are reset, and each
 * is reset to exactly what the safety bundle holds. A broader sweep would be a second
 * destructive operation performed by code that has just proven it can fail.
 */
async function rollbackFromSafety(
  orgId: string,
  safety: { absolutePath: string; copy: OpenedBundle; files?: string },
  touched: string[],
  insertedPeople: any[],
  filesBegun: boolean,
): Promise<string> {
  const notes: string[] = []
  for (const name of touched) {
    if (!mongoose.models[name]) continue
    const back = () => putBack(name, orgId, safety.copy)
    const rows = await back().catch(async e => {
      // Its reader was ended from outside: the file is still there, and is opened once more.
      if (!(e instanceof ReaderEndedError)) throw e
      await safety.copy.close()
      safety.copy = await openBundle(safety.absolutePath, { own: true })
      return back()
    })
    notes.push(`${name}: ${rows}`)
  }
  // A restore never deletes or changes a person, so the safety copy has nothing to put back for
  // them. What a rollback owes is removing the people THIS restore added, and nobody else.
  if (insertedPeople.length) {
    const removed: any = await Identity.collection.deleteMany({ _id: { $in: insertedPeople } })
    notes.push(`${PEOPLE_MODEL}: ${removed?.deletedCount ?? 0} added by this restore removed`)
  }
  if (filesBegun && safety.files) {
    const back = await restoreFilesSidecar(safety.files, orgId, { roomAsked: true })
    const lost = back.checksumFailures.length + back.refused.length + back.blocked.length + back.unreadable
    if (lost || back.cut) throw new Error(`the rows are back, and ${lost || 'some'} of the files it had replaced are not`)
    notes.push(`${back.written} files`)
  }
  return `restored from the pre-restore safety bundle — ${notes.join(', ')}`
}

/**
 * FR-13.33/13.34 — a writing restore.
 *
 * Order matters and every step is a gate: authorise → verify → refuse the impossible → take
 * the safety copy → write → report. Nothing after the safety copy is allowed to leave the org
 * in a state the safety copy cannot undo.
 */
export async function applyRestore(
  orgId: string,
  src: RestoreSourceRef,
  opts: RestoreOptions,
): Promise<any> {
  // FR-20.4: a restore rewrites the org's collections with raw driver writes, which the Mongoose
  // write guard cannot see — so it asks first. Restoring an org happens at its home, or nowhere.
  await assertHomeIsHere(orgId)
  // FR-20.51, FR-20.71 (P3-7): on a master that lgrai.app knows, a Replace would be journaled and sent
  // to the mirror, deleting there what the backup lacks. Refused before anything is read or written.
  const refusedHere = await replaceRefusedHere(orgId, opts.mode)
  if (refusedHere) throw new Error(refusedHere)
  const started = Date.now()
  const resolved = await resolveSource(orgId, src)

  // ── FR-13.33: Inspect must have run, on THIS bundle ──────────────────────────
  //
  // ⚠ The inspection is matched on its checksum, not merely on its id. Otherwise "Inspect
  // must have run first" is satisfied by having inspected some other file — which is exactly
  // the mistake a tired operator makes at 2 a.m. with two bundles open.
  if (!opts.inspectionId || !mongoose.Types.ObjectId.isValid(opts.inspectionId)) {
    throw new Error('this restore has not been inspected — run Inspect first')
  }
  const inspection: any = await RestoreRun.findOne({
    _id: opts.inspectionId, orgId, mode: 'inspect', status: 'completed',
  }).lean().exec()
  if (!inspection) throw new Error('this restore has not been inspected — run Inspect first')

  const actualSha = await shaOfFile(resolved.absolutePath)
  if (inspection.bundleSha256 && inspection.bundleSha256 !== actualSha) {
    throw new Error('the inspected bundle is not the bundle being restored — inspect this one first')
  }

  const row: any = await RestoreRun.create({
    orgId,
    mode: opts.mode,
    status: 'running',
    source: { type: src.type, runId: src.runId, path: resolved.absolutePath, filename: resolved.filename },
    bundleSha256: actualSha,
    inspectionId: inspection._id,
    remap: !!opts.remap,
    actorUserId: opts.actor?.userId,
    actorEmail: opts.actor?.email,
    startedAt: new Date(),
  })
  const alive = keepAlive(row._id)
  try {
    // One at a time in this server (#1729), its rollback too: that is as much work as the restore.
    return await inTurn(await placeOf(orgId, row._id, opts.actor), () => restoreInTurn({ orgId, opts, started, resolved, row, actualSha }))
  } catch (e: any) {
    // Refused its turn: nothing else has told the row.
    if (['restore_in_line', 'restore_person_in_line', 'restore_line_full'].includes(e?.code)) await RestoreRun.updateOne({ _id: row._id }, { $set: { status: 'failed', error: e.message, completedAt: new Date() } }).exec()
    throw e
  } finally {
    alive.stop()
  }
}

async function restoreInTurn({ orgId, opts, started, resolved, row, actualSha }: Begun & { opts: RestoreOptions; actualSha: string }): Promise<any> {
  const warnings: string[] = []
  const touched: string[] = []
  /** People this restore inserted: the only ones a rollback may remove. */
  const insertedPeople: any[] = []
  let safety: Awaited<ReturnType<typeof takeSafetyBundle>> | null = null
  let opened: OpenedBundle | undefined
  let filesBegun = false

  try {
    await assertOnlyRestore(orgId, row._id)   // #1729
    await pruneRestoreHalves(orgId)
    // ── FR-13.31: integrity, again, on the artifact as it is RIGHT NOW ──────────
    const rows = opened = await openBundle(resolved.absolutePath, { expectedSha: actualSha })
    boundTime(rows)
    const { manifest } = rows
    if (manifest.schemaVersion !== BUNDLE_FORMAT) {
      throw new Error(`bundle schema ${manifest.schemaVersion} is not ${BUNDLE_FORMAT}`)
    }

    if (opts.bounded) await assertBounded(orgId, manifest, rows)   // FR-13.26 P2: a role-holder's stays inside this org
    const untrusted = opts.bounded ? null : await untrustedPlan(actualSha, manifest, rows, warnings, { orgId, inserted: insertedPeople, refuse: true })   // #1411 (mend 2)
    // ── FR-13.32: the cross-tenant refusal ─────────────────────────────────────
    const crossOrg = String(manifest.orgId) !== String(orgId)
    if (crossOrg && !opts.remap) {
      throw new Error(
        `this bundle belongs to organisation ${manifest.orgId}; restoring it here without a remap would write ` +
        `documents that tenantPlugin hides from every query. Ask for a remap explicitly.`,
      )
    }
    const remapTo = crossOrg ? String(orgId) : null

    // FR-25 §3.12: before anything is written. A bundle this server's key cannot open is refused.
    const personalData = await planPersonalDataRestore(rows, remapTo)

    const org: any = await Org.findById(orgId, { slug: 1, name: 1 }).lean().exec()
    if (!org) throw new Error('no such organisation')

    // ── FR-13.33/13.36: Replace's two gates ────────────────────────────────────
    if (opts.mode === 'replace') {
      if (String(opts.confirmSlug || '') !== String(org.slug || '')) {
        throw new Error('Replace requires the organisation’s slug to be typed to confirm it')
      }
      const blocked = await replaceBlockedReason(orgId, {
        from: manifest.coversFrom ? new Date(manifest.coversFrom) : undefined, to: manifest.coversTo ? new Date(manifest.coversTo) : undefined,
      })
      const refused = blocked ?? await (await import('./restore-newer.js')).refusedForNewer(orgId, resolved.filename, rows.names(), manifest)   // FR-20.126 (B47)
      if (refused) throw new Error(refused)
    }

    // #1744: where the disk has no room for the files, that is said now, and nothing is written.
    const files = opts.restoreFiles ? await filesPlan(orgId, resolved.absolutePath, String(manifest.orgId), opts) : undefined

    // ── FR-13.34: the safety bundle, before a single write ─────────────────────
    safety = await takeSafetyBundle(orgId, files?.replaced)
    await RestoreRun.updateOne({ _id: row._id }, {
      $set: {
        safetyPath: safety.path,
        safetyFilename: safety.filename,
        safetyBytes: safety.bytes,
        safetySha256: safety.sha256,
        safetyDocumentCount: safety.documentCount,
      },
    }).exec()

    // FR-20.51 (P3-7): on a master, a Replace takes the database back in time. Its legal series lock
    // before the first write (a restore refused by a check above locks nothing), and stay locked until
    // a person records the site's last numbers, even if the restore then fails and rolls back. A Merge
    // only inserts what is missing and clamps every counter upwards: it never goes back.
    if (nodeRole() === 'master' && opts.mode === 'replace') await lockLegalSeries(orgId, 'restored', 'restored from a backup')

    // ── Write ──────────────────────────────────────────────────────────────────
    // FR-13.32 — built once, across every collection, before a single document is rewritten.
    // People keep their ids, and so every `User.identityId` that points at them keeps pointing at them: a copied membership
    // stays the membership of the same person. A person is global, not a row of the origin org that needs a copy of its own.
    if (remapTo) await rows.giveIds([PEOPLE_MODEL])
    const onto = async (raw: any[]) => (remapTo ? await rows.remap(raw, remapTo, String(manifest.orgId)) : raw).map(storedPaths)

    const results: any[] = []
    let documentsInserted = 0
    let documentsDeleted = 0
    let sequenceClamps: any[] = []

    // People first, so every membership written below has its person (see `restorePeople`).
    const peopleDocs = opts.bounded ? [] : await rows.whole(PEOPLE_MODEL)
    if (opts.bounded) await boundedPeople(rows, warnings, results)   // FR-13.26 P2: no person, and what it keeps
    else if (peopleDocs.length) {
      const people = await restorePeople(rows, peopleDocs, { trusted: !untrusted })   // #1411
      insertedPeople.push(...people.insertedIds)
      documentsInserted += people.inserted
      if (people.conflicts) {
        warnings.push(
          `${PEOPLE_MODEL}: ${people.conflicts} people in this bundle already exist under a different record ` +
          `with the same email, so they were not inserted; restored memberships that point at them need relinking`,
        )
      }
      results.push({
        name: PEOPLE_MODEL, inBundle: people.inBundle, inLive: people.present, missing: people.inBundle - people.present,
        differing: 0, inserted: people.inserted, deleted: 0, skipped: people.inBundle - people.inserted,
      })
    }

    const how = { bounded: !!opts.bounded, untrusted }
    for (const name of rows.names()) {
      // FR-13.26 P2 (a bounded restore's kept sections) and #1411 mend 2 (an untrusted bundle's credentials): not written.
      const inBundle = rows.count(name)
      if (name === PEOPLE_MODEL || await sectionKept(name, inBundle, how, String(orgId), results)) continue
      // ⚠ A section this deployment no longer bundles, from a bundle made before it stopped: node
      // state (FR-20.3) or the scheduler's bookkeeping. Restoring it would rewrite who the org's
      // home is, or revive a job owned by a process that is not here. Reported, never written.
      const excluded = bundleExclusion(name)
      if (excluded) {
        if (inBundle) warnings.push(`${name}: ${inBundle} documents in the bundle are ${excluded === 'node_state' ? 'node state' : 'operational records'} and were not restored`)
        continue
      }
      const model = mongoose.models[name]
      if (!model) {
        // A collection this deployment no longer has. Reported, never silently dropped: the
        // operator restoring a two-year-old bundle needs to know what did not come back.
        warnings.push(`${name}: ${inBundle} documents in the bundle have no model in this deployment`)
        continue
      }

      // FR-13.35 — sequences never take the ordinary path in either mode.
      if (name === 'Sequence') {
        touched.push(name)
        const seq = await reconcileSequences(orgId, rows, onto)
        sequenceClamps = seq.clamps
        documentsInserted += seq.inserted
        results.push({
          name, inBundle, inLive: await model.countDocuments({ orgId }).exec(),
          missing: 0, differing: seq.clamps.length, inserted: seq.inserted, deleted: 0,
          skipped: inBundle - seq.inserted,
        })
        continue
      }

      // FR-25 §3.12: an org's key row is merged, never overwritten or remapped like a row of data.
      if (personalData.handlesKeyRow(name)) {
        touched.push(name)
        const applied = await personalData.applyKeyRow(String(orgId))
        documentsInserted += applied.inserted
        results.push({
          name, inBundle, inLive: await model.countDocuments({ orgId }).exec(),
          missing: 0, differing: applied.merged, inserted: applied.inserted, deleted: 0,
          skipped: inBundle - applied.inserted,
        })
        continue
      }

      touched.push(name)
      // A batch at a time (#1729): the rows of a large organisation are never all in memory.
      const memberships = { kept: 0, unlinked: 0 }
      const replacing = opts.mode === 'replace' && !(untrusted && name === 'User')   // #1411 mend 5 (N6): `liveMembershipsKept`
      const inLive = replacing ? 0 : await model.countDocuments({ orgId }).exec()
      const liveCodes: Map<string, string> = name === 'Invite' ? await liveInviteCodes(String(orgId)) : new Map()   // before they are deleted
      let deleted = 0
      if (replacing) {
        const del: any = await model.collection.deleteMany({
          orgId: new mongoose.Types.ObjectId(String(orgId)),
        })
        deleted = del?.deletedCount || 0
        documentsDeleted += deleted
      }
      let read = 0
      let missing = 0
      let inserted = 0
      let conflicts = 0
      for await (const bundled of rows.batches(name)) {
        const rawDocs = rowsToWrite(name, bundled, how, liveCodes, memberships)
        const docs = await personalData.prepare(name, rawDocs, await onto(rawDocs))
        read += docs.length
        let absent = docs
        if (!replacing) {
          // Merge: insert ONLY what live does not have. Never update, never delete — that is the
          // whole promise of the mode, and it is what makes it safe enough to be the answer to
          // "something was deleted by mistake".
          const live = await liveIds(name, orgId, docs)
          absent = docs.filter(d => !live.has(String(d?._id)))
        }
        missing += absent.length
        const wrote = await insertDocs(name, absent, rows)
        inserted += wrote.inserted
        conflicts += wrote.conflicts
      }
      documentsInserted += inserted
      warnings.push(...membershipWarnings(memberships))
      if (conflicts) warnings.push(`${name}: ${conflicts} documents were refused by a unique index`)
      results.push(replacing
        ? { name, inBundle: read, inLive: inserted, missing: 0, differing: 0, inserted, deleted, skipped: read - inserted }
        : { name, inBundle: read, inLive, missing, differing: 0, inserted, deleted: 0, skipped: read - missing })
    }
    results.sort((a, b) => a.name.localeCompare(b.name))
    personalData.finished(String(orgId))

    // ── FR-21.22: a bundle taken before R2 brings back till rows without their documents ─────
    //
    // Since R2 a till sale is a cash-register document, and migration 0008 copied every POS row.
    // A bundle older than that restores POS rows with no copy, so the same per-org copy runs here
    // (it is idempotent: a row with its copy is left alone, and only fields that are missing are
    // set). ⚠ A copy it cannot make is REPORTED, not fatal: the readers union both stores, so an
    // uncopied row is still read, and a preflight blocker in a two-year-old bundle must not cost
    // the operator the restore. `scripts/cash-register-preflight.ts` names what blocks it.
    if (rows.count('POSTransaction')) {
      try {
        // The preflight's warnings (a parallel run, a duplicate УНП, …) reach the operator.
        const copy = await copyCashRegisterOrg(mongoose.connection.db as any, String(orgId), (message, extra) => {
          if (extra?.code) warnings.push(`POSTransaction: ${message}`)
        })
        if (copy.copied) logger.info({ orgId, copied: copy.copied }, 'Restore: POS rows copied into cash-register documents')
      } catch (e: any) {
        // ⚠ The copy writes batch by batch before its parity check: some rows may be converted already.
        warnings.push(`POSTransaction: the till's rows were restored, but converting them into cash-register documents did not finish (${e?.message || e}). Some may be converted; every row is still read, once. Run scripts/cash-register-preflight.ts and clear what it reports.`)
      }
    }

    // ── FR-13.29/13.37: the files, and the ones that are not there ─────────────
    let filesNote = ''
    /** How many files came back from a files bundle that was cut. The page says it in its reader's language. */
    let filesCut: number | undefined
    /** #1804: what the page says of the files besides, in its reader's language too. */
    let filesTold: Pick<IRestoreRun, 'filesLeft' | 'filesOwnName' | 'filesReplaced'> = {}
    if (files) {
      // A sidecar that is missing and one that is there but will not read back are different
      // problems, and one catch used to report both as "no files sidecar".
      if (!files.path) {
        warnings.push('this bundle has no files sidecar — the document rows were restored without their files')
      } else {
        try {
          if (files.problem) throw files.problem
          filesBegun = true
          const fr = await restoreFilesSidecar(files.path, String(orgId), { onlyMissing: files.onlyMissing, roomAsked: true })
          filesNote = `${fr.written} files restored`
          if (fr.cut) filesCut = fr.written
          filesTold = { ...(fr.left && { filesLeft: fr.left }), ...(fr.ownName && { filesOwnName: fr.ownName }), ...(files.replaced?.length && { filesReplaced: files.replaced.length }) }
          if (fr.checksumFailures.length) {
            warnings.push(
              `${fr.checksumFailures.length} restored files failed their checksum: ` +
              fr.checksumFailures.slice(0, 10).join(', '),
            )
          }
          if (fr.refused.length) {
            warnings.push(`${fr.refused.length} entries in the files sidecar named a path outside this org and were refused`)
          }
          if (fr.blocked.length) warnings.push(`${fr.blocked.length} files did not come, because a folder stands where they belong: ${fr.blocked.slice(0, 10).join(', ')}`)
          // The line a cut went through is one of them, and the cut is said already.
          if (fr.unreadable && !fr.cut) warnings.push(`${fr.unreadable} entries in the files sidecar could not be read, and their files were not restored`)
        } catch (e: any) {
          warnings.push(`the files sidecar did not read back (${e?.message || e}) — some or all of the files were not restored`)
        }
      }
    }

    const dangling = await countDangling(orgId)
    if (dangling.count) {
      warnings.push(
        `${dangling.count} DocFile rows point at bytes that are not on the volume` +
        (filesNote ? ` (${filesNote})` : ' — a data-only restore does not bring the documents themselves back'),
      )
    }

    await RestoreRun.updateOne({ _id: row._id }, {
      $set: asKept({
        status: 'completed',
        manifestOrgId: String(manifest.orgId),
        bundleDate: manifest.date,
        bundleKind: manifest.kind,
        bundleAppImageTag: manifest.appImageTag,
        runningAppImageTag: process.env.LGR_IMAGE_TAG || process.env.IMAGE_TAG || 'unknown',
        collections: results,
        documentsInserted,
        documentsDeleted,
        sequenceClamps,
        danglingFiles: dangling.sample,
        danglingFileCount: dangling.count,
        warnings,
        ...(filesCut === undefined ? {} : { filesCut }),
        ...filesTold,
        ...(untrusted ? { admits: untrusted.admits } : {}),   // #1411 (mend 4)
        completedAt: new Date(),
        durationMs: Date.now() - started,
      }),
    }).exec()

    logger.warn(
      { orgId, mode: opts.mode, inserted: documentsInserted, deleted: documentsDeleted, actor: opts.actor?.email },
      'Restore applied to live data',
    )

    // FR-13.37 — an operator act against live data, named in full.
    if (opts.actor?.userId) {
      createAuditEntry({
        orgId, userId: opts.actor.userId, action: 'update', module: 'admin',
        entityType: 'restore', entityId: String(row._id),
        entityName: `${opts.mode} ${resolved.filename}`,
        changes: [
          { field: 'documentsInserted', oldValue: 0, newValue: documentsInserted },
          { field: 'documentsDeleted', oldValue: 0, newValue: documentsDeleted },
          { field: 'bundleSha256', oldValue: null, newValue: actualSha },
        ],
      })
    }

    return RestoreRun.findById(row._id).lean().exec()
  } catch (e: any) {
    // ── FR-13.34: undo, then report what the undo did ──────────────────────────
    let rolledBack = false
    let rollbackDetail = ''
    await opened?.close()   // its rows' room on the disk, and its memory, are the way back's now
    if (e instanceof ReaderEndedError && !touched.length && !insertedPeople.length) e.message += '. Nothing was changed'
    if (safety && (touched.length || insertedPeople.length)) {
      try {
        rollbackDetail = await rollbackFromSafety(orgId, safety, touched, insertedPeople, filesBegun)
        rolledBack = true
      } catch (re: any) {
        // The worst case, and it must be stated in the loudest terms available rather than
        // folded into the original error: live data is now neither the bundle nor what it was.
        rollbackDetail = `THE ROLLBACK ALSO FAILED (${re?.message}). The pre-restore safety bundle is at ` +
          `${safety.path} and must be restored by hand.`
        logger.error({ orgId, safety: safety.path, err: re?.message }, 'Restore rollback FAILED')
      }
    }

    await RestoreRun.updateOne({ _id: row._id }, {
      $set: asKept({
        status: rolledBack ? 'rolled_back' : 'failed',
        error: e?.message || 'restore failed',
        rolledBack,
        rollbackDetail: rollbackDetail || undefined,
        warnings,
        completedAt: new Date(),
        durationMs: Date.now() - started,
      }),
    }).exec()

    logger.error({ orgId, mode: opts.mode, err: e?.message, rolledBack }, 'Restore failed')
    const halfWritten = !!rollbackDetail && !rolledBack   // the page says so, and names the safety copy
    throw Object.assign(e, { restoreRunId: String(row._id), rolledBack, rollbackDetail, ...(halfWritten ? { code: 'restore_way_back_failed', safetyFilename: safety?.filename } : {}) })
  } finally {
    await opened?.close()
    await safety?.copy.close()
    if (safety) await pruneSafety(orgId)
  }
}
