/**
 * What the administrator's pages of a LINKED server (Users, Invitations) show for its invitations (FR-20 B29): plain
 * functions from the routes' answers to what a page renders. No Vue, no store, no HTTP, so
 * `unit/invite-admin-view.test.ts` holds every decision.
 *
 * On a linked server the people of an organisation are lgrai.app's: a newcomer is invited, accepts on lgrai.app, and
 * the server adds them when the join arrives. Its lists say so (`viaCloud: true` on `GET /org/:orgId/invite` and on
 * `GET /org/:orgId/user`). Without it, on the cloud and on a server that is not linked, both pages are what they were.
 */

/** Whether a list's answer says that people come through the cloud. Only `true` does: an empty list says nothing. */
export function viaCloudOf(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && (answer as { viaCloud?: unknown }).viaCloud === true
}
