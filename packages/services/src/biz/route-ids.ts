import { NODE_ID_PATTERN } from 'db/models'
import { orgRouteRest } from './route-permission'

/**
 * #1474: a record's id in an org route's address (`:id`, `:invoiceId`, `:roleId` …) that cannot be one names no
 * record, and the route answers 404 in our words, before its handler runs. It used to reach the handler: a route
 * that read it with `findOne({ _id: id })` (GET /invoices/:id, the fiscal devices, the tags …) answered a
 * Mongoose CastError as a 500, logged at error level, for `GET /invoices/undefined` from a live shop's tab.
 *
 * Asked once, for every route of the session plugins (`http/session-auth.ts`, in the transform hook after the
 * access checks): a route needs nothing to have it, and a new route has it.
 *
 * - An id-style parameter is `id` or a name ending in `Id`, `orgId` aside (the tenant guard answers that one).
 * - It is a record id when it is 24 hex digits, the form every `_id` of an org's model takes.
 * - `KEYED_PARAMS` names the few whose value is another kind of key, with the shape it takes (`null`: any key, the
 *   handler answers one it does not know). `integration/malformed-route-id.flow.test.ts` fails on an entry that
 *   names no route, and holds every other id-style route of the table to the 404.
 *
 * Import-pure apart from the node id's pattern: no Elysia, no database read.
 */

export const RECORD_ID = /^[0-9a-fA-F]{24}$/

/** What `RECORD_ID` refuses, said to a person: the address names no record, so there is nothing to show. */
export const NO_SUCH_RECORD = 'no_such_record'

export interface KeyedParam {
  /** The route after `/api/org/:orgId/` (`orgRouteRest`), as the route table names it. */
  route: string
  param: string
  /** The shape its value takes; null for any (the handler answers a key it does not know). */
  shape: RegExp | null
  why: string
}

export const KEYED_PARAMS: readonly KeyedParam[] = [
  { route: 'apps/:appId/activate', param: 'appId', shape: null, why: 'an app of APP_IDS (`accounting`, `invoicing` …); an unknown one is 404 `unknown_app` (#1477)' },
  { route: 'apps/:appId/deactivate', param: 'appId', shape: null, why: 'an app of APP_IDS; an unknown one is 404 `unknown_app`' },
  { route: 'reports/:id/run', param: 'id', shape: null, why: 'a report of the catalogue (`stock-levels` …); an unknown one is 404 `Unknown report`' },
  { route: 'reports/:id/export', param: 'id', shape: null, why: 'a report of the catalogue' },
  { route: 'supto/export/:tableId', param: 'tableId', shape: null, why: 'a SUPTO table name; an unknown one is 400 `Invalid table`' },
  // A server's `_id` is its own node id (`master-<16 base32>`, `server-node.model.ts`), never an ObjectId.
  { route: 'nodes/:id', param: 'id', shape: NODE_ID_PATTERN, why: 'a node id' },
  { route: 'nodes/:id/relays', param: 'id', shape: NODE_ID_PATTERN, why: 'a node id' },
  { route: 'nodes/:id/revoke', param: 'id', shape: NODE_ID_PATTERN, why: 'a node id' },
  { route: 'nodes/:id/ask', param: 'id', shape: NODE_ID_PATTERN, why: 'a node id' },
  { route: 'nodes/:id/ask/take-back', param: 'id', shape: NODE_ID_PATTERN, why: 'a node id' },
]

const keyed = new Map(KEYED_PARAMS.map(k => [`${k.route} ${k.param}`, k]))

/** Whether a parameter's name says it holds a record's id. */
export const isIdStyleParam = (name: string): boolean => name !== 'orgId' && (name === 'id' || /^[a-z][A-Za-z0-9]*Id$/.test(name))

const paramsCache = new Map<string, ReadonlyArray<{ name: string; shape: RegExp | null }>>()

/** The id-style parameters of an org route (its pattern, `/api/org/:orgId/invoices/:id`) and the shape each must take. */
export function idParamsOf(route: string): ReadonlyArray<{ name: string; shape: RegExp | null }> {
  const cached = paramsCache.get(route)
  if (cached) return cached
  const rest = orgRouteRest(route)
  const found = rest === null
    ? []
    : [...rest.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)]
        .map(m => m[1])
        .filter(isIdStyleParam)
        .map(name => ({ name, shape: keyed.has(`${rest} ${name}`) ? keyed.get(`${rest} ${name}`)!.shape : RECORD_ID }))
  paramsCache.set(route, found)
  return found
}

export interface MalformedIdRefusal {
  code: typeof NO_SUCH_RECORD
  message: string
  param: string
}

/** The 404 for an org route whose address carries an id that cannot name a record; null when every one can. */
export function malformedRouteId(route: unknown, params: Record<string, unknown> | null | undefined): MalformedIdRefusal | null {
  if (typeof route !== 'string' || !params) return null
  for (const { name, shape } of idParamsOf(route)) {
    if (!shape) continue
    const value = params[name]
    if (typeof value === 'string' && shape.test(value)) continue
    return { code: NO_SUCH_RECORD, message: 'Not found: this address names no record.', param: name }
  }
  return null
}
