import { Elysia, t } from 'elysia'
import { mongoose } from 'db/connection'
import { deviceFromJournalDocument, deviceFromSession } from 'fiscal/fiscal-route'
import { DesktopError, loadActiveDesktop, verifyDesktopToken } from 'services/biz/desktop/desktop.service'
import { WORD_LIFE_MS, takePageWord, type PageWordTaken } from 'services/biz/desktop/till-sells.service'
import { AppAuthService } from '../auth/app-auth.service.js'
import { DESKTOP_TOKEN_HEADER } from '../../front/front-guard.js'

/**
 * #1286: a page's word about what it holds. Two routes, one keeping (`till-sells.service.ts#takePageWord`):
 *
 * - `POST /org/:orgId/trade/pos/till-word`, said by a signed-in person: a sale or a storno in hand, and the "done"
 *   after it. The hub keeps it 90 s by the till's credential, which the loopback proxy adds to every request of a
 *   till behind a shop's server, and by the fiscal device the sale or the storno will print on, which the hub
 *   resolves here as the sale's and the storno's own routes do (`fiscal-route.ts`). A page in the cloud carries no
 *   credential, so its word names a device only. Its access rule is `POST trade/pos/till-word` in
 *   `config/access/routes.ts`: whoever sells or reverses a sale.
 * - `POST /till-word`, said by every page of the web app in a till's window at its load and every 60 s, signed in or
 *   not (the PIN pad, the journal, a `startPath`): "idle, this load, this build", and nothing else. Its credential is
 *   the till's own (`X-LGR-Desktop-Token`, its signature and its active row, as the LAN ingress checks it), and it
 *   is kept on that till's row alone. A public route for that reason (`public-routes.ts`).
 *
 * The page's side: `ui-shared/cash-register/till-word.ts`. A word the hub could not keep, its row taken by other
 * processes every time it tried, is answered 503: the page says it again 10 s later.
 */

const oid = (id: unknown) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)

/** The devices a word in hand will print on: its session's, and its storno's document's. */
async function wordDevices(orgId: string, body: { state: string; sessionId?: string; documentId?: string }, user: unknown): Promise<string[]> {
  if (body.state === 'idle') return []
  const out = new Set<string>()
  if (oid(body.sessionId)) {
    const target = await deviceFromSession({ user, params: { orgId, id: body.sessionId }, body: {} })
    if (target) out.add(target.deviceId)
  }
  if (oid(body.documentId)) {
    const target = await deviceFromJournalDocument({ user, params: { orgId, id: body.documentId }, body: oid(body.sessionId) ? { sessionId: body.sessionId } : {} })
    if (target) out.add(target.deviceId)
  }
  return [...out]
}

const NOT_KEPT = { code: 'till_word_not_kept', message: 'The till\'s word could not be kept just now. The page says it again.' }

/** The answer for a word, or 503 when its row was taken by others every time. */
function answer(kept: PageWordTaken, status: any) {
  if (kept.lost) return status(503, NOT_KEPT)
  // `taken: false` with `till: true` is an older word of its load: acknowledged, and not acted on (row 93).
  return { ok: true, taken: kept.taken, till: kept.till, holdsMs: WORD_LIFE_MS }
}

const wordFields = {
  load: t.String({ minLength: 8, maxLength: 64 }),
  seq: t.Integer({ minimum: 1 }),
  build: t.Optional(t.String({ maxLength: 64 })),
  loadedAt: t.Optional(t.String({ maxLength: 40 })),
}

export const tillWordController = new Elysia({ prefix: '/org/:orgId/trade/pos' })
  .use(AppAuthService)
  .post(
    '/till-word',
    async ({ params: { orgId }, body, request, user, set, status }: any) => {
      const claims = verifyDesktopToken(request.headers.get(DESKTOP_TOKEN_HEADER) ?? undefined)
      const desktopId = claims && String(claims.orgId) === String(orgId) ? claims.desktopId : undefined
      const deviceIds = await wordDevices(orgId, body, user)
      const kept = await takePageWord(orgId, body, { desktopId, deviceIds })
      if (kept.lost) set.headers['retry-after'] = '10'
      return answer(kept, status)
    },
    {
      isSignIn: true,
      body: t.Object({
        ...wordFields,
        state: t.Union([t.Literal('idle'), t.Literal('sale'), t.Literal('storno')]),
        sessionId: t.Optional(t.String({ maxLength: 24 })),
        documentId: t.Optional(t.String({ maxLength: 24 })),
      }),
    },
  )

const NO_TILL = { code: 'till_required', message: 'Only a till\'s own window says this word.' }

/**
 * The word of a page in a till's window, with no signed-in person. ⚠ Idle only, by its schema: with the till's
 * credential and no person, a page may say that it is loaded and holds nothing, never that a sale or a storno is
 * in hand, and it is kept on the row of the till the credential names, never another's. It ends a word of its own
 * load only (a load is the page's own, never shown to anyone), so it ends no other page's sale.
 */
export const tillWindowWordController = new Elysia().post(
  '/till-word',
  async ({ body, request, set, status }: any) => {
    const claims = verifyDesktopToken(request.headers.get(DESKTOP_TOKEN_HEADER) ?? undefined)
    if (!claims) return status(401, NO_TILL)
    try {
      // The row is the revocation list, here as on every desktop route.
      await loadActiveDesktop(claims)
    } catch (e) {
      if (e instanceof DesktopError) return status(e.statusCode, { code: e.code, message: e.message })
      throw e
    }
    const kept = await takePageWord(String(claims.orgId), { ...body, state: 'idle' }, { desktopId: claims.desktopId, deviceIds: [] })
    if (kept.lost) set.headers['retry-after'] = '10'
    return answer(kept, status)
  },
  { body: t.Object({ ...wordFields, state: t.Literal('idle') }) },
)
