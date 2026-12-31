import { Elysia, t } from 'elysia'
import { can } from 'services/biz/access/evaluate'
import { nodeRole } from 'config'
import { AuthService } from '../auth/auth.service.js'
import { serverStatus, tunnelReach } from 'services/biz/node/server-status'
import { InspectionError, inspectionOf, inspectionView, setInspection } from 'services/biz/node/inspection.service'
import { cloudKeptOf, keptOf, requestCloudKeptImport, requestKeptImport } from 'services/biz/move/kept-import.service'
import { oldCopyHere, oldCopyState, oldCopyView, requestOldCopyRemoval } from 'services/biz/move/old-copy-removal.service'
import { fencedLeftHere, fencedSentOf } from 'services/biz/move/fenced-send'
import { leftOutSheet } from 'services/biz/move/left-out-sheet'
import { getRepos } from 'services/context'
import { MoveError } from 'services/biz/move/move.service'
import { createAuditEntry } from 'services/biz/audit-log.service'
import { thisNode } from 'db/home/home'
import { askWayBack, takeBackWayBack, WayBackError } from 'services/biz/node/way-back-ask.service'

/**
 * A master's own status page (FR-20.98, FR-20.50, plan step P3-8b): what the supervisor last wrote of
 * itself, what this database says of the org, and the Прил. 32 fields ready to copy. On the server
 * itself, for the org's admins, offline above all; 404 on lgrai.app, whose Servers page says what it
 * hears of its servers.
 *
 * `PUT /inspection` (FR-20.47, P3-8e): where the server stands and, off the premises, how an inspector
 * reaches it. The trader declares it in Прил. 32 (Н-18 чл. 52и(1)).
 *
 * `GET /kept`, `POST /kept/:moveId/import` (FR-20.71, P3-7g): what a re-seed kept on this server, and
 * its issued sales brought into the books (`kept-import.service.ts`).
 *
 * `POST /kept/from-cloud` (B41): a run that asks lgrai.app for the issued sales its copy of the org kept and
 * this server lacks, and brings them into the books here at the next tick. `GET /kept` lists the org's runs
 * under `cloud`, beside the re-seeds' copies under `kept`.
 *
 * `GET /old-copy`, `POST /old-copy` (B42): the copy an org left on this server when it moved away, and the
 * request of its administrator to remove it (`old-copy-removal.service.ts`). The request is the one write
 * this page makes for an org whose home is elsewhere: it writes this server's own record, never org data.
 */

function canAdmin(user: any): boolean {
  return can(user, 'servers.manage')
}

const whoAsks = (user: any) => ({ id: String(user.id), name: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username, operatorCode: user.operatorCode })

/** A refusal of the move service as the caller is told it: the service's status, with `{ code, message }`. */
function refused(e: MoveError): Response {
  return Response.json({ code: e.code, message: e.message }, { status: e.statusCode })
}

export const serverStatusController = new Elysia({ prefix: '/org/:orgId/server' })
  .use(AuthService)
  // Whether the page is here for this caller, for the nav: 200 either way, so asking is never an error.
  .get(
    '/here',
    async ({ user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      return { server: nodeRole() === 'master' && canAdmin(user) }
    },
    { isSignIn: true },
  )
  .get(
    '/status',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const s = await serverStatus(orgId)
      if (!s) return status(404, { message: 'Not found' })
      return { status: s }
    },
    { isSignIn: true },
  )
  .put(
    '/inspection',
    async ({ params: { orgId }, user, body, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const reach = await tunnelReach(orgId)
      const before = await inspectionOf(orgId)
      try {
        const after = await setInspection(orgId, String(user.id), body, reach)
        const wire = (i: typeof before) => (i ? { premises: i.premises, path: i.path, detail: i.detail } : null)
        createAuditEntry({
          orgId, userId: String(user.id), operatorCode: user.operatorCode, action: 'update', module: 'admin',
          entityType: 'server', entityId: thisNode(), entityName: 'remote inspection path',
          changes: [{ field: 'inspection', oldValue: wire(before), newValue: wire(after) }],
        })
        return { inspection: inspectionView(after, reach) }
      } catch (e) {
        if (e instanceof InspectionError) return status(e.statusCode, { code: e.code, message: e.message })
        throw e
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        premises: t.String({ maxLength: 20 }),
        path: t.Optional(t.Union([t.String({ maxLength: 20 }), t.Null()])),
        detail: t.Optional(t.Union([t.String({ maxLength: 400 }), t.Null()])),
      }),
    },
  )
  // FR-20.152: back to the version before, for a person who cannot reach the server's own shell.
  .post(
    '/way-back',
    async ({ params: { orgId }, user, body, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const { from, to, askedAt } = await askWayBack(orgId, body, whoAsks(user))
        return { asked: { from, to, askedAt } }
      } catch (e) {
        if (e instanceof WayBackError) return status(e.statusCode, { code: e.code, message: e.message })
        throw e
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        from: t.String({ minLength: 1, maxLength: 60 }),
        to: t.String({ minLength: 1, maxLength: 60 }),
        reason: t.String({ maxLength: 200 }),
      }),
    },
  )
  // Taken back, while the update helper has not taken it up.
  .post(
    '/way-back/take-back',
    async ({ params: { orgId }, user, body, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        await takeBackWayBack(orgId, body.ask, whoAsks(user))
        return { ok: true }
      } catch (e) {
        if (e instanceof WayBackError) return status(e.statusCode, { code: e.code, message: e.message })
        throw e
      }
    },
    { isSignIn: true, body: t.Object({ ask: t.String({ minLength: 1, maxLength: 64 }) }) },
  )
  .get(
    '/kept',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      return { kept: await keptOf(orgId), cloud: await cloudKeptOf(orgId) }
    },
    { isSignIn: true },
  )
  .post(
    '/kept/:moveId/import',
    async ({ params: { orgId, moveId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        return { import: await requestKeptImport(orgId, moveId, { id: String(user.id), operatorCode: user.operatorCode }) }
      } catch (e) {
        if (e instanceof MoveError) return status(e.statusCode as any, { code: e.code, message: e.message })
        throw e
      }
    },
    { isSignIn: true },
  )
  .post(
    '/kept/from-cloud',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const run = await requestCloudKeptImport(orgId, { id: String(user.id), operatorCode: user.operatorCode })
        return { import: { runId: run.runId, state: run.state, requestedAt: run.requestedAt } }
      } catch (e) {
        if (e instanceof MoveError) return refused(e)
        throw e
      }
    },
    { isSignIn: true },
  )
  // The old copy an org left here when it moved away: what is here, and what was asked of it.
  .get(
    '/old-copy',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const { state, name } = await oldCopyState(orgId)
        const { open, last } = await oldCopyHere(orgId)
        return { oldCopy: { state, name, open: oldCopyView(open), last: oldCopyView(last), ...(state === 'fenced' ? { sent: await fencedSentOf(orgId) } : {}) } }
      } catch (e) {
        if (e instanceof MoveError) return refused(e)
        throw e
      }
    },
    { isSignIn: true },
  )
  // #1690: each file of a replaced organization that did not fit its export and is only here.
  .get(
    '/old-copy/left-out',
    async ({ params: { orgId }, query, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      return leftOutSheet(await fencedLeftHere(orgId), { orgId, orgName: (await getRepos().orgs.findById(orgId))?.name ?? '', labels: query.labels })
    },
    { isSignIn: true },
  )
  .post(
    '/old-copy',
    async ({ params: { orgId }, user, body, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (nodeRole() !== 'master') return status(404, { message: 'This page is on the organization\'s server' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const by = { id: String(user.id), iid: user.iid ?? null, username: user.username, firstName: user.firstName, lastName: user.lastName }
        return { oldCopy: { open: oldCopyView(await requestOldCopyRemoval(orgId, body.name, by)) } }
      } catch (e) {
        if (e instanceof MoveError) return refused(e)
        throw e
      }
    },
    { isSignIn: true, body: t.Object({ name: t.String({ minLength: 1, maxLength: 200 }) }) },
  )
