import { Elysia, t } from 'elysia'
import { config } from 'config'
import { logger } from 'services/logger'
import { NODE_LINK_LEVELS, ServerNode } from 'db/models'
import { NodeAuth } from '../auth/node-auth.service.js'
import { clientIp } from '../auth/client-ip.js'
import { acceptableTokenAudiences, configuredRelease } from './desktop-v1.controller.js'
import { NodeError, enrollNode, issueNodeToken, nodeSelf, recordOrgState } from 'services/biz/node/node.service'
import { relayMail } from 'services/biz/relay/mail-relay.service'
import { documentJob, startDocumentJob } from 'services/biz/relay/documents-relay.service'
import { relayVatLookup } from 'services/biz/relay/vat-relay.service'
import { proposeInvite, revokeInvite } from 'services/biz/relay/invite-relay.service'
import { acknowledgeJoins, memberJoinsFor } from 'services/biz/identity/member-join.service'
import { ServerReleaseError, askerOf, offeredTo, openServerBundle, serverReleaseOffer } from 'services/biz/node/server-release.service'
import { IdpError, redeem as redeemIdpCode } from 'services/biz/idp/idp.service'
import { identityChangesFor } from 'services/biz/identity/identity-feed.service'
import { OnpremCredentialError, cloudSealStatement, credentialChangesFor, receiveCredentials } from 'services/biz/identity/onprem-credentials.service'
import { MoveError, copied, copyFailed, copyFor, movesForNode } from 'services/biz/move/move.service'
import { orgHomeForNode, recordOldCopyRemoval } from 'services/biz/move/old-copy.service'
import { drained } from 'services/biz/move/move-back.service'
import { keptSalesFor } from 'services/biz/move/kept-sales.service'
import { SALE_COLLECTIONS, SALE_IDS_MAX } from 'services/biz/move/sale-ids'
import { legalSeriesOf } from 'services/biz/move/promote.service'
import { FENCED_CHUNK, fencedExportStatus, receiveFencedChunk } from 'services/biz/move/fenced-export.service'
import { ReconcileRefused, asksFor, mirrorIdsFor, reconcileReported, reconcileStarted } from 'services/biz/replication/reconcile'
import { BSON } from 'services/biz/replication/pages'
import { countTraffic, nodeRouteName } from 'services/biz/node/node-traffic'
import { relinkNode, rewelcomeNode } from '../websocket/uplink.js'
import { repointOrgDesktops } from '../websocket/desktop.js'
import {
  DesktopDownloadError,
  UPDATER_INSTALLERS,
  classifyDesktopAsset,
  desktopDownloadsConfigured,
  desktopWayBacks,
  findDesktopRelease,
  updaterManifest,
} from 'services/biz/desktop/release-download'

/**
 * A master's side of its registration with global (FR-20.2, plan step P2-1). Behind `NodeAuth`:
 * deny by default, 404 on a master. `enroll` and `token` are the two public entries.
 */

function fail(status: any, e: unknown) {
  if (e instanceof NodeError) return status(e.statusCode, { code: e.code, message: e.message })
  throw e
}

function failMove(status: any, e: unknown) {
  if (e instanceof MoveError) return status(e.statusCode, { code: e.code, message: e.message })
  throw e
}

const OBJECT_ID = /^[0-9a-f]{24}$/

/** A request's size as declared, or as parsed when it declared none (a chunked body). */
function requestBytes(request: Request, body: unknown): number {
  const declared = Number(request.headers.get('content-length'))
  if (declared > 0) return declared
  if (body === undefined || body === null) return 0
  if (typeof body === 'string') return Buffer.byteLength(body)
  try {
    return Buffer.byteLength(JSON.stringify(body) ?? '')
  } catch {
    return 0
  }
}

const versions = t.Object({
  app: t.Optional(t.String({ maxLength: 40 })),
  protocol: t.Optional(t.Integer({ minimum: 0, maximum: 1_000_000 })),
  schema: t.Optional(t.String({ maxLength: 120 })),
  supto: t.Optional(t.String({ maxLength: 40 })),
})

export const nodeV1Controller = new Elysia({ prefix: '/node/v1' })
  .use(NodeAuth)
  // FR-20.54 (AC 26): every request of an authenticated master, in global's record of its traffic, as
  // it arrives: after `NodeAuth` named the node, before the body is validated. A request global then
  // refuses (a 422 included, which skips the after-response hooks) was still sent.
  .onTransform(({ node, request, route, body }: any) => {
    if (!node?._id) return
    countTraffic(String(node._id), node.linkLevel, 'http', nodeRouteName(request.method, String(route ?? '')), requestBytes(request, body))
  })

  /**
   * Register this master for the org whose admin minted the code (or a field lane's reusable key).
   *
   * ⚠ `proof` is an assertion by the key being registered, `aud` this route's URL: a node row then
   * always names a key somebody holds, and a second org can join a node only through that node.
   */
  .post(
    '/enroll',
    async ({ body, status, request, headers }) => {
      try {
        const r = await enrollNode({ ...body, ip: clientIp(headers as any) }, acceptableTokenAudiences(request, '/api/node/v1/enroll'))
        // FR-20.54: registered again, maybe at another level: its sockets here take it now.
        relinkNode(r.nodeId, r.linkLevel)
        return r
      } catch (e) {
        return fail(status, e)
      }
    },
    {
      body: t.Object({
        code: t.Optional(t.String({ maxLength: 32 })),
        enrollmentKey: t.Optional(t.String({ maxLength: 128 })),
        nodeId: t.String({ minLength: 8, maxLength: 40 }),
        installationId: t.String({ minLength: 8, maxLength: 128 }),
        name: t.String({ minLength: 1, maxLength: 120 }),
        publicKey: t.String({ minLength: 40, maxLength: 200 }),
        proof: t.String({ minLength: 20, maxLength: 4096 }),
        linkLevel: t.Optional(t.Union(NODE_LINK_LEVELS.map(l => t.Literal(l)))),
        os: t.Optional(t.Object({
          platform: t.Optional(t.String({ maxLength: 40 })),
          version: t.Optional(t.String({ maxLength: 60 })),
          arch: t.Optional(t.String({ maxLength: 20 })),
        })),
        versions: t.Optional(versions),
      }),
    },
  )

  /** A 15-minute token for a signed assertion whose `aud` is this route's URL. */
  .post(
    '/token',
    async ({ body, status, request, headers }) => {
      try {
        const { token, expiresAt, serverTime } = await issueNodeToken(
          body.assertion,
          acceptableTokenAudiences(request, '/api/node/v1/token'),
          clientIp(headers as any),
        )
        return { accessToken: token, tokenType: 'Bearer', expiresIn: config.node.tokenTtlSec, expiresAt: expiresAt.toISOString(), serverTime }
      } catch (e) {
        return fail(status, e)
      }
    },
    { body: t.Object({ assertion: t.String({ minLength: 20, maxLength: 4096 }) }) },
  )

  /**
   * FR-20.56 (plan step P2-7): the desktop release a master keeps for its tills. Global's configured
   * stable version, its servable files, and per updater platform the file and its signature.
   *
   * ⚠ The master fetches the bytes from the public download endpoint, so the GitHub token never
   * leaves global. Nothing here is a trust boundary: each till verifies the updater signature
   * against a key pinned in its own binary, whoever served the file. 204: nothing to keep.
   * `wayBack` (#1471): the published releases before it whose installers the master keeps too, for a till that
   * fetches the version it runs as its way back.
   */
  .get('/desktop-release', async ({ set, status }: any) => {
    const release = configuredRelease('stable')
    if (!release || !desktopDownloadsConfigured()) {
      set.status = 204
      return ''
    }
    try {
      const assets = (await findDesktopRelease(release.version)) ?? []
      const files = assets.filter(a => classifyDesktopAsset(a.name)).map(a => ({ name: a.name, size: a.size }))
      const updater: Record<string, { file: string; signature: string }> = {}
      for (const platform of Object.keys(UPDATER_INSTALLERS)) {
        const m = await updaterManifest(release.version, platform)
        if (m) updater[platform] = { file: decodeURIComponent(m.url.slice(m.url.lastIndexOf('/') + 1)), signature: m.signature }
      }
      // #1471 (item 2): the ways back its tills may fetch by version. Left out (not empty) when GitHub could not be
      // asked: the master then keeps the ways back it has, and an empty list would drop them.
      const wayBack = await desktopWayBacks(release.version).catch((e: unknown) => {
        logger.warn({ version: release.version, err: e instanceof Error ? e.message : String(e) }, 'the desktop ways back could not be listed')
        return undefined
      })
      return { version: release.version, notes: release.notes ?? null, minVersion: config.desktop.minVersion || null, files, updater, ...(wayBack ? { wayBack } : {}) }
    } catch (e) {
      if (e instanceof DesktopDownloadError) return status(e.statusCode === 404 ? 502 : e.statusCode, { code: e.code })
      throw e
    }
  })

  /**
   * FR-20.20 (plan step P1-8): the server release this master may update to (`SERVER_RELEASE_VERSION`,
   * which a human promotes): per target its update bundle, with the minisign and GPG signatures and
   * the digest beside it. 204: nothing offered. ⚠ Not a trust boundary: the master checks every byte
   * against keys built into its own package, and never takes a version older than its own.
   * FR-20.149: a Mac is offered its own build alone, and no other server hears of it.
   */
  .get('/server-release', async ({ set, status, request }: any) => {
    const version = config.serverRelease.version
    try {
      // FR-20.126 (B47): a release that needs a desktop app, only to a master that reads that line.
      const agent = request.headers.get('user-agent')
      const offer = version && offeredTo(agent) ? await serverReleaseOffer(version, { asker: askerOf(agent) }) : null
      if (offer) return offer
      set.status = 204
      return ''
    } catch (e) {
      if (e instanceof ServerReleaseError) return status(e.statusCode === 404 ? 502 : e.statusCode, { code: e.code })
      throw e
    }
  })

  /**
   * The bundle itself, streamed from GitHub through lgrai.app (one origin to allow-list, FR-20.20).
   * Only a bundle of the version on offer: nothing else of any release.
   */
  .get('/server-release/:version/:file', async ({ params, status }: any) => {
    if (!config.serverRelease.version || params.version !== config.serverRelease.version) return status(404, { code: 'not_found' })
    try {
      const { body, length } = await openServerBundle(params.version, params.file)
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${params.file}"`,
        'X-Content-Type-Options': 'nosniff',
      }
      if (length) headers['Content-Length'] = length
      return new Response(body, { status: 200, headers })
    } catch (e) {
      if (e instanceof ServerReleaseError) return status(e.statusCode, { code: e.code })
      throw e
    }
  })

  /**
   * FR-20.59 (plan step P2-6): a mail from this master's outbox, sent by global on its behalf with
   * global's own sender. The answer says what happened; the same outbox id within 60 days sends
   * nothing again (`mail-relay.service.ts` holds the caps).
   */
  .post(
    '/relay/mail',
    async ({ node, body, status }: any) => {
      const r = await relayMail(node, body)
      return r.status === 200 ? r.body : status(r.status, r.body)
    },
    {
      body: t.Object({
        outboxId: t.String({ minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9:._-]+$' }),
        orgId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        to: t.String({ maxLength: 320 }),
        subject: t.String({ maxLength: 1000 }),
        html: t.String(),
        attachments: t.Optional(t.Array(t.Object({ filename: t.String({ maxLength: 300 }), type: t.Optional(t.String({ maxLength: 200 })), content: t.String() }), { maxItems: 20 })),
      }),
    },
  )

  /**
   * FR-20.59 (plan step P2-6b): read a document for this server, on lgrai.app's sidecar: text out of
   * a PDF, an AI draft, or AI line matching. A job: 202 now, then `GET …/:requestId` until it is
   * done. The same request id is the same job (`documents-relay.service.ts` holds the caps).
   */
  .post(
    '/relay/documents',
    async ({ node, body, status }: any) => {
      const r = await startDocumentJob(node, body)
      return status(r.status as any, r.body)
    },
    {
      body: t.Object({
        requestId: t.String({ pattern: '^[A-Za-z0-9-]{8,80}$' }),
        orgId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        op: t.Union([t.Literal('extract'), t.Literal('draft'), t.Literal('match-lines')]),
        input: t.Any(),
      }),
    },
  )
  .get('/relay/documents/:requestId', async ({ node, params, status }: any) => {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(params.requestId)) return status(404, { code: 'unknown_job', message: 'No such job.' })
    const r = await documentJob(node, params.requestId)
    return status(r.status as any, r.body)
  })

  /**
   * B37: one EU VAT number checked for this server with global's own key, which a server never holds,
   * by the lookup global's own clerk runs. The answer is its result only; a Bulgarian number is the
   * server's own to check (`vat-relay.service.ts`). ⚠ Never 404 of its own: a 404 here means this
   * cloud does not have the route.
   */
  .post(
    '/relay/vat-lookup',
    async ({ node, body, status }: any) => {
      const r = await relayVatLookup(node, body)
      return r.status === 200 ? r.body : status(r.status, r.body)
    },
    {
      body: t.Object({
        orgId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        vatNumber: t.String({ minLength: 1, maxLength: 40 }),
      }),
    },
  )

  /**
   * FR-20.42 (B29): an invitation an administrator made on this server. Global checks the server, the
   * org and the inviter, records it, and mails it from its own template (`invite-relay.service.ts`).
   * ⚠ Never 404 of its own: a 404 here means this cloud does not have the route.
   */
  .post(
    '/relay/invites',
    async ({ node, body, status }: any) => {
      const r = await proposeInvite(node, body)
      return r.status === 200 ? r.body : status(r.status, r.body)
    },
    {
      body: t.Object({
        proposalId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        orgId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        inviterIid: t.String({ pattern: '^[0-9a-f]{24}$' }),
        targetEmail: t.String({ maxLength: 320 }),
        assignRoleId: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
        roleLabel: t.Optional(t.String({ maxLength: 120 })),
        expiresInHours: t.Optional(t.Integer({ minimum: 1, maximum: 720 })),
        // B40: the id is a membership the server holds already, made there before B29 (`invite-relay.service.ts`).
        existingMember: t.Optional(t.Boolean()),
        // B40: the person that membership names on the server, which global refuses when it knows them.
        memberIid: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
        // #1464: the invitation's own id, minted by the server; absent from a server before #1464.
        offerId: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
        // #1464 mend 1 (F2): a member's renewal names the invitation it renews (that one's `offerId`); absent, as before.
        replacesOfferId: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
      }),
    },
  )
  /** FR-20.42 (B29): revoke one, found by its id and its org together. ⚠ Never 404 of its own, as above. */
  .post(
    '/relay/invites/revoke',
    async ({ node, body, status }: any) => {
      const r = await revokeInvite(node, body)
      return r.status === 200 ? r.body : status(r.status, r.body)
    },
    {
      body: t.Object({
        proposalId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        orgId: t.String({ pattern: '^[0-9a-f]{24}$' }),
        byIid: t.String({ pattern: '^[0-9a-f]{24}$' }),
        // #1464: the invitation it withdraws (route 1's `offerId`); absent, it is revoked by `proposalId` as before.
        offerId: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
        // #1484: the invitation the withdrawn one renews (route 1's `replacesOfferId`), a stray the cloud may hold live; absent, as before.
        replacesOfferId: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
      }),
    },
  )
  /**
   * FR-20.42 (B29): the accepted joins of the orgs that live on this server, oldest first, each with
   * its person (`member-join.service.ts`). ⚠ Never 404 of its own, as above.
   */
  .get('/member-joins', async ({ node, status }: any) => {
    const r = await memberJoinsFor(node)
    return r.status === 200 ? r.body : status(r.status, r.body)
  })
  /**
   * FR-20.42 (B29): the joins this server took, or could not take, with a reason code. It answers the
   * count it moved and one result per join, in the order sent (`JoinAckResult`). ⚠ Never 404 of its own.
   */
  .post(
    '/member-joins/ack',
    async ({ node, body, status }: any) => {
      const r = await acknowledgeJoins(node, body.items)
      return r.status === 200 ? r.body : status(r.status, r.body)
    },
    {
      body: t.Object({
        items: t.Array(t.Object({
          joinId: t.String({ pattern: '^[0-9a-f]{24}$' }),
          outcome: t.String({ maxLength: 20 }),
          reason: t.Optional(t.String({ maxLength: 40 })),
          operatorCode: t.Optional(t.String({ maxLength: 20 })),
        }), { maxItems: 1000 }),
      }),
    },
  )

  /**
   * FR-20.39 (plan step P2-4): "Sign in with LGR". This server redeems the code a person's browser
   * brought back, with the browser's PKCE verifier, for a 5-minute assertion signed by global's
   * identity key. A code is single use and spent by any mismatch.
   */
  .post(
    '/idp/redeem',
    async ({ node, body, status }: any) => {
      try {
        return await redeemIdpCode(node, body)
      } catch (e) {
        if (e instanceof IdpError) return status(e.statusCode, { code: e.code, message: e.message })
        throw e
      }
    },
    {
      body: t.Object({
        code: t.String({ minLength: 20, maxLength: 128 }),
        codeVerifier: t.String({ minLength: 43, maxLength: 128 }),
        redirectUri: t.String({ maxLength: 400 }),
      }),
    },
  )

  /**
   * FR-20.43 (plan step P2-5): the people of this server's orgs who changed on lgrai.app after
   * `after`, oldest first. Who they are and nothing secret (FR-20.44).
   */
  .get('/identity-changes', async ({ node, query }: any) => identityChangesFor(node, query.after, Number(query.limit) || undefined))

  /**
   * FR-20.40 (plan step P2-4c): the local credentials of this server's people that changed on
   * lgrai.app after `after`, each sealed to this server's seal key. 409 `no_seal_key` until the
   * supervisor has signed one in.
   */
  .get('/credential-changes', async ({ node, query, status }: any) => {
    try {
      return await credentialChangesFor(node, query.after, Number(query.limit) || undefined)
    } catch (e) {
      if (e instanceof OnpremCredentialError) return status(e.statusCode, { code: e.code, message: e.message })
      throw e
    }
  })
  /**
   * B39 (FR-20.40): lgrai.app's seal key, signed by its identity key for this server: what a PIN set at the server is
   * sealed to before it goes up. ⚠ Never 404 of its own: a 404 tells the server that this cloud does not have the route.
   */
  .get('/credential-seal', ({ node, status }: any) => {
    try {
      return { statement: cloudSealStatement(node) }
    } catch (e) {
      if (e instanceof OnpremCredentialError) return status(e.statusCode, { code: e.code, message: e.message })
      throw e
    }
  })
  /**
   * B39 (FR-20.40): PINs set at this server (and removed there), each sealed to lgrai.app's seal key, kept as the account
   * page keeps one; one result per item, in the order sent. ⚠ Only a PIN: a password is refused (`password_from_cloud`),
   * so `kind` is any word here, to reach that refusal. ⚠ Never 404 of its own, as above. Mend 2 (ruling 2): `now` is the
   * server's clock as it sent them; more than five minutes off lgrai.app's, 409 `clock_skew` with `skew` (`ahead`/`behind`). Mend 3 (ruling 2): a removal
   * names the PIN it removes (`pinSetAt`, `pinClock`).
   */
  .post(
    '/credentials',
    async ({ node, body, status }: any) => {
      try {
        return await receiveCredentials(node, body.items, body.now)
      } catch (e) {
        if (e instanceof OnpremCredentialError) return status(e.statusCode, { code: e.code, message: e.message, ...e.extra })
        throw e
      }
    },
    {
      body: t.Object({
        now: t.String({ maxLength: 40 }),
        items: t.Array(t.Object({
          iid: t.String({ pattern: '^[0-9a-f]{24}$' }),
          org: t.String({ pattern: '^[0-9a-f]{24}$' }),
          kind: t.String({ maxLength: 20 }),
          tv: t.Integer({ minimum: 0 }),
          setAt: t.String({ maxLength: 40 }),
          sealed: t.Union([t.String({ maxLength: 4096 }), t.Null()]),
          // Mend 3 (ruling 2): a removal names the PIN it removes.
          pinSetAt: t.Optional(t.String({ maxLength: 40 })),
          pinClock: t.Optional(t.Union([t.Literal('lgrai'), t.Literal('here')])),
        }), { maxItems: 500 }),
      }),
    },
  )

  /**
   * FR-20.79 (plan step P3-6a): the moves of an org to this server, live or ended in the last
   * month. The master acts on each one in the state global gives it, and on nothing else.
   */
  .get('/moves', async ({ node }: any) => ({ moves: await movesForNode(node._id) }))

  /**
   * FR-20.84 (plan step P3-6e): a fenced master's export of what it did after a promotion's cutoff.
   * Where lgrai.app stands with it, and its chunks, each at that offset. Received, it waits for a
   * person: nothing of it is written into the org here.
   */
  .get('/moves/:id/fenced-export', async ({ node, params, status }: any) => {
    if (!OBJECT_ID.test(params.id)) return status(404, { code: 'not_found' })
    try {
      return await fencedExportStatus(node._id, params.id)
    } catch (e) {
      return failMove(status, e)
    }
  })
  .put(
    '/moves/:id/fenced-export',
    async ({ node, params, query, request, status }: any) => {
      if (!OBJECT_ID.test(params.id)) return status(404, { code: 'not_found' })
      if (Number(request.headers.get('content-length') ?? 0) > FENCED_CHUNK) return status(413, { code: 'chunk_too_large', message: `A chunk is at most ${FENCED_CHUNK} bytes.` })
      try {
        const bytes = new Uint8Array(await request.arrayBuffer())
        const r = await receiveFencedChunk(node._id, params.id, { offset: Number(query.offset), size: Number(query.size), sha256: String(query.sha256 ?? '') }, bytes)
        if (r.offsetMismatch) return status(409, { code: 'offset', message: 'Send from where lgrai.app stands.', received: r.received })
        return r
      } catch (e) {
        return failMove(status, e)
      }
    },
    { parse: 'none' },
  )

  /** The copy of a move to this server, and its files: only while the move waits for them. */
  .get('/moves/:id/:part', async ({ node, params, status }: any) => {
    if (!OBJECT_ID.test(params.id) || (params.part !== 'bundle' && params.part !== 'files')) return status(404, { code: 'not_found' })
    try {
      const paths = await copyFor(node._id, params.id)
      const file = Bun.file(params.part === 'bundle' ? paths.bundle : paths.files)
      if (!(await file.exists())) return status(404, { code: 'not_found' })
      return new Response(file, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size), 'X-Content-Type-Options': 'nosniff' },
      })
    } catch (e) {
      return failMove(status, e)
    }
  })

  /**
   * The master imported the copy: its digests, and how many of the copy's people and credentials it
   * holds (FR-20.79 step 4). Equal, the org's home becomes this server (step 5) and its bulk socket
   * is welcomed again, so its pump starts paging the org.
   */
  .post(
    '/moves/:id/copied',
    async ({ node, params, body, status }: any) => {
      if (!OBJECT_ID.test(params.id)) return status(404, { code: 'not_found' })
      try {
        const r: any = await copied(node._id, params.id, body)
        if (r.ok) {
          // A re-seed (P3-7) too: its pump starts the org's new chain only from a new welcome.
          rewelcomeNode(node._id)
          // FR-20.82 (P3-6b): the org's desktops connected here learn where it lives now. A re-seed moves no home.
          if (r.kind !== 'reseed') await repointOrgDesktops(r.orgId).catch(() => 0)
        }
        return r
      } catch (e) {
        return failMove(status, e)
      }
    },
    {
      body: t.Object({
        digests: t.Record(t.String(), t.Object({ count: t.Integer({ minimum: 0 }), sha256: t.String({ pattern: '^[0-9a-f]{64}$' }) }), { maxProperties: 500 }),
        people: t.Integer({ minimum: 0 }),
        credentials: t.Integer({ minimum: 0 }),
        // A re-seed (P3-7): what the server held before, kept there, and what of it the copy lacked.
        replaced: t.Optional(t.Object({
          file: t.String({ maxLength: 300 }),
          documents: t.Integer({ minimum: 0 }),
          onlyThere: t.Integer({ minimum: 0 }),
          sales: t.Integer({ minimum: 0 }),
          salesNumbers: t.Array(t.String({ maxLength: 60 }), { maxItems: 50 }),
        })),
      }),
    },
  )

  /**
   * FR-20.80 (plan step P3-6c): a move back. The master froze the org and captured its last writes;
   * global answers what it still waits for (pages, files, the master's digests), or the outcome.
   */
  .post(
    '/moves/:id/drained',
    async ({ node, params, body, status }: any) => {
      if (!OBJECT_ID.test(params.id)) return status(404, { code: 'not_found' })
      try {
        return await drained(node._id, params.id, body)
      } catch (e) {
        return failMove(status, e)
      }
    },
    {
      body: t.Object({
        head: t.Integer({ minimum: 0 }),
        journalEpoch: t.Optional(t.Integer({ minimum: 0 })),
        digests: t.Optional(t.Record(t.String(), t.Object({ count: t.Integer({ minimum: 0 }), sha256: t.String({ pattern: '^[0-9a-f]{64}$' }) }), { maxProperties: 500 })),
        // B31 (R10): the ids of the server's issued sales, once asked (`need: 'sales'`), or that it holds more. Of the
        // collections that hold sales at most, each id shaped as an id (L10).
        sales: t.Optional(t.Object({
          ids: t.Optional(t.Record(t.String(), t.Array(t.String({ pattern: '^[0-9a-f]{24}$' }), { maxItems: SALE_IDS_MAX }), { maxProperties: SALE_COLLECTIONS.length })),
          over: t.Optional(t.Integer({ minimum: 0 })),
        })),
      }),
    },
  )

  /** The master could not take the copy: the move ends, and lgrai.app unfreezes the org. */
  .post(
    '/moves/:id/failed',
    async ({ node, params, body, status }: any) => {
      if (!OBJECT_ID.test(params.id)) return status(404, { code: 'not_found' })
      try {
        await copyFailed(node._id, params.id, body.reason, body.code)
        return { ok: true }
      } catch (e) {
        return failMove(status, e)
      }
    },
    // #1387: `code`, why the server refused the copy (`personal_data_stays`); global keeps only the codes it words.
    { body: t.Object({ reason: t.String({ maxLength: 500 }), code: t.Optional(t.String({ maxLength: 64, pattern: '^[a-z_]+$' })) }) },
  )

  /**
   * FR-20.51 (P3-7): the legal series of one of this master's orgs as lgrai.app's mirror holds them:
   * the floor its numbering resumes above, once a person records the site's last numbers.
   * ⚠ The org is a query parameter, never `:orgId` in the path: a path with `:orgId` is a USER's org
   * route (the tenant guard and its reachability test say so), and this one takes a node token.
   */
  .get('/legal-series', async ({ node, query, status }: any) => {
    const orgId = String(query.orgId ?? '')
    if (!OBJECT_ID.test(orgId) || !(node.orgIds ?? []).some((id: unknown) => String(id) === orgId)) return status(404, { code: 'not_found' })
    return { series: await legalSeriesOf(orgId) }
  })

  /**
   * FR-20 (B42): where an org lives now, for a server its history names (`orgHomeForNode`), asked
   * before the server removes its old copy of the org. Any other server gets the 404 an unknown org
   * gets. The org is a query parameter, as for `/legal-series`.
   */
  .get('/org-home', async ({ node, query, status }: any) =>
    (await orgHomeForNode(node, String(query.orgId ?? ''))) ?? status(404, { code: 'not_found' }))

  /**
   * FR-20 (B42): a server the org's history names says that its administrator removed its old copy of
   * the org (`recordOldCopyRemoval`): kept on the server's row, one per org, and audited once per
   * removal. A removal heard after the server's last time as the org's home makes the next move to it
   * plain (`tenureEnd`). 409 `lives_here` or `moving`; any other server gets the 404 an unknown org gets.
   * The bounds below are all lgrai.app keeps of what the server says.
   */
  .post(
    '/old-copy-removed',
    async ({ node, body, status }: any) => {
      const heard = await recordOldCopyRemoval(node, body)
      return heard.ok ? heard : status(heard.status, { code: heard.code })
    },
    {
      body: t.Object({
        orgId: t.String({ maxLength: 64 }),
        removalId: t.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }),
        at: t.String({ maxLength: 64 }),
        by: t.String({ maxLength: 200 }),
        documents: t.Array(
          t.Object({ name: t.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }), count: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) }),
          { maxItems: 200 },
        ),
      }),
    },
  )

  /**
   * FR-20.51 (P3-7): the master's account of the orgs it writes, every minute: its journal's head, a
   * database gone back underneath the mirror, a legal numbering lock and why. Kept for the Servers
   * page, for the orgs it is registered for only (`recordOrgState`).
   */
  .post(
    '/org-state',
    async ({ node, body }: any) => ({ ok: true, orgs: await recordOrgState(node, body) }),
    { body: t.Object({ orgs: t.Array(t.Object({ orgId: t.String({ maxLength: 24 }) }, { additionalProperties: true }), { maxItems: 100 }) }) },
  )

  /**
   * FR-20.70 (P3-7f): the ids lgrai.app's copy of an org holds, a page at a time, for the org's home to
   * journal again after it lost the record of its changes (`reconcile.ts`). EJSON both ways: the ids
   * keep their BSON types. The org is a query parameter, as for `/legal-series`.
   */
  .get('/reconcile/ids', async ({ node, query, status, set }: any) => {
    let after: unknown
    try {
      after = query.after === undefined ? undefined : BSON.EJSON.parse(String(query.after), { relaxed: false })
    } catch {
      return status(400, { code: 'bad_request', message: 'after is not EJSON' })
    }
    try {
      const page = await mirrorIdsFor(node, String(query.orgId ?? ''), { ...(query.coll !== undefined ? { coll: String(query.coll) } : {}), ...(after !== undefined ? { after } : {}) })
      set.headers['content-type'] = 'application/json'
      return BSON.EJSON.stringify(page as any, { relaxed: false })
    } catch (e) {
      if (e instanceof ReconcileRefused) return status(e.status, { code: e.code, message: e.message })
      throw e
    }
  })

  /** B32: the reconciles the administrators of this server's orgs asked for by hand, and the start of one. */
  .get('/reconcile/asked', async ({ node }: any) => ({ asks: await asksFor(node) }))
  .post(
    '/reconcile/start',
    async ({ node, body, status }: any) => {
      try {
        return await reconcileStarted(node, body.orgId, { ask: body.ask, journalEpoch: body.journalEpoch })
      } catch (e) {
        if (e instanceof ReconcileRefused) return status(e.status, { code: e.code, message: e.message })
        throw e
      }
    },
    { body: t.Object({ orgId: t.String({ maxLength: 24 }), ask: t.String({ maxLength: 64 }), journalEpoch: t.Integer({ minimum: 1 }) }) },
  )

  /** The home journaled every id again; its journal stood at `head`. The copy is reconciled once its watermark gets there. */
  .post(
    '/reconcile/done',
    async ({ node, body, status }: any) => {
      try {
        return await reconcileReported(node, body.orgId, { journalEpoch: body.journalEpoch, head: body.head, asked: body.asked, ...(body.ask !== undefined ? { ask: body.ask } : {}) })
      } catch (e) {
        if (e instanceof ReconcileRefused) return status(e.status, { code: e.code, message: e.message })
        throw e
      }
    },
    { body: t.Object({ orgId: t.String({ maxLength: 24 }), journalEpoch: t.Integer({ minimum: 1 }), head: t.Integer({ minimum: 0 }), asked: t.Integer({ minimum: 0 }), ask: t.Optional(t.String({ maxLength: 64 })) }) },
  )

  /**
   * B41: the issued sales lgrai.app's copy of an org holds and the org's home does not (the sales a reconcile kept),
   * whole, with the documents they name that the copy holds, a page at a time, for the home to bring into its own
   * books (`kept-sales.service.ts`). The home sends its own ids of one collection; the answer is EJSON, as for
   * `/reconcile/ids`. The org is a body field, never `:orgId` in the path.
   */
  .post(
    '/reconcile/kept-sales',
    async ({ node, body, status, set }: any) => {
      try {
        const page = await keptSalesFor(node, body)
        set.headers['content-type'] = 'application/json'
        return BSON.EJSON.stringify(page, { relaxed: false })
      } catch (e) {
        if (e instanceof ReconcileRefused) return status(e.status, { code: e.code, message: e.message })
        throw e
      }
    },
    {
      // The ask's shape and bounds (422). Which collections hold sales is the service's own check (400 `bad_request`).
      body: t.Object({
        orgId: t.String({ maxLength: 24 }),
        coll: t.String({ maxLength: 40 }),
        ids: t.Array(t.String({ pattern: '^[0-9a-f]{24}$' }), { maxItems: SALE_IDS_MAX }),
        after: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
        through: t.Optional(t.String({ pattern: '^[0-9a-f]{24}$' })),
      }),
    },
  )

  /** The master's registration as global sees it: which orgs it serves, at which link level. */
  .get('/self', async ({ node }: any) => nodeSelf(node))

  /**
   * An ephemeral master unregistering itself at the end of a field cell. ⚠ Only an ephemeral one: a
   * shop's master must not be able to delete its own registration; that is an admin's decision.
   */
  .delete('/self', async ({ node, status }: any) => {
    if (!node.ephemeral) {
      return status(403, { code: 'not_ephemeral', message: 'Only an ephemeral server can unregister itself. Ask an administrator to remove it.' })
    }
    await ServerNode.deleteOne({ _id: node._id, ephemeral: true })
    return { ok: true }
  })
