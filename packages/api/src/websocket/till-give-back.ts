import { PAGE_SHUT_WORDS, TILL_SHUT_WORDS } from 'fiscal/device-turn'
import { logger } from 'services/logger'

/**
 * #1540: the turn a till gives back, said on its device's bridge too, beside the ping: `{ "type": "ping", "giveBack":
 * "<turn name>" }`. The bridge is what carries a receipt, so a till that can print can say that its printer is open,
 * also where its reports do not come through. It is the word `give_back` of the turn's protocol (section 4), taken as on
 * a report; only the report's answer acknowledges it. A field on the ping, because a hub from before it answers an
 * unknown message with an error.
 */
type Take = (desktop: { _id: string; orgId: string }, word: { step: 'give_back'; turn: string }) => Promise<unknown>
let take: Take | null = null

/** The word's one way in (`desktop-v1.controller.ts#takeWord`), set there: this file knows no service. */
export function onGiveBack(fn: Take): void {
  take = fn
}

/** What a till's shell or a page (FR-20.129) refused a command with, in words where it is the till's update or the page's reload. */
export const refusedInWords = (error: unknown): string | undefined =>
  (error === 'till_updating' ? TILL_SHUT_WORDS : error === 'page_reloading' ? PAGE_SHUT_WORDS : (error as string | undefined))

/** The ping answered first, then the turn given back beside it, taken without holding the socket. */
export function answerPing(ws: { send(s: string): unknown }, who: { kind: string; orgId?: string; desktopId?: string } | null | undefined, turn: unknown): void {
  ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }))
  if (!take || who?.kind !== 'desktop' || !who.desktopId || !who.orgId || typeof turn !== 'string' || !turn || turn.length > 64) return
  take({ _id: who.desktopId, orgId: who.orgId }, { step: 'give_back', turn })
    .catch(err => logger.warn({ err, desktopId: who.desktopId }, 'The turn: a give_back said on the bridge was not taken; it is said again'))
}
