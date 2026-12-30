import { errorWords } from 'services/biz/duplicate-words'
import { Elysia, t } from 'elysia'
import { join } from 'node:path'
import { mkdir, rename, stat } from 'node:fs/promises'
import { AuthService } from '../auth/auth.service.js'
import { BodyTooLargeError, receiveFormFile, type ReceivedFile } from '../lib/form-file.js'
import { allowLongRequest } from '../lib/long-request.js'
import { BackupRun, Org, RestoreRun } from 'db/models'
import { mongoose } from 'db/connection'
import { config, nodeRole } from 'config'
import { runBackupForOrg, toldRuns } from 'services/biz/backup/backup-runner.service'
import { bundleDir, verifyBundle, BUNDLE_DATE_RE } from 'services/biz/backup/backup-bundle.service'
import { admitUpload, safetyCopies, uploadName, uploadStagingDir } from 'services/biz/backup/backup-uploads'
import { roomTold } from 'services/biz/backup/backup-status.service'
import { asTold } from 'services/biz/backup/restore-alive'
import { shownRuns } from 'services/biz/backup/restore-report'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { isSysAdmin } from 'services/biz/sys-admin'
import { can, grantOf } from 'services/biz/access/evaluate'
import { orgLocalParts } from 'services/biz/digest/daily-digest.service'
import { zoneOrBulgarian } from 'services/biz/local-day'

/**
 * FR-13.15 (#24) — the per-org backup's operator surface.
 *
 * The Administrator's only (FR-27 P3-5, #529: the role's grant is `all`; until then the raw
 * `role !== 'admin'` guard). This is the ORG's own backup: creating and downloading it is org-admin work
 * (arguably GDPR portability), and that includes the screen's "Create backup now"
 * (`POST /create`, within `orgAdminCreateRefusal`'s limits). The *restoring* half is a
 * different animal entirely — §5.7 gates that behind a separate, fail-closed sys-admin
 * allow-list, because `admin` is org-scoped and handing a shop owner a button that deletes
 * issued fiscal documents is exactly what FR-13.26 forbids.
 *
 * ⚠ Every route carries its own explicit `if (!user) return status(401)`. Per CLAUDE.md the
 * `isSignIn` macro does not by itself reject anonymous callers on these controllers — that
 * check is load-bearing, not defensive.
 *
 * ⚠ Every route ALSO checks that the caller belongs to the org in the URL. See `guard()`.
 *
 * ⚠ Artifacts are streamed through this authenticated handler only. They live under
 * `<UPLOAD_DIR>/<orgId>/backups/`, which no static handler serves (FR-13.24).
 */

/**
 * The whole authorisation check for this controller: signed in, an admin, and an admin OF
 * THIS ORG.
 *
 * ⚠ That last clause is not redundant, and its absence was a cross-tenant data leak. Every
 * route here is `/org/:orgId/…` and the role check only asks whether the caller is *an*
 * admin — of anywhere. `tenantPlugin` does not save this either: its `pre` hooks are no-ops
 * (`db/src/plugins/tenant.plugin.ts:14-24`), so nothing downstream re-checks the tenant, and
 * `buildBundle` filters on the orgId in the ROUTE. Without this comparison, the admin of any
 * org could POST `/org/<someone-else>/backup/run` and then GET its download, walking away
 * with another tenant's entire database — including `User` rows, whose `password` field is
 * not `select: false`, so bcrypt hashes come too.
 *
 * Returns an error response to return, or `null` when the caller may proceed.
 */
function guard(user: any, orgId: string, status: any) {
  if (!user) return status(401, { message: 'Unauthorized' })
  // FR-27 P3-5: the Administrator role (every capability); the token's legacy role is no longer read.
  if (!grantOf(user).all) return status(403, { message: 'Admin only' })
  // Compared as strings: `user.orgId` arrives from the JWT, `orgId` from the path.
  if (String(user.orgId || '') !== String(orgId)) {
    return status(403, { message: 'This backup belongs to a different organisation' })
  }
  return null
}

/**
 * FR-13.26 — the whole of the authorisation for §5.7, and it fails CLOSED.
 *
 * ⚠ An empty `config.backup.sysAdmins` means this returns 403 to EVERYONE, including an org
 * `admin`. That is the requirement, not an unconfigured state to be tolerated: `admin` is
 * org-scoped (`config/constants.ts:1`), so gating restore on it would give the regal-pz shop
 * owner a button that deletes issued fiscal documents and rolls invoice numbering backwards
 * into numbers already in customers' hands. LGR has no platform-operator identity; this list
 * is the smallest one that can exist without a model change, a `PermissionSet` backfill and a
 * re-login (FR-13.26 P1 vs P2).
 *
 * ⚠ Portal routes carry NO client-side role gating. Hiding the nav entry hides nothing — a
 * signed-in user can type the URL, and the SPA will render the screen. This function is the
 * entire control, which is why every §5.7 route calls it explicitly rather than relying on a
 * guard applied somewhere up the tree.
 *
 * Matching is case-insensitive against both the id and the email, so an operator can be
 * listed either way and a mixed-case address in the config still works.
 */
function requireSysAdmin(user: any, orgId: string, status: any) {
  const denied = guard(user, orgId, status)
  if (denied) return denied

  // Normalised HERE as well as at parse time: `config` is mutable, and a value set by
  // anything other than the env parser (a test, a future admin screen) must not be able to
  // make the comparison case-sensitive by accident.
  const allow = config.backup.sysAdmins.map(s => String(s).toLowerCase())
  if (!allow.length) {
    return status(403, {
      message: 'The backup administration surface is not enabled on this server',
      detail: 'BACKUP_SYS_ADMINS is unset, so no account may reach it.',
    })
  }
  const id = String(user.id || '').toLowerCase()
  const email = String(user.email || '').toLowerCase()
  if (!allow.includes(id) && !(email && allow.includes(email))) {
    return status(403, { message: 'This action requires a system administrator' })
  }
  return null
}

/** #1729: why a run got no place in line (`restore-queue.ts`). The page has its own words for each. */
const IN_LINE = ['restore_in_line', 'restore_person_in_line', 'restore_line_full']

/** Whether the caller passes `requireSysAdmin` in this org: the unbounded restore, an operator's (FR-13.26 P1). */
function sysAdminHere(user: any, orgId: string): boolean {
  return requireSysAdmin(user, orgId, () => 'refused') === null
}

/**
 * #1411 (mend 4): a restore's row as this caller sees it. The addresses of the people an untrusted bundle adds
 * (`admits.addresses`, `restore-bounds.ts#untrustedAdmits`) are shown to the operator only (a system administrator):
 * a role-holder who reads the org's restore history sees their count.
 */
function forViewer<T extends { admits?: { addresses?: string[] } | null } | null | undefined>(run: T, user: any, orgId: string): T {
  if (!run?.admits || sysAdminHere(user, orgId)) return run
  const { addresses: _hidden, ...rest } = run.admits
  return { ...run, admits: rest }
}

/**
 * FR-13.26 P2 (owner, 2026-12-13) — who may reach §5.7: the sys-admin allow-list as before (`requireSysAdmin`), OR a
 * member of THIS org whose role holds `backup.restore`, read live from the role (`can`, the grant the auth plugin
 * attached from the role, never from the token). The capability is owner-granted: the Administrator does not hold it
 * by `all`, only when the org's owner gives it to the role (`config/access/catalogue.ts#OWNER_GRANTED`).
 *
 * A role-holder who is not a system administrator restores BOUNDED (`bounded: true` to the restore service): this
 * org's own bundle only, never a remap, never a person or anything global (`backup-restore.service#boundsRefusal`).
 * `BACKUP_SYS_ADMINS` unset: only role-holders may restore.
 *
 * Returns an error response to return, or `null` when the caller may proceed.
 */
function requireRestorer(user: any, orgId: string, status: any) {
  if (!user) return status(401, { message: 'Unauthorized' })
  if (String(user.orgId || '') !== String(orgId)) {
    return status(403, { message: 'This backup belongs to a different organisation' })
  }
  if (restorerOf(user, orgId)) return null
  return requireSysAdmin(user, orgId, status)
}

/** A member of THIS org whose live grant holds the owner-granted `backup.restore` (FR-13.26 P2). */
function restorerOf(user: any, orgId: string): boolean {
  return !!user && String(user.orgId || '') === String(orgId) && can(user, 'backup.restore')
}

/**
 * On lgrai.app an uploaded bundle is the platform administrator's to restore (`isSysAdmin`), on request: every other
 * restorer restores what this server made itself. On an on-prem master its own restorers upload as before.
 */
function uploadsAreTheOperators(user: any): boolean {
  return nodeRole() === 'global' && !isSysAdmin(user)
}

/** Whether this restore is refused for that: what `source` names is not a bundle this server made (`isOwnBundle`). */
async function refusedAsUpload(user: any, orgId: string, source: ReturnType<typeof sourceFromBody>): Promise<boolean> {
  if (!uploadsAreTheOperators(user)) return false
  const { isOwnBundle } = await import('services/biz/backup/own-bundle')
  return !(await isOwnBundle(orgId, source))
}

/** The screen says it in the reader's language, by the `code`. */
const UPLOAD_BY_ADMIN = {
  code: 'backup_upload_by_admin',
  message: "An uploaded backup is restored by the platform's administrator, on request",
}

/** A bundle a person asked for: `POST /create` gives each one a claim of its own, `manual-<variant>-<time>`. */
const MANUAL_CLAIM = /^manual-/
/** The `BackgroundTask` type of a `POST /create` job: the only kind `GET /task/:taskId` answers about. */
const CREATE_TASK = 'backup-create'
/** A manual run still `running` after this long died with its pod: it no longer holds the button. */
const MANUAL_RUNNING_MS = 30 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * What "Create backup now" asks of an org admin who is not a system administrator, beyond `guard`.
 *
 * Each press is a full export of the org onto a volume every org shares, and anyone may found an
 * org and be its admin. So: one at a time, and `config.backup.manualPerDay` in any 24 hours,
 * counted per ORG (its admins share the allowance, and an operator's creates count toward it).
 * The route also keeps these bundles on this server and unmailed, and `pruneBundles` counts them
 * apart from the nights.
 *
 * ⚠ A check, not a lock: two admins pressing within the same instant can both pass it. The cap
 * is there to bound a habit, and one bundle over it costs a few megabytes.
 */
async function orgAdminCreateRefusal(orgId: string): Promise<{ status: 409 | 429; code: string; message: string } | null> {
  const now = Date.now()
  const recent: any[] = await BackupRun.find(
    { orgId, claimKey: MANUAL_CLAIM, startedAt: { $gte: new Date(now - DAY_MS) } },
    { status: 1, startedAt: 1 },
  ).lean().exec()
  if (recent.some(r => r.status === 'running' && new Date(r.startedAt).getTime() > now - MANUAL_RUNNING_MS)) {
    return { status: 409, code: 'backup_running', message: 'A backup of this organisation is being made right now' }
  }
  if (recent.length >= config.backup.manualPerDay) {
    return {
      status: 429,
      code: 'backup_daily_limit',
      message: `This organisation has made ${recent.length} backups in the last 24 hours, and ${config.backup.manualPerDay} is the limit`,
    }
  }
  return null
}

/** A run id must be an ObjectId, or `findOne` throws a CastError and the caller sees a 500. */
function badId(id: string): boolean {
  return !mongoose.Types.ObjectId.isValid(id)
}

/**
 * Normalise the `source` a §5.7 body names into the shape the restore service takes.
 *
 * Only three source types exist and an unknown one becomes `path`, which `resolveSource`
 * then refuses unless the path resolves inside the org's own backup directory — an unknown
 * type must not fall through to something more permissive than the ones we listed.
 */
function sourceFromBody(b: any): { type: 'run' | 'path' | 'upload'; runId?: string; path?: string } {
  const raw = b?.source || {}
  const type = raw.type === 'run' ? 'run' : raw.type === 'upload' ? 'upload' : 'path'
  return { type, runId: raw.runId ? String(raw.runId) : undefined, path: raw.path ? String(raw.path) : undefined }
}

/** The org-local day a run started today is claimed under. */
async function claimDateFor(orgId: string): Promise<string> {
  const org: any = await Org.findById(orgId, { settings: 1 }).lean().exec()
  const { date } = orgLocalParts(new Date(), zoneOrBulgarian(org?.settings?.timezone)) // #1402: as the runner claims it
  return date
}

export const backupController = new Elysia({ prefix: '/org/:orgId/backup' })
  .use(AuthService)

  /**
   * Build a bundle now.
   *
   * ⚠ `force` defaults to **false**. It used to default to true (`b.force !== false`), which
   * meant a bare `POST /run` always took over any live claim — so a manual run that happened
   * to land while the nightly one was building produced two builders writing the SAME
   * absolute path for the same org/kind/date, with the row's recorded `sha256` describing
   * whichever finished last. Forcing is still available; it just has to be asked for.
   */
  .post(
    '/run',
    async ({ params: { orgId }, body, user, status }) => {
      const denied = guard(user, orgId, status)
      if (denied) return denied

      const b = (body || {}) as any
      const kind = b.kind === 'delta' ? 'delta' : 'full'
      // ⚠ `date` reaches the artifact FILENAME, which is persisted and later joined back onto
      // `bundleDir()` by `/download`. Unvalidated, `../../../../x` wrote outside the org's
      // directory and was then streamed back over HTTP. `buildBundle` re-checks this for the
      // same reason; neither check is the other's backup.
      if (b.date !== undefined && !BUNDLE_DATE_RE.test(String(b.date))) {
        return status(422, { message: 'date must be YYYY-MM-DD' })
      }
      const date = b.date || await claimDateFor(orgId)

      const outcome = await runBackupForOrg(orgId, date, {
        kind,
        force: b.force === true,
        actorUserId: user!.id,
      })
      if (!outcome) {
        return status(409, {
          message: 'A backup for today is already running, or has used up its attempts. Pass force to override.',
        })
      }
      if (outcome.status === 'failed') {
        return status(500, { message: 'Backup failed', detail: outcome.reason })
      }
      return outcome
    },
    {
      isSignIn: true,
      body: t.Optional(t.Object({
        kind: t.Optional(t.String()),
        date: t.Optional(t.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })),
        force: t.Optional(t.Boolean()),
      })),
    },
  )

  /**
   * History: sizes, checksums, per-collection counts, and whether the mail carried it. Also a role-holder's of
   * `backup.restore` (FR-13.26 P2), who picks a listed run to restore from it; downloading one stays the Administrator's.
   */
  .get('/runs', async ({ params: { orgId }, query, user, status }) => {
    const denied = restorerOf(user, orgId) ? null : guard(user, orgId, status)
    if (denied) return denied

    const size = Math.min(Number(query.size) || 30, 100)
    const runs = toldRuns(await BackupRun.find({ orgId }).sort({ startedAt: -1 }).limit(size).lean().exec())
    return { runs, total: runs.length, room: await roomTold(orgId) }
  }, { isSignIn: true })

  /** Re-verify a stored bundle against its own manifest — proof, not assumption (FR-13.12). */
  .get('/:id/verify', async ({ params: { orgId, id }, user, status }) => {
    const denied = guard(user, orgId, status)
    if (denied) return denied
    if (badId(id)) return status(404, { message: 'No such backup' })

    const run: any = await BackupRun.findOne({ _id: id, orgId }).lean().exec()
    if (!run?.filename) return status(404, { message: 'No such backup' })

    try {
      const result = await verifyBundle(join(bundleDir(orgId), run.filename), run.sha256)
      return result
    } catch (e: any) {
      return status(500, { message: 'Verification could not run', detail: e?.message })
    }
  }, { isSignIn: true })

  /**
   * Stream the artifact. Authenticated, org-scoped, and audited (FR-13.24, FR-13.25).
   *
   * `files`: the files bundle beside it (#1744), without which a restore elsewhere has the rows alone. ⚠ On a master it holds the whole
   * upload tree, the exports of moves too, so it takes who may restore as well as the Administrator.
   */
  .get('/:id/download', async ({ params: { orgId, id }, query, user, status, set }) => {
    const denied = guard(user, orgId, status) ?? (query.files ? requireRestorer(user, orgId, status) : null)
    if (denied) return denied
    if (badId(id)) return status(404, { message: 'No such backup' })

    const run: any = await BackupRun.findOne({ _id: id, orgId }).lean().exec()
    const filename = query.files ? run?.filesFilename : run?.filename
    if (!filename) return status(404, { message: 'No such backup' })

    // `bundleDir(orgId)` + the stored basename. The row is fetched by `{_id, orgId}`, so one
    // org cannot name another's artifact — and `buildBundle` now refuses to write a filename
    // that escapes this directory, so the stored value cannot point outside it either.
    const absolute = join(bundleDir(orgId), filename)
    try {
      await stat(absolute)
    } catch {
      // Expected once retention has moved past it — the row is history, not a promise.
      return status(410, {
        message: run.artifactPruned
          ? 'This backup has been rotated out by retention'
          : 'The artifact is no longer on disk',
        detail: filename,
      })
    }

    createAuditEntry({
      orgId, userId: user!.id, action: 'export', module: 'admin',
      entityType: 'backup', entityId: String(run._id), entityName: filename,
    })

    set.headers['content-type'] = 'application/zstd'
    set.headers['content-disposition'] = `attachment; filename="${filename}"`
    return Bun.file(absolute)
  }, { isSignIn: true, query: t.Object({ files: t.Optional(t.Literal('1')) }) })

  /**
   * Mail the latest bundle's manifest to the CALLER ONLY, never to a configured list.
   * The FR-11 precedent: a "test" that mails the whole company is not a test.
   *
   * ⚠ This no longer BUILDS anything. It used to call `runBackupForOrg(..., force: true)`,
   * so a "test email" silently overwrote today's real backup row and re-ran a full export of
   * the organisation — a read-shaped button with a write-shaped effect. It now mails the most
   * recent completed run, which is also a more honest test: it exercises the mail path
   * against the artifact an operator would actually receive.
   */
  .post('/test-email', async ({ params: { orgId }, user, status }) => {
    const denied = guard(user, orgId, status)
    if (denied) return denied
    if (!user!.email) return status(422, { message: 'Your account has no email address' })
    if (!config.email.sendgridApiKey) {
      return status(503, { message: 'Email is not configured on this server' })
    }

    const run: any = await BackupRun.findOne({ orgId, status: 'completed' })
      .sort({ startedAt: -1 }).lean().exec()
    if (!run?.filename) {
      return status(409, { message: 'This organisation has no completed backup to mail yet' })
    }

    const { mailExistingRun } = await import('services/biz/backup/backup-runner.service')
    const result = await mailExistingRun(orgId, run, user!.email)
    if (!result.emailed) {
      return status(502, { message: 'The mail could not be sent', detail: result.skippedReason })
    }
    return { sent: true, to: user!.email, filename: run.filename, skippedReason: result.skippedReason }
  }, { isSignIn: true })

  /**
   * What the CALLER may do on the backup screen — a presentation probe, not a gate.
   *
   * `sysAdmin`: §5.7, the restoring half. Answers 200 with `false` rather than 403,
   * deliberately: the nav entry has to be able to ask this question without the answer itself
   * being an error, and hiding the entry is cosmetic anyway (see `requireSysAdmin`).
   * `create`: the org's own admin may press "Create backup now", and anyone this route answers
   * at all is one. `createPerDay` is the limit the screen tells them about; an operator has
   * none, so it is absent for one. Nothing is authorised by this route.
   * `restore` (FR-13.26 P2): whether §5.7 answers this caller (`requireRestorer`): a system administrator, or a role
   * holding `backup.restore`. Such a role-holder who is not this org's Administrator is answered too, `create: false`.
   * `upload`: whether that restorer may also restore a file of their own (`uploadsAreTheOperators`).
   */
  .get('/access', async ({ params: { orgId }, user, status }) => {
    const restorer = restorerOf(user, orgId)
    const denied = restorer ? null : guard(user, orgId, status)
    if (denied) return denied
    const admin = !!grantOf(user).all
    const sysAdmin = admin && isSysAdmin(user)
    return {
      sysAdmin,
      configured: config.backup.sysAdmins.length > 0,
      create: admin,
      restore: sysAdmin || restorer,
      ...(sysAdmin || restorer ? { uploadMaxBytes: config.backup.restoreMaxUploadBytes } : {}),
      upload: (sysAdmin || restorer) && !uploadsAreTheOperators(user),
      ...(sysAdmin || !admin ? {} : { createPerDay: config.backup.manualPerDay }),
    }
  }, { isSignIn: true })

  /**
   * FR-13.29 — "Create backup now", as a `BackgroundTask`.
   *
   * ⚠ Dispatches and returns; it never builds inside the request. The Files app already paid
   * for this lesson: the OCR sidecar draft at ~53 s exceeded the ingress proxy timeout and had
   * to become an async job. Today's bundle takes seconds — at the §2.3 year-10 volumes
   * (737k documents, ~6.9 GB of `docs/`) it will not, and the shape must be right before the
   * data grows into it rather than after.
   *
   * For the org's own admin, like the rest of the org's own backup (`guard`). ⚠ A system
   * administrator's create is the full one: either variant, pushed off-site, mailed, as often
   * as they like. An org admin's is the rows only, kept on this server and unmailed, one at a
   * time and a few a day (`orgAdminCreateRefusal`): what a person who can found an org by
   * signing up may safely be handed. They download it from the list like any other.
   */
  .post(
    '/create',
    async ({ params: { orgId }, body, user, status }) => {
      const denied = guard(user, orgId, status)
      if (denied) return denied
      const operator = isSysAdmin(user)

      const b = (body || {}) as any
      const variant = b.variant === 'full' ? 'full' : 'data'
      if (!operator) {
        // The document files are gigabytes on the shared volume. A refusal says so, where quietly
        // making the smaller bundle would hand back something other than what was asked for.
        if (variant === 'full') {
          return status(403, {
            code: 'backup_full_needs_sys_admin',
            message: 'A backup that includes the document files requires a system administrator',
          })
        }
        const refused = await orgAdminCreateRefusal(orgId)
        if (refused) return status(refused.status, { code: refused.code, message: refused.message })
      }
      const date = await claimDateFor(orgId)
      // One token identifies this create everywhere: it suffixes the artifact AND is the row's
      // `claimKey`, so a bundle on disk and the row describing it cannot drift apart. Seconds
      // resolution is enough — a second create inside the same second would land on the same
      // row, which is the old behaviour for a case no operator can produce by hand.
      const stamp = `manual-${variant}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`

      const { startJob, updateProgress, completeJob, failJob } = await import('services/background/task.service')
      const task = await startJob(orgId, user!.id, CREATE_TASK, { variant, date })

      // ⚠ Not awaited. The floating promise is the point of the route; every terminal state
      // is written onto the task, so a failure lands somewhere the poller reads rather than
      // in an unhandled rejection.
      void (async () => {
        try {
          const outcome = await runBackupForOrg(orgId, date, {
            kind: 'full',
            variant,
            source: 'manual',
            // A manual create never waits on, and never takes, the night's claim: the operator
            // asked for a backup NOW, and "the scheduler already did one at 03:45" is not what
            // they asked — but neither is costing them tonight's. `claimKey` gives this run a
            // claim of its own, so `force` here only ever forces THIS row.
            force: true,
            claimKey: stamp,
            // ⚠ The `variant` belongs in the suffix, not in the base `lgr-<slug>-<kind>-<date>`
            // shape: `pruneBundles` keeps N generations by LEXICAL filename order, so moving a
            // varying segment ahead of the date would make retention evict by variant instead
            // of by age. Without it every manual bundle downloads as `...-full-...` whatever
            // the operator picked, because that segment is `kind` (full vs delta) and never
            // `variant` (rows-only vs rows+docs) — two axes that share both their words.
            filenameSuffix: stamp,
            actorUserId: user!.id,
            ...(operator ? {} : { offsite: false, mail: false }),
            onProgress: (percent, message, stage) => { void updateProgress(String(task.id), percent, message, stage) },
          })
          if (!outcome || outcome.status === 'failed') {
            await failJob(String(task.id), outcome?.reason || 'the backup did not run')
            return
          }
          await completeJob(String(task.id), outcome as any)
        } catch (e: any) {
          await failJob(String(task.id), e ? errorWords(e) : 'the backup failed')
        }
      })()

      return { taskId: String(task.id), variant, date }
    },
    {
      isSignIn: true,
      body: t.Optional(t.Object({ variant: t.Optional(t.String()) })),
    },
  )

  /**
   * Poll a `POST /create` job. Same shape as the files API's `/files/task/:taskId` (`api/src/files`).
   *
   * ⚠ Reads the in-process store first and falls back to the row, because the two answer
   * different questions: the store knows about the job running in THIS pod right now, the row
   * survives a restart and a different pod picking up the poll. Neither alone is enough.
   *
   * ⚠ A `backup-create` task of this org and nothing else. The org's other background jobs (a
   * document analysis, an import) each have a route with its own permission, and this one must
   * not be a second door to their results.
   *
   * `stage` is what the run is doing now, as a code (`BackupStage`, #772): the screen says it in
   * its reader's language, where `logs` are this server's own English lines. Both answers carry
   * it, the stored row's too: the poll may reach a pod that never ran the job.
   */
  .get('/task/:taskId', async ({ params: { orgId, taskId }, user, status }) => {
    const denied = guard(user, orgId, status)
    if (denied) return denied

    const { taskStore } = await import('services/background/task.store')
    const live = taskStore.get(taskId)
    if (live && String(live.orgId) === String(orgId) && live.type === CREATE_TASK) {
      return {
        status: live.status, progress: live.progress, stage: live.stage,
        logs: live.logs.slice(-20), result: live.result, error: live.error,
      }
    }
    if (badId(taskId)) return status(404, { message: 'No such task' })
    const { BackgroundTask } = await import('db/models')
    const row: any = await BackgroundTask.findOne({ _id: taskId, orgId, type: CREATE_TASK }).lean().exec()
    if (!row) return status(404, { message: 'No such task' })
    return {
      status: row.status, progress: row.progress, stage: row.stage,
      logs: (row.logs || []).slice(-20), result: row.result, error: row.error,
    }
  }, { isSignIn: true })

  // ── §5.7 — the system-administrator surface ────────────────────────────────────
  //
  // Everything below is gated on `requireRestorer` (the allow-list, or since FR-13.26 P2 the owner-granted
  // `backup.restore`, bounded to this org), never on `guard` alone.
  //
  // ⚠ Open decision 2 on issue #24 ("should create + download of an org's OWN backup stay
  // self-service?") is answered here by splitting the screen rather than the routes' names:
  // everything above remains org-admin — an org exporting its own data is arguably GDPR
  // portability, and it shipped that way — while everything that can WRITE to live data, or
  // that reaches across a tenant boundary, is behind the allow-list. The dividing line is
  // destructiveness, not tidiness.

  /**
   * FR-13.30 — get an artifact onto the server without a 50 MB ceiling in the way.
   *
   * ⚠ `config.upload.maxFileSize` is 50 MB and is NOT used here: a `full` bundle exceeds it
   * today and a `data` bundle does around year 8, so sharing the documents cap would make
   * upload fail on exactly the artifacts it exists to carry. Restoring the org's own most
   * recent bundle needs no upload at all — `restore/inspect` takes a `runId`.
   *
   * ⚠ `parse: 'none'` (#1729): the body is not read until the caller is known, and then a piece at a time onto the disk
   * (`receiveFormFile`), never whole in memory: so it takes one small place at the gate, with its own limit (`TO_DISK` in `lib/request-bodies.ts`).
   *
   * The file lands in `backups/uploads/`, inside the tree `resolveSource` will accept and
   * outside the one nightly retention prunes.
   */
  .post(
    '/upload',
    async ({ params: { orgId }, request, server, user, status }) => {
      const denied = requireRestorer(user, orgId, status)
      if (denied) return denied
      if (uploadsAreTheOperators(user)) return status(403, UPLOAD_BY_ADMIN)
      allowLongRequest(server, request)

      const dir = uploadStagingDir(orgId)
      await mkdir(dir, { recursive: true })
      // Under a name of the server's own while it comes: what has not come whole is no bundle, and is taken away again.
      const arriving = join(dir, `.${crypto.randomUUID()}.part`)
      let file: ReceivedFile | null
      // The disk is everybody's: one upload at a time for an organisation, which keeps the newest few.
      let ended: () => void
      try {
        ended = await admitUpload(orgId, Number(request.headers.get('content-length')) || config.backup.restoreMaxUploadBytes)
      } catch (e: any) {
        if (!e?.code?.startsWith?.('backup_upload_')) throw e
        return status(e.code === 'backup_upload_running' ? 409 : 507, { code: e.code, message: e.message, room: e.room })
      }
      try {
        file = await receiveFormFile(request, arriving, config.backup.restoreMaxUploadBytes)
      } catch (e) {
        if (!(e instanceof BodyTooLargeError)) throw e
        return status(413, {
          code: 'backup_upload_too_large',
          message: 'That bundle is larger than this server accepts',
          detail: `the limit is ${Math.floor(e.max / 1024 / 1024)} MB`,
          maxBytes: e.max,
        })
      } finally {
        ended()
      }
      if (!file) return status(400, { message: 'No bundle was uploaded' })
      // The uploaded name is attacker-controlled text that becomes a path. Reduced to a safe
      // alphabet and stamped, so two uploads of `backup.zst` cannot silently replace each other.
      const filename = uploadName(file.name)
      const safe = filename.replace(/^\d+-/, '')
      await rename(arriving, join(dir, filename))

      createAuditEntry({
        orgId, userId: user!.id, action: 'create', module: 'admin',
        entityType: 'restore', entityId: filename, entityName: `uploaded ${safe}`,
      })

      // The path is returned RELATIVE to the org's backup directory, which is the only form
      // `resolveSource` needs and the only one worth putting in front of a browser.
      return { path: join('uploads', filename), filename: safe, bytes: file.bytes }
    },
    { isSignIn: true, parse: 'none' },
  )

  /**
   * FR-13.33 — Inspect. The default mode, and the one that writes nothing.
   *
   * Returns the `RestoreRun` whose `_id` is the `inspectionId` an apply must name.
   */
  .post(
    '/restore/inspect',
    async ({ params: { orgId }, body, request, server, user, status }) => {
      const denied = requireRestorer(user, orgId, status)
      if (denied) return denied
      allowLongRequest(server, request)   // #1729: minutes over a large org

      const b = (body || {}) as any
      const { inspectBundle } = await import('services/biz/backup/backup-restore.service')
      try {
        if (await refusedAsUpload(user, orgId, sourceFromBody(b))) return status(403, UPLOAD_BY_ADMIN)
        const run = await inspectBundle(orgId, sourceFromBody(b), { userId: user!.id, email: user!.email }, { bounded: !sysAdminHere(user, orgId) })
        return forViewer(run, user, orgId)
      } catch (e: any) {
        return status(422, { ...(IN_LINE.includes(e?.code) ? { code: e.code } : {}), message: 'The bundle could not be inspected', detail: e && errorWords(e) })
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        source: t.Object({
          type: t.String(),
          runId: t.Optional(t.String()),
          path: t.Optional(t.String()),
        }),
      }),
    },
  )

  /**
   * FR-13.33/13.34/13.36 — the writing modes.
   *
   * Every refusal below is a 4xx with the reason in it, because each one is a decision the
   * operator has to be able to act on: inspect first, ask for a remap, type the slug, use
   * Merge because this org has a fiscal device.
   */
  .post(
    '/restore/apply',
    async ({ params: { orgId }, body, request, server, user, status }) => {
      const denied = requireRestorer(user, orgId, status)
      if (denied) return denied
      allowLongRequest(server, request)   // #1729: minutes over a large org

      const b = (body || {}) as any
      const mode = b.mode === 'replace' ? 'replace' : 'merge'
      const { applyRestore } = await import('services/biz/backup/backup-restore.service')
      try {
        if (await refusedAsUpload(user, orgId, sourceFromBody(b))) return status(403, UPLOAD_BY_ADMIN)
        const run = await applyRestore(orgId, sourceFromBody(b), {
          mode,
          remap: b.remap === true,
          confirmSlug: b.confirmSlug,
          inspectionId: String(b.inspectionId || ''),
          restoreFiles: b.restoreFiles === true,
          actor: { userId: user!.id, email: user!.email },
          // FR-13.26 P2: a role-holder's restore stays inside this org (`boundsRefusal`); an operator's is unbounded.
          bounded: !sysAdminHere(user, orgId),
        })
        return forViewer(run, user, orgId)
      } catch (e: any) {
        // A restore that failed AND rolled back is still a 422 — the request was refused and
        // live data is where it started — but the rollback state has to travel with it, since
        // "it failed" and "it failed and your data is back" are different facts.
        return status(422, {
          ...(['restore_running', 'restore_way_back_failed', 'restore_no_administrator', 'restore_files_no_room', 'restore_safety_no_room', ...IN_LINE].includes(e?.code) ? { code: e.code, room: e.room } : {}),
          message: 'The restore did not complete',
          detail: e && errorWords(e),
          restoreRunId: e?.restoreRunId,
          rolledBack: e?.rolledBack,
          rollbackDetail: e?.rollbackDetail,
          safetyFilename: e?.safetyFilename,
        })
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        source: t.Object({
          type: t.String(),
          runId: t.Optional(t.String()),
          path: t.Optional(t.String()),
        }),
        inspectionId: t.String(),
        mode: t.Optional(t.String()),
        remap: t.Optional(t.Boolean()),
        confirmSlug: t.Optional(t.String()),
        restoreFiles: t.Optional(t.Boolean()),
      }),
    },
  )

  /** Restore history — inspections included, because an inspection is an operator act too. */
  .get('/restores', async ({ params: { orgId }, query, user, status }) => {
    const denied = requireRestorer(user, orgId, status)
    if (denied) return denied
    const size = Math.min(Number(query.size) || 20, 100)
    const newest = await RestoreRun.find({ orgId }, { _id: 1 }).sort({ startedAt: -1 }).limit(size).lean().exec()
    const runs = await shownRuns(orgId, newest.map(r => r._id))
    return { runs: (await asTold(runs)).map(r => forViewer(r, user, orgId)), total: runs.length }
  }, { isSignIn: true })

  /** #1812: the safety copies that are there to be restored, for whoever may restore. Each is restored as every backup is: inspected first. */
  .get('/safety-copies', async ({ params: { orgId }, user, status }) =>
    requireRestorer(user, orgId, status) ?? { copies: await safetyCopies(orgId) }, { isSignIn: true })

  /** One restore's full report: counts, clamps, dangling files, rollback state. */
  .get('/restore/:id', async ({ params: { orgId, id }, user, status }) => {
    const denied = requireRestorer(user, orgId, status)
    if (denied) return denied
    if (badId(id)) return status(404, { message: 'No such restore' })
    const [run] = await shownRuns(orgId, [new mongoose.Types.ObjectId(id)])
    if (!run) return status(404, { message: 'No such restore' })
    return forViewer((await asTold([run]))[0], user, orgId)
  }, { isSignIn: true })
