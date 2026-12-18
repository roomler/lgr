import { Elysia, t } from 'elysia'
import { mongoose } from 'db/connection'
import { HomeElsewhereError } from 'db/home/home'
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
 *   not (the PIN pad, the journal, a `startPath`): "idle, this load, this build"; and a sale or a storno in hand and
 *   its "done", said there TOO by a page in a till's window, so that a person's route that refuses or fails never
 *   leaves the till free while something is in hand. Its credential is the till's own (`X-LGR-Desktop-Token`, its
 *   signature and its active row, as the LAN ingress checks it), and the word is kept on that till's row alone,
 *   naming no device: it can only hold that one till, never another, and its "done" ends its own load's word only.
 *   A public route for that reason (`public-routes.ts`).
 *
 * The page's side: `ui-shared/cash-register/till-word.ts`. A word the hub could not keep, its row taken by other
 * processes every time it tried, is answered 503: the page says it again 10 s later. One its org's home refuses (freezing
 * or frozen for a move) is answered 409 `org_home_elsewhere` (`takePageWord` throws it, `keepWord` answers it), never as heard: the page says
 * it again too, and the till holds meanwhile (`home_frozen`).
 */

const oid = (id: unknown) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)

/**
 * The till a credential names, when it is this org's and its row takes it now: active, its key not rotated since
 * (`loadActiveDesktop`, `keyEpoch`), as the till's own route and every desktop route check it. Else none: the word is
 * then kept by its device alone, never tied to a till by a token its row no longer takes.
 */
async function tillOf(header: string | null, orgId: string): Promise<string | undefined> {
  const claims = verifyDesktopToken(header ?? undefined)
  if (!claims || String(claims.orgId) !== String(orgId)) return undefined
  try {
    await loadActiveDesktop(claims)
    return claims.desktopId
  } catch (e) {
    if (e instanceof DesktopError) return undefined
    throw e
  }
}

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

/**
 * Keep the word; a refusal of its org's home (freezing or frozen for a move) answered 409 `org_home_elsewhere` here,
 * as the app's error handler would, so that no route ever answers it as heard (`takePageWord`).
 */
async function keepWord(keep: () => Promise<PageWordTaken>, set: any, status: any) {
  let kept: PageWordTaken
  try {
    kept = await keep()
  } catch (e) {
    if (e instanceof HomeElsewhereError) return status(409, { code: 'org_home_elsewhere', message: e.message })
    throw e
  }
  if (kept.lost) set.headers['retry-after'] = '10'
  return answer(kept, status)
}

const wordFields = {
  // A page's own id for its load (a UUID). ⚠ Never one the hub names itself (`~folded-…`, `till-sells.service.ts`).
  load: t.String({ minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' }),
  seq: t.Integer({ minimum: 1 }),
  build: t.Optional(t.String({ maxLength: 64 })),
  loadedAt: t.Optional(t.String({ maxLength: 40 })),
}

const wordBody = {
  ...wordFields,
  state: t.Union([t.Literal('idle'), t.Literal('sale'), t.Literal('storno')]),
  sessionId: t.Optional(t.String({ maxLength: 24 })),
  documentId: t.Optional(t.String({ maxLength: 24 })),
}

export const tillWordController = new Elysia({ prefix: '/org/:orgId/trade/pos' })
  .use(AppAuthService)
  .post(
    '/till-word',
    async ({ params: { orgId }, body, request, user, set, status }: any) => {
      const desktopId = await tillOf(request.headers.get(DESKTOP_TOKEN_HEADER), orgId)
      const deviceIds = await wordDevices(orgId, body, user)
      return keepWord(() => takePageWord(orgId, body, { desktopId, deviceIds }), set, status)
    },
    { isSignIn: true, body: t.Object(wordBody) },
  )

/**
 * No till's credential at all: no shell's proxy stands behind the page (it adds one to every request, or answers
 * 503 itself), so the page stops saying its till's word. A credential that does not verify is another answer
 * (`till_token_refused`), which the page tries again after a back-off: a key rotated is not a page without a till.
 */
const NO_TILL = { code: 'till_required', message: 'Only a till\'s own window says this word.' }
const TOKEN_REFUSED = { code: 'till_token_refused', message: 'This till\'s credential was not accepted just now.' }

/**
 * The word of a page in a till's window, by the till's credential alone, signed in or not. ⚠ It is kept on the row
 * of the till the credential names, never another's, and names no device: a word in hand here can only hold that
 * one till (the safe direction), and its "done" ends a word of its own load only (a load is the page's own, never
 * shown to anyone), so it ends no other page's sale. The device a sale prints on goes by the person's route.
 *
 * Accepted (the third review's ruling): a request captured off the till's window, sent again, can say "done" for its
 * own load's word and so free its own till. Whoever holds the till's credential is the till: it can do that and more.
 */
export const tillWindowWordController = new Elysia().post(
  '/till-word',
  async ({ body, request, set, status }: any) => {
    const header = request.headers.get(DESKTOP_TOKEN_HEADER)
    if (!header) return status(401, NO_TILL)
    const claims = verifyDesktopToken(header)
    if (!claims) return status(401, TOKEN_REFUSED)
    try {
      // The row is the revocation list, here as on every desktop route.
      await loadActiveDesktop(claims)
    } catch (e) {
      if (e instanceof DesktopError) return status(e.statusCode, { code: e.code, message: e.message })
      throw e
    }
    const { load, seq, build, loadedAt, state } = body
    return keepWord(() => takePageWord(String(claims.orgId), { load, seq, build, loadedAt, state }, { desktopId: claims.desktopId, deviceIds: [] }), set, status)
  },
  { body: t.Object(wordBody) },
)
