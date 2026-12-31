import { Elysia, t } from 'elysia'
import { can } from 'services/biz/access/evaluate'
import { nodeRole } from 'config'
import { NodeEnrollmentCode, NodeEnrollmentKey, NodeEnrollmentKeyUse, Org, ServerNode } from 'db/models'
import { homeOf } from 'db/home/home'
import { AuthService } from '../auth/auth.service.js'
import { createAuditEntry, recordAuditEntry } from 'services/biz/audit-log.service'
import { paginateQuery } from 'services/utils/pagination'
import { notifyNodeRevoked, notifyServerAsk, rewelcomeNode } from '../websocket/uplink.js'
import { mirrorFilesStatus } from 'services/biz/replication/mirror-blobs'
import { type AskRefusal, askReconcile, mirrorReconcileStatus, reconcileAskStatus } from 'services/biz/replication/reconcile'
import { mirrorSweepStatus } from 'services/biz/replication/mirror-sweep'
import { alarmsOfNodes } from 'services/biz/node/node-alarms'
import { askServer, cloudAskView, takeBackServerAsk } from 'services/biz/node/cloud-ask.service'
import { WayBackError } from 'services/biz/node/way-back-ask.service'
import { mirrorDeadLetterStatus } from 'services/biz/replication/dead-letters'
import {
  NodeError,
  mintNodeEnrollmentCode,
  mintNodeEnrollmentKey,
  nodeToWire,
  orgStateFor,
  presenceOfNodes,
  revokeNodeForOrg,
} from 'services/biz/node/node.service'
import { relayEnabled } from 'services/biz/relay/mail-relay.service'
import { logger } from 'services/logger'

/**
 * The Servers page's API (FR-20.2, plan step P2-1): an org's registered masters, the codes that
 * register one, and taking the org off one. Global only: 404 on a master.
 *
 * - **`admin.settings`, as the Desktops page:** no new permission, so no re-login and no backfill.
 * - **Tenancy:** `:orgId` brings `isForeignOrg`, and every query names the org. A node is listed
 *   for an org only while the org is in its `orgIds`.
 * - ⚠ **The home gate lets the writes through** (`GLOBAL_STATE_WRITES`): they write global's
 *   registry, never the org's data, and revoking a lost master is exactly when the org's home is
 *   that master.
 */

function canAdmin(user: any): boolean {
  return can(user, 'servers.manage')
}

function fail(status: any, e: unknown) {
  if (e instanceof NodeError || e instanceof WayBackError) return status(e.statusCode, { code: e.code, message: e.message })
  throw e
}

const NOT_FOUND = { message: 'Not found' }

/** Who asks, as the ask and the server's audit log name them. */
const whoAsks = (u: any) => ({ id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' ') || String(u.username ?? u.email ?? ''), email: String(u.email ?? ''), operatorCode: u.operatorCode })

/** The Servers page's "Files on lgrai.app" card: the copy of an org whose home is one of its servers. */
async function mirrorOf(orgId: string) {
  const home = await homeOf(orgId)
  return {
    home: home.home, ...(await mirrorFilesStatus(orgId)), reconcile: await mirrorReconcileStatus(orgId), deadLetters: await mirrorDeadLetterStatus(orgId),
    ask: await reconcileAskStatus(orgId), sweep: await mirrorSweepStatus(orgId),
  }
}

/** Why a reconcile cannot be asked for, in words (B32). */
const ASK_REFUSED: Record<AskRefusal, string> = {
  not_mirrored: 'The organization lives on lgrai.app: there is no copy to reconcile.',
  moving: 'The organization is being moved. Reconcile its copy once the move has ended.',
  not_registered: 'The organization\'s server is not registered for it.',
  clone_alarm: 'Two machines answer as this server: decide which one is real first.',
  not_full: 'The server is not linked at Full: lgrai.app keeps no copy of its data.',
  no_copy: 'The server has not sent lgrai.app a copy of this organization yet.',
  went_back: 'lgrai.app refuses what the server sends, or the server\'s database went back: reconciling cannot repair that.',
  reconciling: 'The copy is being reconciled already.',
  asked: 'A reconcile is asked for already; the server has not started it yet.',
}

/** FR-20.59: what global relays for THIS org on the node, and whether its admin set it or it follows the link level. */
function relaysFor(n: any, orgId: string) {
  const set = (n.relays ?? []).find((r: any) => String(r.orgId) === orgId)
  return {
    mail: relayEnabled(n, orgId, 'mail'),
    mailChosen: typeof set?.mail === 'boolean',
    documents: relayEnabled(n, orgId, 'documents'),
    documentsChosen: typeof set?.documents === 'boolean',
  }
}

export const nodeController = new Elysia({ prefix: '/org/:orgId/nodes' })
  .use(AuthService)
  .onBeforeHandle(({ status }) => {
    if (nodeRole() !== 'global') return status(404, NOT_FOUND)
  })

  .get(
    '/',
    async ({ params: { orgId }, query, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const filter: Record<string, any> = { orgIds: orgId }
      if (query.includeRevoked !== 'true') filter.status = 'active'
      const result = await paginateQuery(ServerNode as any, filter, query, { sortBy: 'lastSeenAt', size: 25 })
      const connected = await presenceOfNodes(result.items.map((n: any) => String(n._id)))
      // FR-20.101 (P3-8): each server's alarms; a mirror's lag only this org's.
      const alarms = await alarmsOfNodes(result.items)
      // FR-20.153: the way back and the settle, of the server that writes the org alone.
      const { home } = await homeOf(orgId)
      const asks = new Map(await Promise.all(result.items.filter((n: any) => n.status === 'active' && String(n._id) === home).map(async (n: any) => [String(n._id), await cloudAskView(orgId, n)] as const)))
      return {
        nodes: result.items.map((n: any) => ({
          ...nodeToWire(n),
          wayBack: asks.get(String(n._id)) ?? null,
          connected: connected.get(String(n._id)),
          relays: relaysFor(n, orgId),
          orgState: orgStateFor(n, orgId),
          alarms: (alarms.get(String(n._id)) ?? []).filter(a => !a.orgId || a.orgId === orgId),
        })),
        total: result.total, page: result.page, pageSize: result.size,
      }
    },
    { isSignIn: true },
  )

  /**
   * FR-20.69 (plan step P3-3): the org's files on lgrai.app's mirror while its home is one of its
   * servers: whether they travel at all (the metadata-only option), and how many have arrived.
   */
  .get(
    '/mirror',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      return { mirror: await mirrorOf(orgId) }
    },
    { isSignIn: true },
  )

  /**
   * FR-20.69: metadata only, or the files too. The org's own choice for its own files, on global's
   * part of the org (`settings.node`, which no page overwrites). Files already on the mirror stay
   * there and keep opening. ⚠ Through the home gate (`GLOBAL_STATE_WRITES`): the case it exists for is
   * an org homed on a master.
   */
  .put(
    '/mirror',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const org: any = await Org.findById(orgId, { 'settings.node.mirrorFiles': 1 }).lean()
      if (!org) return status(404, { message: 'Not found' })
      const before = org.settings?.node?.mirrorFiles !== false
      if (before !== body.files) {
        // ⚠ No timestamps: `updatedAt` is the home's field (FR-20.63). Touched here, global's copy of
        // a mirrored org would differ from its home's until the master next sends the org.
        await Org.updateOne({ _id: orgId }, { $set: { 'settings.node.mirrorFiles': body.files } }, { timestamps: false })
        const home = await homeOf(orgId, { fresh: true })
        const change = { field: 'settings.node.mirrorFiles', oldValue: before, newValue: body.files }
        if (home.home === 'global') {
          createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'org', entityId: orgId, entityName: 'mirror', changes: [change] })
        } else {
          // The org's audit trail is written where the org lives; global says it in its own log.
          logger.info({ orgId, userId: user.id, home: home.home, ...change }, 'Mirror: an org chose whether its files travel to lgrai.app')
          // The master's pump reads the choice from its bulk welcome: welcomed again, it follows now.
          rewelcomeNode(home.home)
        }
      }
      return { mirror: await mirrorOf(orgId) }
    },
    { isSignIn: true, body: t.Object({ files: t.Boolean() }) },
  )

  /**
   * B32: the org's administrator has lgrai.app's copy made equal to its server again (`reconcile.ts`). Asked for
   * here, started by the server within a minute. ⚠ Through the home gate (`GLOBAL_STATE_WRITES`): it writes
   * global's own record of the copy, for an org whose home is that server.
   */
  .post(
    '/mirror/reconcile',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const r = await askReconcile(orgId, { id: user.id })
      if (!r.ok) return status(409, { code: r.reason, message: ASK_REFUSED[r.reason] })
      await recordAuditEntry(
        { orgId, userId: user.id, operatorCode: user.operatorCode, action: 'copy_reconcile', module: 'admin', entityType: 'org', entityId: orgId, entityName: 'mirror', changes: [{ field: 'reconcile', oldValue: null, newValue: r.id }] },
        { keepOnGlobal: true },
      )
      return { mirror: await mirrorOf(orgId) }
    },
    { isSignIn: true },
  )

  .get(
    '/:id',
    async ({ params: { orgId, id }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const n = await ServerNode.findOne({ _id: id, orgIds: orgId }).lean()
      if (!n) return status(404, { message: 'Server not found' })
      return { node: { ...nodeToWire(n), relays: relaysFor(n, orgId), orgState: orgStateFor(n, orgId) } }
    },
    { isSignIn: true },
  )

  /**
   * FR-20.59 (plan step P2-6): whether global sends this org's mail on the server's behalf. The org
   * consents for its own data; a master cannot turn it on for itself. ⚠ Through the home gate
   * (`GLOBAL_STATE_WRITES`): it writes global's registry, and the org's home is that master.
   */
  .put(
    '/:id/relays',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const n: any = await ServerNode.findOne({ _id: id, orgIds: orgId, status: 'active' }).lean()
      if (!n) return status(404, { message: 'Server not found' })
      if (body.mail === undefined && body.documents === undefined) return status(422, { message: 'Nothing to set' })
      // The kind not in the body keeps the org's earlier choice (or stays unset: the default).
      const had = (n.relays ?? []).find((r: any) => String(r.orgId) === orgId) ?? {}
      const before = { mail: relayEnabled(n, orgId, 'mail'), documents: relayEnabled(n, orgId, 'documents') }
      const entry: Record<string, unknown> = { orgId, setBy: user.id, setAt: new Date() }
      for (const kind of ['mail', 'documents'] as const) {
        const v = body[kind] ?? had[kind]
        if (typeof v === 'boolean') entry[kind] = v
      }
      // One entry per org: replaced in place, or added when there is none (the `$ne` keeps two
      // concurrent first choices from adding two).
      const replaced = await ServerNode.updateOne({ _id: id, status: 'active', 'relays.orgId': orgId }, { $set: { 'relays.$': entry } })
      if (!replaced.matchedCount) await ServerNode.updateOne({ _id: id, status: 'active', 'relays.orgId': { $ne: orgId } }, { $push: { relays: entry } })
      const after: any = await ServerNode.findById(id).lean()
      createAuditEntry({
        orgId, userId: user.id, operatorCode: user.operatorCode,
        action: 'update', module: 'admin', entityType: 'node',
        entityId: id, entityName: n.name,
        changes: (['mail', 'documents'] as const)
          .filter(kind => body[kind] !== undefined)
          .map(kind => ({ field: `relays.${kind}`, oldValue: before[kind], newValue: body[kind] })),
      })
      return { node: { ...nodeToWire(after), relays: relaysFor(after, orgId), orgState: orgStateFor(after, orgId) } }
    },
    { isSignIn: true, body: t.Object({ mail: t.Optional(t.Boolean()), documents: t.Optional(t.Boolean()) }) },
  )

  /**
   * FR-20.153 (B48): the org's server asked from here to go back to the version before, or to settle the one that runs. By a
   * person of the org itself (`:orgId` is the session's own), for the server that writes it. ⚠ Through the home gate
   * (`GLOBAL_STATE_WRITES`): it writes global's record of the ask, and the org's home is that server.
   */
  .post(
    '/:id/ask',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const asked = await askServer(orgId, id, body, whoAsks(user))
        if (!asked) return status(404, { message: 'Server not found' })
        await notifyServerAsk(id)
        return { asked: { kind: asked.kind, from: asked.from, to: asked.to, askedAt: asked.askedAt } }
      } catch (e) {
        return fail(status, e)
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        kind: t.Union([t.Literal('way-back'), t.Literal('settle')]),
        from: t.String({ minLength: 1, maxLength: 40 }),
        to: t.String({ maxLength: 40 }),
        reason: t.String({ maxLength: 200 }),
      }),
    },
  )
  .post(
    '/:id/ask/take-back',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        if (!(await takeBackServerAsk(orgId, id, body.ask, whoAsks(user)))) return status(404, { message: 'Server not found' })
        await notifyServerAsk(id)
        return { ok: true }
      } catch (e) {
        return fail(status, e)
      }
    },
    { isSignIn: true, body: t.Object({ ask: t.String({ minLength: 1, maxLength: 64 }) }) },
  )

  /** Take this org off the server; the server is revoked when no org is left on it. */
  .post(
    '/:id/revoke',
    async ({ params: { orgId, id }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const { node, outcome } = await revokeNodeForOrg(orgId, id, user.id, body?.reason)
        // A courtesy: its sockets on this process hear it now. The uplink's 30 s re-read is the rule.
        if (outcome !== 'removed') notifyNodeRevoked(id)
        createAuditEntry({
          orgId, userId: user.id, operatorCode: user.operatorCode,
          action: 'update', module: 'admin', entityType: 'node',
          entityId: id, entityName: node.name,
          changes: [{ field: 'status', oldValue: 'active', newValue: outcome }],
        })
        return { ok: true, outcome }
      } catch (e) {
        return fail(status, e)
      }
    },
    { isSignIn: true, body: t.Optional(t.Object({ reason: t.Optional(t.String({ maxLength: 200 })) })) },
  )

  .post(
    '/enrollment-codes',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const minted = await mintNodeEnrollmentCode(orgId, user.id)
      createAuditEntry({
        orgId, userId: user.id, operatorCode: user.operatorCode,
        action: 'create', module: 'admin', entityType: 'node',
        entityId: minted.id, entityName: 'registration code',
        // ⚠ Never the code itself: the audit trail is read by every admin.audit holder.
        changes: [{ field: 'registrationCode', oldValue: null, newValue: 'minted' }],
      })
      return minted
    },
    { isSignIn: true },
  )

  /** Lets the "Add a server" dialog close itself when the master registers. */
  .get(
    '/enrollment-codes/:id',
    async ({ params: { orgId, id }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const r: any = await NodeEnrollmentCode.findOne({ _id: id, orgId }).lean().catch(() => null)
      if (!r) return status(404, { message: 'Code not found' })
      const state = r.usedAt ? 'used' : r.expiresAt.getTime() < Date.now() ? 'expired' : 'unused'
      let usedBy: string | undefined
      if (r.usedByNodeId) usedBy = ((await ServerNode.findOne({ _id: r.usedByNodeId, orgIds: orgId }).select('name').lean()) as any)?.name
      return { id: String(r._id), state, expiresAt: r.expiresAt, usedAt: r.usedAt, usedBy }
    },
    { isSignIn: true },
  )

  // ── Reusable keys, for the field lanes' throwaway masters (gated by the org setting) ──────────
  .get(
    '/enrollment-keys',
    async ({ params: { orgId }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const keys = await NodeEnrollmentKey.find({ orgId }).sort({ createdAt: -1 }).lean()
      return {
        keys: keys.map((k: any) => ({
          id: String(k._id), name: k.name, keyPrefix: k.keyPrefix, maxUses: k.maxUses, uses: k.uses,
          expiresAt: k.expiresAt, revokedAt: k.revokedAt, createdAt: k.createdAt,
        })),
      }
    },
    { isSignIn: true },
  )

  .post(
    '/enrollment-keys',
    async ({ params: { orgId }, body, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      try {
        const minted = await mintNodeEnrollmentKey(orgId, user.id, {
          name: body.name,
          maxUses: body.maxUses,
          expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
        })
        createAuditEntry({
          orgId, userId: user.id, operatorCode: user.operatorCode,
          action: 'create', module: 'admin', entityType: 'node',
          entityId: minted.id, entityName: body.name,
          changes: [{ field: 'registrationKey', oldValue: null, newValue: 'minted' }],
        })
        return minted
      } catch (e) {
        return fail(status, e)
      }
    },
    {
      isSignIn: true,
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 120 }),
        maxUses: t.Optional(t.Integer({ minimum: 0, maximum: 100_000 })),
        expiresAt: t.Optional(t.String({ format: 'date-time' })),
      }),
    },
  )

  .delete(
    '/enrollment-keys/:id',
    async ({ params: { orgId, id }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const r = await NodeEnrollmentKey.updateOne({ _id: id, orgId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: user.id } }).catch(() => null)
      if (!r?.matchedCount) return status(404, { message: 'Key not found' })
      return { ok: true }
    },
    { isSignIn: true },
  )

  .get(
    '/enrollment-keys/:id/uses',
    async ({ params: { orgId, id }, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!canAdmin(user)) return status(403, { message: 'Forbidden' })
      const uses = await NodeEnrollmentKeyUse.find({ orgId, keyId: id }).sort({ createdAt: -1 }).limit(200).lean().catch(() => [])
      return { uses: uses.map((u: any) => ({ nodeId: u.nodeId, installationId: u.installationId, ip: u.ip, at: u.createdAt })) }
    },
    { isSignIn: true },
  )
