import { Elysia, t } from 'elysia'
import { mongoose } from 'db/connection'
import { deviceFromJournalDocument, deviceFromSession } from 'fiscal/fiscal-route'
import { verifyDesktopToken } from 'services/biz/desktop/desktop.service'
import { WORD_LIFE_MS, takePageWord } from 'services/biz/desktop/till-sells.service'
import { AppAuthService } from '../auth/app-auth.service.js'
import { DESKTOP_TOKEN_HEADER } from '../../front/front-guard.js'

/**
 * #1286: the sale page's word about what it holds, `POST /org/:orgId/trade/pos/till-word`.
 *
 * The page says it at its load with nothing in hand, again every 30 s while a sale or a storno is in hand, when it
 * is done, and when it reaches the hub after the hub or its own shell was away (`ui-shared/cash-register/till-word.ts`).
 * The hub keeps it 90 s (`till-sells.service.ts`): by the till's token, which the loopback proxy stamps on every
 * request of a till behind a shop's server, and by the fiscal device the sale or the storno will print on, which the
 * hub resolves here as the sale's and the storno's own routes do (`fiscal-route.ts`). A page in the cloud carries no
 * token, so its word names a device only.
 *
 * Its access rule is `POST trade/pos/till-word` in `config/access/routes.ts`: whoever sells or reverses a sale.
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

export const tillWordController = new Elysia({ prefix: '/org/:orgId/trade/pos' })
  .use(AppAuthService)
  .post(
    '/till-word',
    async ({ params: { orgId }, body, request, user }: any) => {
      const claims = verifyDesktopToken(request.headers.get(DESKTOP_TOKEN_HEADER) ?? undefined)
      const desktopId = claims && String(claims.orgId) === String(orgId) ? claims.desktopId : undefined
      const deviceIds = await wordDevices(orgId, body, user)
      const { taken, till } = await takePageWord(orgId, body, { desktopId, deviceIds })
      // `taken: false` with `till: true` is an older word of its load: acknowledged, and not acted on (row 93).
      return { ok: true, taken, till, holdsMs: WORD_LIFE_MS }
    },
    {
      isSignIn: true,
      body: t.Object({
        load: t.String({ minLength: 8, maxLength: 64 }),
        seq: t.Integer({ minimum: 1 }),
        state: t.Union([t.Literal('idle'), t.Literal('sale'), t.Literal('storno')]),
        build: t.Optional(t.String({ maxLength: 64 })),
        loadedAt: t.Optional(t.String({ maxLength: 40 })),
        sessionId: t.Optional(t.String({ maxLength: 24 })),
        documentId: t.Optional(t.String({ maxLength: 24 })),
      }),
    },
  )
