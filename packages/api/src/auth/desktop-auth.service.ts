import { Elysia } from 'elysia'
import {
  DESKTOP_UNREAD,
  DesktopError,
  loadActiveDesktop,
  verifyDesktopToken,
} from 'services/biz/desktop/desktop.service'
import { isPublicRoute } from 'services/biz/public-routes'
import { CONFIRM_ANSWER_MS, TurnDeadlineError, within } from 'services/biz/desktop/till-turn-confirm.service'
import type { IDesktop } from 'db/models'

/**
 * Authentication for `/api/desktop/v1/*` — the routes whose principal is a **desktop**, not a user
 * (FR-14.20).
 *
 * ## Built exactly like the S-01 fix, for exactly the S-01 reason
 *
 * ⚠ The guard is an **unconditional `onBeforeHandle`**, never a macro a route opts into. On Elysia
 * 1.4 the legacy function-form macro that `isSignIn` used **silently stopped running** — no throw,
 * no warning — and 172 of 366 routes answered anonymously for months. Nothing about a route here
 * turns the check on, so nothing about a route can turn it off. The only way out is an entry in
 * `public-routes.ts`, which is one grep from any reviewer.
 *
 * ⚠ `isSignIn: true` on a desktop route would be actively misleading: it belongs to `AuthService`
 * and means "a USER is signed in". These routes have no user.
 *
 * ## The row is the revocation list
 *
 * A valid signature on an unexpired token is not enough. `loadActiveDesktop` re-reads the row on
 * every request, so a revoked desktop is refused on its next call whatever its token's remaining
 * life, and a rotated key invalidates every token already issued — without any token blacklist.
 * That re-read is the entire reason these tokens can be short and stateless.
 *
 * ## The turn's route: the check inside the confirm's deadline (#1427 mend 1)
 *
 * On `POST /api/desktop/v1/turn` the arrival is noted before the check (`desktopArrived`, from which the confirm's
 * one deadline runs), and the row's read is bounded by that deadline, on the server (`maxTimeMS`) and here (`within`).
 * Past it the answer is 503 `busy`, before any step of the turn: the shell asks again from the first question.
 */
const TURN_ROUTE = '/api/desktop/v1/turn'
const isMaxTime = (e: unknown) => (e as { code?: number; codeName?: string })?.code === 50 || (e as { codeName?: string })?.codeName === 'MaxTimeMSExpired'

export const DesktopAuth = new Elysia({ name: 'Service.DesktopAuth' })
  .derive({ as: 'scoped' }, async ({ headers, request, route }) => {
    const desktopArrived = performance.now()
    const raw = headers.authorization
    const token = raw?.startsWith('Bearer ') ? raw.slice(7) : raw
    const claims = verifyDesktopToken(token)
    if (!claims) return { desktop: null as IDesktop | null, desktopError: null as DesktopError | null, desktopArrived }
    const turn = request.method === 'POST' && route === TURN_ROUTE
    try {
      const load = loadActiveDesktop(claims, turn ? { maxTimeMS: CONFIRM_ANSWER_MS } : {})
      const desktop = turn ? await within(load, () => CONFIRM_ANSWER_MS - (performance.now() - desktopArrived)) : await load
      return { desktop: desktop as IDesktop | null, desktopError: null as DesktopError | null, desktopArrived }
    } catch (e) {
      if (turn && (e instanceof TurnDeadlineError || isMaxTime(e))) {
        const busy = new DesktopError(503, 'busy', 'The server could not check this till in time. Ask again.')
        return { desktop: null as IDesktop | null, desktopError: busy as DesktopError | null, desktopArrived }
      }
      // ⚠ Carried rather than thrown, so the guard below can answer with the specific code —
      // `desktop_revoked` vs `key_rotated` — which is what tells the shell whether to delete its
      // key or just re-authenticate (FR-14.22).
      // #1628: a row that could not be read is no answer: try again (`DESKTOP_UNREAD`), never `unauthenticated`.
      const desktopError = e instanceof DesktopError ? e : new DesktopError(503, DESKTOP_UNREAD.code, DESKTOP_UNREAD.message)
      return { desktop: null as IDesktop | null, desktopError: desktopError as DesktopError | null, desktopArrived }
    }
  })
  // S-15: refused in the transform hook as well, before the body or query is validated. From the
  // `beforeHandle` alone, a request without a credential was answered 422 with the route's schema.
  .onTransform({ as: 'scoped' }, (ctx: any) => {
    const refusal = desktopRefusal(ctx)
    if (refusal) throw ctx.status(refusal.status, refusal.body)
  })
  .onBeforeHandle({ as: 'scoped' }, (ctx: any) => {
    const refusal = desktopRefusal(ctx)
    if (refusal) return ctx.status(refusal.status, refusal.body)
  })

/** The guard's answer for a request, or null to let it through. Both hooks above ask it. */
function desktopRefusal({ desktop, desktopError, request, route }: any): { status: number; body: Record<string, string> } | null {
  if (desktop) return null
  // Not read (#1628): a route that needs no till is open meanwhile, as it is to a caller with no credential.
  if (desktopError && !(desktopError.code === DESKTOP_UNREAD.code && isPublicRoute(request.method, route))) {
    return { status: desktopError.statusCode, body: { code: desktopError.code, message: desktopError.message } }
  }
  // Fails CLOSED: an unexpected route value makes everything non-public.
  if (!isPublicRoute(request.method, route)) {
    return { status: 401, body: { code: 'unauthenticated', message: 'A desktop credential is required.' } }
  }
  return null
}
