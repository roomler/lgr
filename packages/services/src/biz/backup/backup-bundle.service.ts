/**
 * FR-13.12/13.13/13.14 (#24) — the per-org bundle, its manifest, and the verifier.
 *
 * ⚠ SERVER-ONLY (enumerates mongoose models and reads them). The wire shapes live in
 * `backup-bundle.types.ts`, which is import-pure — the same split as
 * `daily-digest.types.ts` vs its service, for the same reason.
 *
 * **Format.** One artifact, zstd-compressed, whose plaintext is line-oriented:
 *
 *     {"format":"lgr-backup-1","manifest":{…}}      ← header line
 *     {"$collection":"invoices","count":548,"sha256":"…"}
 *     {…document…}                                   ← NDJSON, one document per line
 *     …
 *     {"$collection":"products","count":23246,…}
 *     …
 *
 * NDJSON rather than length-prefixed BSON (FR-13.12 allows either): it survives inspection
 * with `zstd -dc | head`, which matters for a format whose only job is to be readable years
 * from now, possibly by someone without this codebase.
 *
 * **The manifest is reproducible from the bundle** — that is a requirement, not a nicety
 * (FR-13.12). `verifyBundle` re-reads the artifact, re-hashes every section and re-counts
 * every document, and compares against what the header claims. A restore can therefore prove
 * completeness instead of assuming it.
 *
 * **Compression** is zstd, level 19 for a full and 3 for a delta (FR-13.13), through the
 * ASYNCHRONOUS `zlib.zstdCompress`, so the work is done off the event loop (#694, see
 * `compress`). ⚠ If brotli is ever preferred here it MUST pin quality 5: the library default
 * of 11 costs 2,734 s to save 8 % over zstd-19's 37.5 s on this data, and reads as a hung job.
 */

import { createHash, type Hash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, readFile, readdir, rm, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { config } from 'config'
import { mongoose } from 'db/connection'
import { NODE_STATE_MODELS } from 'db/home/node-state'
import { Identity, Org, User } from 'db/models'
import { logger } from '../../logger/logger.js'
import { manifestProblems } from './bundle-manifest.js'
import { breather } from './restore-alive.js'
import {
  BUNDLE_FORMAT,
  type BackupBundleManifest,
  type BackupCollectionSection,
  type BackupVerifyResult,
} from './backup-bundle.types.js'

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')

/**
 * The scheduler's own bookkeeping, which is org-scoped but is NOT the org's data.
 *
 * ⚠ Excluding these is a correctness requirement, not tidiness. A `BackupRun` row with
 * `status: 'running'` and a recent `startedAt` is a live CLAIM: restore one and the scheduler
 * reads it as "tonight is already being handled" and skips the org until the claim goes
 * stale. A backup that can suppress the next backup is precisely the class of silent failure
 * this FR exists to eliminate. `BackupRun` inside a backup is also self-referential — every
 * night's bundle would carry the record of every previous night's.
 *
 * ⚠ `RestoreRun` is excluded for a second reason on top of that one. It is the record of what
 * an operator DID to this org's data, and FR-13.33 makes one of its rows an authorisation
 * token: `restore/apply` names an `inspectionId` that must be a completed Inspect of the same
 * bundle. A restorable audit trail is a rewritable audit trail, and a restorable
 * authorisation is one that can be reinstated after it was used.
 *
 * ⚠ #1411 (mend 3): a ONE-TIME CREDENTIAL is never the org's data either. `Code` (a membership's activation link: whoever
 * holds it proves the address and sets the person's password) and `OAuthHandoff` (a sign-in's one-time hand-off) live
 * for minutes, and a bundle is a file an org's administrator downloads: an activation code in it let the admin of any org
 * activate a waiting member at someone else's address with a password of their own. Both are hashed where they are
 * stored too; out of the bundle, no restore can bring one back either. Every other one-time secret is global (no
 * `orgId`, so never in a bundle: `AuthToken`, `IdpCode`, `OAuthPendingRegistration`, `NodeEnrollmentCode`) or stored
 * as a hash only (`DesktopEnrollmentCode`, `DesktopEnrollmentKey`); an invitation's code is withheld from every bundle
 * ({@link withoutInviteCodes}). `backup-bundle.flow.test.ts` holds a built bundle to it.
 */
const OPERATIONAL_COLLECTIONS = new Set(['BackupRun', 'DesktopRollout', 'DigestRun', 'RestoreRun', 'Code', 'OAuthHandoff'])

/** FR-20.3 — node state about an org, never its data (`db/home/node-state.ts`, plan step P0b-10). */
const NODE_STATE_COLLECTIONS = NODE_STATE_MODELS

/**
 * Collections that belong to an org, discovered rather than listed.
 *
 * A hardcoded list is a latent data-loss bug: this repo has 83 models and gains them
 * regularly, and a backup that silently omits a collection added last month is worse than no
 * backup. `tenantPlugin` adds an `orgId` path to every tenant-scoped schema, so that path IS
 * the definition of "belongs to an org".
 */
/** Why a model with an `orgId` is left out of a bundle, or undefined when it is the org's data. */
export function bundleExclusion(modelName: string): 'operational' | 'node_state' | undefined {
  if (OPERATIONAL_COLLECTIONS.has(modelName)) return 'operational'
  if (NODE_STATE_COLLECTIONS.has(modelName)) return 'node_state'
  return undefined
}

export function tenantCollections(): string[] {
  return Object.keys(mongoose.models)
    .filter(name => !!mongoose.models[name].schema.path('orgId'))
    .filter(name => !bundleExclusion(name))
    .sort()
}

/** The paths a schema keeps out of every read (`select: false`), those of its lines too, as `lines.unitCost`. */
function hiddenPaths(schema: mongoose.Schema, prefix = ''): string[] {
  const out: string[] = []
  schema.eachPath((path, type: any) => {
    if (type.options?.select === false) out.push(prefix + path)
    if (type.schema) out.push(...hiddenPaths(type.schema, `${prefix}${path}.`))
  })
  return out
}

/** What a bundle's read of a model has to name, or it quietly leaves it out: `backup-hidden-fields.flow.test.ts` lists each. */
export function bundledHiddenPaths(modelName: string): string[] {
  return hiddenPaths(mongoose.models[modelName].schema)
}

/** The org's rows of one model (those with these ids), whole, as a bundle carries them. ⚠ The one read for a bundle and for what is compared with it. */
export function bundledRows(modelName: string, orgId: string, ids?: unknown[]) {
  return mongoose.models[modelName].find({ orgId, ...(ids ? { _id: { $in: ids } } : {}) }).select(bundledHiddenPaths(modelName).map(p => `+${p}`).join(' ')).lean().cursor()
}

/**
 * The PEOPLE behind this org's memberships (multi-org sign-in), carried as one more section.
 *
 * `Identity` is global: it has no `orgId`, so `tenantCollections()` cannot see it, and yet a
 * membership is useless without its person, because the password and the sign-in providers live
 * on the identity. Once the legacy per-org copies on `User` are gone, a bundle without its people
 * would restore memberships that nobody can sign in to. So each org's bundle carries the
 * identities its users point at, and a person in two orgs is in both orgs' bundles.
 *
 * ⚠ A restore treats this section differently from every other one: it only ever INSERTS a
 * person who is missing. It never updates, deletes or remaps one (`backup-restore.service.ts`),
 * because the same person belongs to other orgs that the restore is not about.
 */
export const PEOPLE_MODEL = 'Identity'

/**
 * zstd, with the level the FR pins per kind, done OFF the event loop.
 *
 * ⚠ `zlib.zstdCompress`, never `zstdCompressSync`. Level 19 over a whole organisation is seconds
 * of work, and one synchronous call is seconds in which this process answers nothing: no request,
 * no WebSocket frame, no readiness probe (#694). A pod left the Service for as long as one
 * org's nightly bundle took to compress, and an offline master is ONE process, so there every
 * till waits.
 *
 * Measured in the production image under the pod's own limits (Bun 1.4.4, one CPU), on a 30 MB
 * bundle: the synchronous call silenced a 5 ms timer for 17.5 s. This one silenced it for 39 ms
 * at most, a sign-in's password check was still answered in a third of a second while it ran,
 * and it wrote the same bytes, so an artifact is what it always was.
 */
async function compress(plain: Buffer, kind: 'full' | 'delta'): Promise<Buffer> {
  const level = kind === 'full' ? 19 : 3
  const z: any = zlib
  if (typeof z.zstdCompress !== 'function') {
    // Present in the one Bun this repo runs on (`.bun-version`). If a runtime ever lacks it,
    // fail loudly rather than silently write a different format, or go back to blocking.
    throw new Error('zlib.zstdCompress is unavailable in this runtime')
  }
  return new Promise<Buffer>((done, fail) => {
    z.zstdCompress(
      plain,
      { params: { [z.constants.ZSTD_c_compressionLevel]: level } },
      (err: Error | null, out: Buffer) => (err ? fail(err) : done(out)),
    )
  })
}

function decompress(buf: Buffer): Buffer {
  const z: any = zlib
  if (typeof z.zstdDecompressSync !== 'function') {
    throw new Error('zlib.zstdDecompressSync is unavailable in this runtime')
  }
  return z.zstdDecompressSync(buf)
}

/** `<UPLOAD_DIR>/<orgId>/backups` — inherits the PV, the per-org isolation and the Layer-1 rotation. */
export function bundleDir(orgId: string): string {
  return join(config.upload.dir, String(orgId), 'backups')
}

/**
 * The only shape a claim date may have.
 *
 * ⚠ This is a security boundary, not input tidiness. `date` reaches the artifact FILENAME,
 * the filename is persisted on `BackupRun`, and `/download` later joins that stored value
 * back onto `bundleDir()` and streams whatever it finds. A `date` of `../../../../etc/x`
 * would therefore write outside the org's directory and hand the result back over HTTP. The
 * value comes from the scheduler as an org-local `YYYY-MM-DD`, and callers may not widen it.
 */
export const BUNDLE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Assert a path really is inside the org's own backup directory.
 *
 * Belt and braces alongside `BUNDLE_DATE_RE`: the regex stops the known route in, and this
 * stops any future one. Resolving both sides normalises `..`, symlink-free, before comparing.
 */
export function assertInsideBundleDir(orgId: string, absolutePath: string): void {
  const root = resolve(bundleDir(orgId))
  const target = resolve(absolutePath)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error('refusing a backup path outside the org bundle directory')
  }
}

export interface BuildBundleOptions {
  kind?: 'full' | 'delta'
  /** Org-local day the run is claimed under; only recorded, never used to filter. */
  date: string
  coversFrom?: Date
  coversTo?: Date
  /**
   * FR-13.34 — write into `backups/<subdir>/` instead of `backups/`.
   *
   * ⚠ The pre-restore safety bundle uses this, and it is not cosmetic. `pruneBundles` walks
   * `backups/` only and keeps N generations by lexical filename order, so a safety bundle
   * sitting alongside the nightly ones would both be eligible for eviction and push a real
   * generation out — and it is the copy that matters MOST at exactly the moment retention
   * would be deciding it is the 15th newest. A subdirectory is invisible to that count.
   */
  subdir?: string
  /**
   * Appended before the extension, so two bundles for the same org-day cannot collide.
   *
   * The nightly run never sets it: its filename shape `lgr-<slug>-<kind>-<date>` IS what
   * makes lexical order chronological for retention. Only the out-of-band bundles (safety,
   * an explicit manual re-run) need to distinguish themselves within a day.
   */
  filenameSuffix?: string
  /**
   * #1718: an absolute folder of the CALLER'S own to write into, in place of `<UPLOAD_DIR>/<orgId>/backups/`: for a
   * script in a pod that has the uploads read-only. It must exist. The bundle is then put together on that disk and
   * never whole in memory ({@link writeInParts}): the same lines, in the same order, in the same format.
   *
   * ⚠ A script's option, never a request's: it is not held inside the org's folder, and nothing prunes it. While it runs
   * the folder holds the org's data in the clear, so the caller makes it for itself alone (0700).
   */
  workDir?: string
  /** #1729: the documents wait on the disk and are compressed from there, so the bundle is never whole in memory: a restore's safety copy. */
  onDisk?: boolean
  /** zstd's level, where a bundle must be there soon rather than small (FR-13.13 names the kinds' own). */
  level?: number
  /** FR-20.126 (B47 mend): written into the manifest: `pre-update` for the backup before an update (`restore-newer.ts`). */
  reason?: 'pre-update'
}

export interface BuiltBundle {
  filename: string
  path: string
  absolutePath: string
  bytes: number
  /** Over the COMPRESSED artifact. The manifest cannot contain its own hash. */
  sha256: string
  manifest: BackupBundleManifest
}

/**
 * The invitations of a bundle, each with its code replaced by one that nobody holds (`withheld-…`).
 *
 * FR-20 B40 (mend 4) did this for a member's invitation (`existingMember`): whoever opens it takes the membership its
 * server holds. #1411 (mend 3) does it for EVERY invitation: an invitation's code is a credential (it admits a person to
 * the org, with a role), and a bundle is a file that leaves the install. So no code leaves in a backup, and none comes
 * back by a restore: a restored invitation admits nobody, and its org invites the person again. The row itself (who was
 * invited, by whom, with which role, its join) is the org's record, and stays.
 *
 * The stand-in is derived from the code (a SHA-256 under a label of its own, of a code of 126 bits: nothing finds the
 * code from it, and nothing opens an invitation by it), so the same row always bundles the same, and an org drop can
 * prove a bundle holds the live rows (`bundledRow`). Unique as the codes are, so a restore meets no duplicate key.
 */
export function withheldInviteCode(code: unknown): string {
  return `withheld-${sha256(`lgr-bundle-withheld-invite/1:${String(code ?? '')}`).slice(0, 32)}`
}

export async function* withoutInviteCodes(rows: AsyncIterable<any>): AsyncGenerator<unknown> {
  for await (const row of rows) yield bundledRow('Invite', row)
}

/**
 * #1411 (mend 3): the one-time links a mail carried (an invitation's, an activation's, a reset's), as they stand in a
 * logged body: the path or fragment that holds the code, up to the end of the URL.
 */
const MAILED_LINK = /(\/invite\/|\/auth\/activate#|\/auth\/reset-password#)[^"'<>\s]+/g

/**
 * #1411 (mend 3): the org's mail log, each body without the one-time links it carried (`[one-time link withheld]`). A
 * mail sent since mend 3 logs its body without its link already (`email.service.ts#SendEmailOptions.logBody`); a row
 * logged before it still holds one, and an invitation's code in it may still admit someone. So no bundle carries one,
 * whatever the row's age.
 */
export async function* withoutMailedLinks(rows: AsyncIterable<any>): AsyncGenerator<unknown> {
  for await (const row of rows) yield bundledRow('EmailLog', row)
}

/**
 * #1411 (mend 3): a live row as a bundle holds it: an invitation without its code ({@link withheldInviteCode}), a mail
 * log row without its one-time links (`withoutMailedLinks`), every other row as it is. Deterministic, so whoever compares
 * a bundle with the live rows (`org-drop.service.ts#planOrgDrop`) reads the live row through it.
 */
export function bundledRow(modelName: string | undefined, row: any): any {
  if (!row || typeof row !== 'object') return row
  if (modelName === 'Invite') return { ...row, code: withheldInviteCode(row.code) }
  if (modelName === 'EmailLog' && typeof row.body === 'string') {
    const body = row.body.replace(MAILED_LINK, '$1[one-time link withheld]')
    return body === row.body ? row : { ...row, body }
  }
  return row
}

/**
 * Build one org's bundle and write it under `<UPLOAD_DIR>/<orgId>/backups/`.
 *
 * ⚠ `kind: 'delta'` deliberately still writes a FULL document set. An `updatedAt`-based delta
 * was measured on this data at 46,288 docs = 81 % of the org over 7 days — because
 * `assign-din-tags` / `backfill-*` / `seed-products --no-clean` rewrite the whole catalogue by
 * design — and it cannot see deletes at all, so replaying a chain of them resurrects deleted
 * rows (§3.4). The real delta tier is the Layer-1 oplog slice, which lives in `lgr-deploy`.
 * The `delta` kind exists here because FR-13.11 keys the claim on it; it is not an invitation
 * to build a query-delta.
 */
export async function buildBundle(orgId: string, opts: BuildBundleOptions): Promise<BuiltBundle> {
  // FR-20.126 (B47 mend): before anything is read. A document written while the sections are read may be missing from
  // the bundle, so what is newer than a backup is counted from here, never from `createdAt`, stamped at the end.
  const startedAt = new Date().toISOString()
  const kind = opts.kind || 'full'
  // Checked HERE, not only at the controller, because this is the function that turns the
  // value into a filesystem path. A future caller that forgets the route-level check must
  // still not be able to write outside the org's directory.
  if (!BUNDLE_DATE_RE.test(opts.date)) {
    throw new Error(`invalid backup date ${JSON.stringify(opts.date)} — expected YYYY-MM-DD`)
  }
  const org: any = await Org.findById(orgId, { slug: 1, name: 1 }).lean().exec()
  if (!org) throw new Error(`org ${orgId} not found`)

  const sections: BackupCollectionSection[] = []
  /** The plaintext, section by section. Index 0 is reserved for the header line. With `workDir`, a section's documents are a range of the spool. */
  const parts: (Buffer | SpoolRange)[] = [Buffer.alloc(0)]
  let documentCount = 0
  const inParts = !!(opts.workDir || opts.onDisk)
  const dir = opts.workDir ?? (opts.subdir ? join(bundleDir(orgId), opts.subdir) : bundleDir(orgId))
  if (!opts.workDir) await mkdir(dir, { recursive: true })
  const spoolPath = opts.workDir ? join(opts.workDir, `spool-${process.pid}-${Date.now()}.ndjson`) : opts.onDisk ? join(dir, `.${crypto.randomUUID()}.rows`) : undefined
  const spool = spoolPath ? await open(spoolPath, 'wx+', 0o600) : undefined
  // On Linux it has no name from here on, so a server that dies leaves none of the organisation's rows behind (#1729).
  if (spoolPath) await rm(spoolPath, { force: true }).catch(() => { /* Windows: its name stays until the end */ })
  let spooled = 0

  /** Write one section from a cursor of lean documents. Nothing is written for an empty one. */
  async function appendSection(modelName: string, cursor: AsyncIterable<unknown>): Promise<void> {
    const model = mongoose.models[modelName]
    // ⚠ A CURSOR, and `.lean()`, and per-line Buffers — each removes one full copy of the
    // organisation from memory, and the three together are what keep this function viable at
    // the §2.3 year-10 projection (737k documents, 1.76 GB of BSON).
    //
    //  - `.find().lean().exec()` materialised EVERY document of a collection at once. At
    //    23,246 products that is the single largest allocation in the process.
    //  - `.map(JSON.stringify).join('\n')` then built one JavaScript string per collection —
    //    and V8 refuses a string over ~512 MB, so a large org would not have degraded, it
    //    would have THROWN, on the night it crossed the line.
    //  - `lines.join('\n')` at the end built a second copy of the entire bundle.
    //
    // Buffers are concatenated instead, and each section's sha256 is computed as the lines go
    // past rather than over a retained copy. ⚠ The output bytes are byte-for-byte what the
    // previous implementation produced — the section hashes in every existing bundle, and the
    // tests asserting them, are the proof.
    const hash = createHash('sha256')
    let lines: Buffer[] = []
    let count = 0
    let bytes = 0
    let held = 0
    const start = spooled
    const toSpool = async () => {
      await spool!.appendFile(Buffer.concat(lines))
      spooled += held
      held = 0
      lines = []
    }

    for await (const doc of cursor) {
      const line = Buffer.from(JSON.stringify(doc) + '\n', 'utf8')
      hash.update(line)
      lines.push(line)
      bytes += line.length
      held += line.length
      count++
      if (spool && held > SPOOL_CHUNK) await toSpool()
    }
    if (spool && held) await toSpool()
    if (!count) return

    const section: BackupCollectionSection = {
      name: modelName,
      collection: model.collection.name,
      count,
      bytes,
      sha256: hash.digest('hex'),
    }
    sections.push(section)
    documentCount += count

    parts.push(Buffer.from(
      JSON.stringify({ $collection: modelName, count: section.count, sha256: section.sha256 }) + '\n',
      'utf8',
    ))
    // ⚠ `Buffer.concat(lines)`, never `parts.push(...lines)`: spreading an array of hundreds
    // of thousands of elements into a call overflows the stack.
    parts.push(spool ? { file: spool, start, end: spooled } : Buffer.concat(lines))
  }

  try {
    for (const modelName of tenantCollections()) {
      const cursor = bundledRows(modelName, orgId)
      await appendSection(modelName, modelName === 'Invite' ? withoutInviteCodes(cursor) : modelName === 'EmailLog' ? withoutMailedLinks(cursor) : cursor)
    }

    // The people behind the memberships (see PEOPLE_MODEL). ⚠ `+password`: it is `select: false`
    // on the model, and a backup that quietly left it out would restore people who cannot sign in.
    const people = (await User.distinct('identityId', { orgId, identityId: { $ne: null } }).exec()).filter(Boolean)
    if (people.length) {
      await appendSection(
        PEOPLE_MODEL,
        Identity.find({ _id: { $in: people } }).select('+password').sort({ _id: 1 }).lean().cursor(),
      )
    }

    const manifest: BackupBundleManifest = {
      format: BUNDLE_FORMAT,
      orgId: String(orgId),
      orgSlug: org.slug || '',
      orgName: org.name || '',
      kind,
      date: opts.date,
      startedAt,
      createdAt: new Date().toISOString(),
      ...(opts.reason ? { reason: opts.reason } : {}),
      coversFrom: opts.coversFrom?.toISOString(),
      coversTo: opts.coversTo?.toISOString(),
      schemaVersion: BUNDLE_FORMAT,
      // What produced it. A bundle newer than the running code must be refused on restore
      // (FR-13.31), and that comparison needs this recorded at write time.
      appImageTag: process.env.LGR_IMAGE_TAG || process.env.IMAGE_TAG || 'unknown',
      documentCount,
      collections: sections,
    }
    parts[0] = Buffer.from(JSON.stringify({ format: BUNDLE_FORMAT, manifest }) + '\n', 'utf8')

    // The slug is org-controlled text and also lands in a path, so it is reduced to a safe
    // alphabet rather than trusted. Retention sorts these names lexically, so the shape
    // `lgr-<slug>-<kind>-<date>` must stay stable — only the characters are constrained.
    const safeSlug = String(org.slug || orgId).replace(/[^A-Za-z0-9._-]/g, '-')
    // The suffix is constrained to the same alphabet for the same reason the slug is: it ends
    // up in a path, and `assertInsideBundleDir` below is the last line of defence, not the first.
    const suffix = opts.filenameSuffix
      ? `-${String(opts.filenameSuffix).replace(/[^A-Za-z0-9._-]/g, '-')}`
      : ''
    const filename = `lgr-${safeSlug}-${kind}-${opts.date}${suffix}.ndjson.zst`
    const absolutePath = join(dir, filename)
    let written: { bytes: number; sha256: string }
    if (!opts.workDir) assertInsideBundleDir(orgId, absolutePath)
    if (inParts) {
      written = await writeInParts(parts, absolutePath, opts.level ?? (kind === 'full' ? 19 : 3))
    } else {
      const artifact = await compress(Buffer.concat(parts as Buffer[]), kind)
      await writeFile(absolutePath, artifact)
      written = { bytes: artifact.length, sha256: sha256(artifact) }
    }

    logger.info(
      { orgId: String(orgId), kind, collections: sections.length, documentCount, bytes: written.bytes },
      'Backup bundle written',
    )

    return {
      filename,
      path: opts.workDir ? absolutePath : join(String(orgId), 'backups', opts.subdir || '', filename),
      absolutePath,
      ...written,
      manifest,
    }
  } finally {
    await spool?.close()
    if (spoolPath) await rm(spoolPath, { force: true })
  }
}

/** Where a section's documents stand in the spool. */
interface SpoolRange { file: FileHandle; start: number; end: number }
const SPOOL_CHUNK = 1024 * 1024

/** #1718: a bundle whose documents are on disk, compressed straight into its file: never whole in memory. */
async function writeInParts(parts: (Buffer | SpoolRange)[], absolutePath: string, level: number): Promise<{ bytes: number; sha256: string }> {
  const z: any = zlib
  const hash = createHash('sha256')
  let bytes = 0
  const counted = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk) } })
  await pipeline(
    Readable.from((async function* () {
      for (const part of parts) {
        if (Buffer.isBuffer(part)) yield part
        else {
          for (let at = part.start; at < part.end;) {
            const chunk = Buffer.allocUnsafe(Math.min(SPOOL_CHUNK, part.end - at))
            const { bytesRead } = await part.file.read(chunk, 0, chunk.length, at)
            if (!bytesRead) throw new Error('the rows of this backup are not whole on the disk')
            yield chunk.subarray(0, bytesRead)
            at += bytesRead
          }
        }
      }
    })()),
    z.createZstdCompress({ params: { [z.constants.ZSTD_c_compressionLevel]: level } }),
    counted,
    createWriteStream(absolutePath, { flags: 'wx', mode: 0o600 }),
  ).catch(async e => {
    // Half a bundle is the org's data in the clear, and no bundle. One that was there before is not this run's to take.
    if (e?.code !== 'EEXIST') await rm(absolutePath, { force: true })
    throw e
  })
  return { bytes, sha256: hash.digest('hex') }
}

/**
 * Is this the artifact of a bundle a person asked for? `POST /create` suffixes those
 * `manual-<variant>-<HHMMSS>`, straight after the date.
 *
 * ⚠ Read off the END of the name, never by looking for `-manual-` anywhere in it: the slug comes
 * first and is the org's own text, so an org called `acme-manual-co` would have had every one of
 * its nights counted as somebody's button press.
 */
const MANUAL_BUNDLE_RE = /-\d{4}-\d{2}-\d{2}-manual-[a-z]+-\d{6}\.ndjson\.zst$/
export const isManualBundle = (filename: string) => MANUAL_BUNDLE_RE.test(filename)

/**
 * FR-13.8's rule, applied to Layer 2: keep N GENERATIONS, never delete by age.
 *
 * ⚠ `find -mtime +N -delete` — or its JavaScript equivalent — can delete the last good copy
 * after a run of failed nights, which is exactly the scenario a backup exists for. Counting
 * generations cannot: if only one bundle exists, it survives whatever its date.
 *
 * Artifacts are named `lgr-<slug>-<kind>-<YYYY-MM-DD>.ndjson.zst`, so within one org and kind
 * lexical order IS chronological. Pruning is per kind, so a run of deltas cannot evict fulls.
 *
 * The bundles a person asked for are a class of their own (`config.backup.keepManualPerOrg`): they
 * never count against the nights, and the nights never count against them.
 *
 * Returns the filenames removed, so the caller can mark their runs and the operator can see
 * it happened.
 */
export async function pruneBundles(
  orgId: string,
  kind: 'full' | 'delta',
  keep = config.backup.keepPerOrg,
): Promise<string[]> {
  const dir = bundleDir(orgId)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []   // nothing written yet
  }

  const mine = entries
    .filter(f => f.endsWith('.ndjson.zst') && f.includes(`-${kind}-`))
    .sort()
    .reverse()

  // A bundle a person asked for (`POST /create`: `…-manual-<variant>-<time>`) is kept in a class of
  // its own. ⚠ Counted together with the nights, every press of the button pushed a night out: an
  // org admin making three a day would have cut fourteen nights of history to under four.
  const manual = mine.filter(isManualBundle)
  const nightly = mine.filter(f => !isManualBundle(f))
  const victims = [
    ...nightly.slice(Math.max(keep, 1)),
    // Floored at 1 like the nights: the bundle this very run has just written must outlive its prune.
    ...manual.slice(Math.max(config.backup.keepManualPerOrg, 1)),
  ]
  const removed: string[] = []
  for (const f of victims) {
    try {
      await unlink(join(dir, f))
      removed.push(f)
    } catch (e: any) {
      logger.warn({ orgId, file: f, err: e?.message }, 'Backup prune failed for one artifact')
    }
  }
  if (removed.length) {
    logger.info({ orgId, kind, kept: keep, removed: removed.length }, 'Pruned old backup bundles')
  }
  return removed
}

/**
 * FR-13.31 — read a bundle's plaintext, then walk it ONE LINE AT A TIME.
 *
 * ⚠ The obvious `plain.split('\n')` is a second full copy of the payload, on top of the
 * compressed buffer and the decompressed one. At today's 3.2 MiB that is invisible; at the
 * §2.3 year-10 projection it is not, and both of this module's readers — a restore and
 * `verifyBundle`, which runs on every bundle the nightly job builds — are exactly the moments
 * a process must not die of memory pressure. Both go through here.
 *
 * This scans the buffer for newlines and decodes each line as it is yielded, so only one
 * document is materialised at a time. The caller decides what to keep.
 */
export function* iterateBundleLines(plain: Buffer): Generator<string> {
  let start = 0
  while (start < plain.length) {
    let end = plain.indexOf(0x0a, start)
    if (end === -1) end = plain.length
    if (end > start) yield plain.toString('utf8', start, end)
    start = end + 1
  }
}

/** The compressed artifact's plaintext. Separate from `readFile` so callers say what they mean. */
export async function readBundlePlain(absolutePath: string): Promise<Buffer> {
  return decompress(await readFile(absolutePath))
}

/** Read a bundle's manifest without materialising its documents. */
export async function readBundleManifest(absolutePath: string): Promise<BackupBundleManifest> {
  const plain = decompress(await readFile(absolutePath)).toString('utf8')
  const nl = plain.indexOf('\n')
  const header = JSON.parse(plain.slice(0, nl === -1 ? undefined : nl))
  if (header?.format !== BUNDLE_FORMAT) throw new Error(`not an ${BUNDLE_FORMAT} bundle`)
  return header.manifest
}

/**
 * FR-13.12 — prove the manifest against the bundle rather than trusting it.
 *
 * Re-hashes every section and re-counts every document line. Any mismatch is reported per
 * collection; the caller decides. A restore MUST run this before writing anything
 * (FR-13.31), and `verify-backups.sh`'s Layer-1 equivalent is the same idea one layer down.
 */
export async function verifyBundle(absolutePath: string, expectedBundleSha?: string): Promise<BackupVerifyResult> {
  if (expectedBundleSha && (await shaOfFile(absolutePath)) !== expectedBundleSha) {
    // Checked FIRST and reported alone: if the artifact changed, nothing inside it is evidence
    // of anything.
    return {
      ok: false,
      bundleShaOk: false,
      collections: [],
      documentCount: 0,
      problems: ['bundle sha256 does not match the recorded value'],
    }
  }
  // ⚠ In parts (#1729): neither the artifact nor its plaintext is ever whole in memory, at the exact moment a process must
  // not die of memory pressure: `runBackupForOrg` verifies every bundle it builds.
  return verifyParts(createReadStream(absolutePath))
}

/** The SHA-256 of a file, read a piece at a time. */
export async function shaOfFile(absolutePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const piece of createReadStream(absolutePath) as AsyncIterable<Buffer>) hash.update(piece)
  return hash.digest('hex')
}

/**
 * #1718: {@link verifyBundle} for a script whose memory is small: the artifact is opened a chunk at a time, so neither
 * its plaintext nor a second copy is ever whole in memory. `onDocument` is told each document's line and its model, in
 * the one walk that verifies. ⚠ What it was told counts only once the answer is `ok`.
 */
export async function verifyBundleInParts(artifact: Buffer, onDocument?: (model: string, line: string) => void): Promise<BackupVerifyResult> {
  return verifyParts(Readable.from([artifact]), onDocument)
}

async function verifyParts(artifact: Readable, onDocument?: (model: string, line: string) => void): Promise<BackupVerifyResult> {
  const verifier = bundleVerifier(onDocument)
  const breathe = breather()
  const z: any = zlib
  const opened = artifact.pipe(z.createZstdDecompress())
  artifact.on('error', e => opened.destroy(e))
  let rest: Buffer[] = []
  for await (const chunk of opened as AsyncIterable<Buffer>) {
    await breathe()
    let start = 0
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      const line = rest.length ? Buffer.concat([...rest, chunk.subarray(start, end)]).toString('utf8') : chunk.toString('utf8', start, end)
      rest = []
      start = end + 1
      if (line && !verifier.line(line)) return verifier.finish()
    }
    // A copy: a line cut by the chunk's end must not hold the whole chunk.
    if (start < chunk.length) rest.push(Buffer.from(chunk.subarray(start)))
  }
  if (rest.length) verifier.line(Buffer.concat(rest).toString('utf8'))
  return verifier.finish()
}

/** The verification itself, fed one line at a time by whoever reads the bundle. `line` answers false when the rest says nothing. */
function bundleVerifier(onDocument?: (model: string, line: string) => void) {
  const problems: string[] = []
  const seen = new Map<string, { count: number; hash: ReturnType<typeof createHash> }>()
  let current: { count: number; hash: ReturnType<typeof createHash> } | null = null
  let model = ''
  let manifest: BackupBundleManifest | undefined
  let unknown: string | undefined
  let index = 0

  function line(text: string): boolean {
    if (index++ === 0) {
      const header = JSON.parse(text || '{}')
      if (header?.format !== BUNDLE_FORMAT) {
        unknown = `unknown format: ${header?.format}`
        return false
      }
      manifest = header.manifest
      return true
    }
    if (text.startsWith('{"$collection":')) {
      current = { count: 0, hash: createHash('sha256') }
      model = JSON.parse(text).$collection
      seen.set(model, current)
      return true
    }
    if (!current) {
      problems.push(`document line ${index} precedes any collection marker`)
      return true
    }
    current.count++
    // The section body is the document lines INCLUDING their newlines — the same bytes
    // `buildBundle` hashed, which is why a bundle written by either implementation verifies.
    current.hash.update(text)
    current.hash.update('\n')
    onDocument?.(model, text)
    return true
  }

  function finish(): BackupVerifyResult {
    if (unknown) return { ok: false, bundleShaOk: true, collections: [], documentCount: 0, problems: [unknown] }
    if (!manifest) {
      return { ok: false, bundleShaOk: true, collections: [], documentCount: 0, problems: ['the bundle has no header'] }
    }

    const { problems: found, collections } = manifestProblems(manifest, seen)
    problems.push(...found)

    const documentCount = [...seen.values()].reduce((n, s) => n + s.count, 0)
    return { ok: problems.length === 0, bundleShaOk: true, collections, documentCount, problems, manifest }
  }
  return { line, finish }
}
