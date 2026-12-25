import { Elysia } from 'elysia'
import { nodeRole } from 'config'
import { NODE_UNREAD, NodeError, loadActiveNode, verifyNodeToken } from 'services/biz/node/node.service'
import { isPublicRoute } from 'services/biz/public-routes'
import type { IServerNode } from 'db/models'

/**
 * Authentication for `/api/node/v1/*`, the routes whose principal is a registered MASTER, not a
 * user or a desktop (FR-20.2, plan step P2-1). Built like `DesktopAuth`, for its reasons:
 *
 * - ⚠ **An unconditional `onBeforeHandle`, never a macro a route opts into.** Nothing about a route
 *   turns the check on, so nothing can turn it off; the only way out is `public-routes.ts`.
 * - ⚠ **The row is the revocation list.** `loadActiveNode` re-reads it on every request, so a node
 *   taken off its last org, or registered again with a new key, is refused on its next call
 *   whatever its token's remaining life.
 * - **Global only.** A master registers nodes nowhere: every route here is 404 on one, before any
 *   credential is looked at.
 */
export const NodeAuth = new Elysia({ name: 'Service.NodeAuth' })
  .derive({ as: 'scoped' }, async ({ headers }) => {
    if (nodeRole() !== 'global') return { node: null as IServerNode | null, nodeError: null as NodeError | null }
    const raw = headers.authorization
    const token = raw?.startsWith('Bearer ') ? raw.slice(7) : raw
    const claims = verifyNodeToken(token)
    if (!claims) return { node: null as IServerNode | null, nodeError: null as NodeError | null }
    try {
      return { node: await loadActiveNode(claims), nodeError: null as NodeError | null }
    } catch (e) {
      // Carried, so the guard answers `node_revoked` or `key_rotated`: the master deletes its
      // registration on the first and only re-authenticates on the second.
      // #1628: a row that could not be read is no answer: try again, never `unauthenticated`.
      const nodeError = e instanceof NodeError ? e : new NodeError(503, NODE_UNREAD.code, NODE_UNREAD.message)
      return { node: null as IServerNode | null, nodeError: nodeError as NodeError | null }
    }
  })
  // S-15: refused in the transform hook as well, before the body is validated. From the
  // `beforeHandle` alone, a request without a credential was answered 422 with the route's schema.
  .onTransform({ as: 'scoped' }, (ctx: any) => {
    const refusal = nodeRefusal(ctx)
    if (refusal) throw ctx.status(refusal.status, refusal.body)
  })
  .onBeforeHandle({ as: 'scoped' }, (ctx: any) => {
    const refusal = nodeRefusal(ctx)
    if (refusal) return ctx.status(refusal.status, refusal.body)
  })

/** The guard's answer for a request, or null to let it through. Both hooks above ask it. */
function nodeRefusal({ node, nodeError, request, route }: any): { status: number; body: Record<string, string> } | null {
  if (nodeRole() !== 'global') return { status: 404, body: { message: 'Not found' } }
  if (node) return null
  // Not read (#1628): a route that needs no server is open meanwhile, as it is to a caller with no credential.
  if (nodeError && !(nodeError.code === NODE_UNREAD.code && isPublicRoute(request.method, route))) return { status: nodeError.statusCode, body: { code: nodeError.code, message: nodeError.message } }
  // Fails CLOSED: an unexpected route value makes everything non-public.
  if (!isPublicRoute(request.method, route)) {
    return { status: 401, body: { code: 'unauthenticated', message: 'A server credential is required.' } }
  }
  return null
}
