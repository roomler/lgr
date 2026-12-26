import { Elysia, t } from 'elysia'
import { can, grantOf } from 'services/biz/access/evaluate'
import { createAuditEntry } from 'services/biz/audit-log.service'
import {
  RolloutError, endTillTurn, goOnWithout, nameFirstTill, releaseAgain, releaseTillDevices, rolloutPage, stopRollout,
} from 'services/biz/desktop/till-turn-page.service'
import { askTillBack, toldToDrop, withdrawBackAsk } from 'services/biz/desktop/till-turn-back.service'
import { HomeElsewhereError } from 'db/home/home'
import { nodeRole } from 'config'
import { AuthService } from '../auth/auth.service.js'
import { requestDesktopBack } from '../websocket/desktop.js'
import { offerNow, tellTills } from './desktop-v1.controller.js'

/**
 * #1287, "The turn": the shop's rollout on the Desktops page, and the admin's word on it (FR-20 B56, step 3).
 *
 * - `GET  /org/:orgId/desktops/rollout`: the version offered, and the org's rollouts, the newest first: who holds the
 *   turn and at which step, the first till, which passed, failed, were gone on without, and wait. On the cloud also the
 *   card of the version offered before the org has a record of it (#1506; it writes nothing).
 * - `POST …/rollout/:version/stop`: *Stop*. No till takes the version until *Release again*. Of the version offered it
 *   makes the record where there is none (#1506). `stopped: false`: it was stopped already, and that stop stands (#1494).
 * - `POST …/rollout/:version/release`: *Release again*, after a stop or a failure, with the `rev` the page read (#1494):
 *   409 `rollout_changed` on another, 409 `rollout_page_outdated` with none (a page open since before #1494).
 * - `POST …/rollout/:version/go-on`: *Go on without it*: the till silent since its install (row 41), or the first till
 *   named, is no longer waited for, and its refusal ends.
 * - `POST …/rollout/:version/first`: the admin names the first till.
 * - `POST …/rollout/tills/:desktopId/release-devices`: "release its devices" (B56 mend 3, F3): a till gone on without
 *   whose printing stays refused prints again, by the admin's word. 409 `nothing_refused` when no rollout keeps one.
 * - `POST …/rollout/tills/:desktopId/end-turn`: "End this till's turn" (#1434 mend 2), the Administrator's ONLY (every
 *   capability, `grantOf(user).all`), with the reason the person gave in the dialog that says the till may still be
 *   installing: a till whose turn has had no word for 15 minutes (`till-turn-page.service.ts#endTillTurn`; 409
 *   `turn_not_quiet` before, `no_turn_held`, `turn_changed`). The turn passes on; a till whose printing it refused stays
 *   refused (mend 3, ruling 2), as after *Go on without it*, until "release its devices". Audited, who and why.
 * - `POST …/rollout/tills/:desktopId/go-back` (FR-20.128): sends the till back from `version`, which the page showed it
 *   running, to the version before that it keeps. The Administrator's ONLY too, with a reason, audited; the rollout of
 *   `version` stops with it. 409 `till_moved`, `no_way_back`, `back_below_min`, `already_asked`, `rollout_changed`.
 * - `POST …/rollout/tills/:desktopId/go-back/withdraw` (FR-20.128): takes that ask back, by its `id`, until its turn is given.
 *   The Administrator's ONLY, audited. 409 `ask_over`, `back_turn_given`, `rollout_changed`.
 *
 * Under the `desktops` rule (`config/access/routes.ts`, each named). "Update now" and "Update all" stay where they were
 * (`desktop.controller.ts`): they make the tills ask, and each still waits for its turn.
 */

function refused(status: any, e: unknown) {
  if (e instanceof RolloutError) return status(e.statusCode, { code: e.code, message: e.message })
  if (e instanceof HomeElsewhereError) return status(409, { code: 'org_home_elsewhere', message: e.message })
  throw e
}

const version = t.Object({ orgId: t.String(), version: t.String({ minLength: 1, maxLength: 40 }) })
const tillParams = t.Object({ orgId: t.String(), desktopId: t.String({ pattern: '^[0-9a-fA-F]{24}$' }) })
/** An action that takes nothing but the version in its path: no body, or an empty one. */
const nothing = t.Optional(t.Object({}, { additionalProperties: false }))
/** #1494: the `rev` the page read. A page from before it sends none, and `releaseAgain` refuses that in words. */
const seen = t.Optional(t.Object({ rev: t.Optional(t.Integer({ minimum: 0 })) }, { additionalProperties: false }))

export const desktopRolloutController = new Elysia({ prefix: '/org/:orgId/desktops/rollout' })
  .use(AuthService)
  .get(
    '',
    async ({ params: { orgId }, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      return rolloutPage(orgId, offerNow()?.version ?? null, nodeRole() === 'global')
    },
    { isSignIn: true },
  )
  .post(
    '/:version/stop',
    async ({ params: { orgId, version: v }, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      let stopped: boolean
      try {
        stopped = await stopRollout(orgId, v, offerNow()?.version ?? null)
      } catch (e) {
        return refused(status, e)
      }
      if (!stopped) return { ok: true, stopped }
      createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: v, entityName: `rollout ${v}`, changes: [{ field: 'state', oldValue: null, newValue: 'stopped' }] })
      return { ok: true, stopped }
    },
    { isSignIn: true, params: version, body: nothing },
  )
  .post(
    '/:version/release',
    async ({ params: { orgId, version: v }, body, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      try {
        await tellTills(orgId, await releaseAgain(orgId, v, body?.rev))
        for (const id of await toldToDrop(orgId, v)) await requestDesktopBack(id)
      } catch (e) {
        return refused(status, e)
      }
      createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: v, entityName: `rollout ${v}`, changes: [{ field: 'state', oldValue: null, newValue: 'open' }] })
      return { ok: true }
    },
    { isSignIn: true, params: version, body: seen },
  )
  .post(
    '/:version/go-on',
    async ({ params: { orgId, version: v }, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      try {
        await tellTills(orgId, await goOnWithout(orgId, v))
      } catch (e) {
        return refused(status, e)
      }
      createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: v, entityName: `rollout ${v}`, changes: [{ field: 'skipped', oldValue: null, newValue: 'the till waited for' }] })
      return { ok: true }
    },
    { isSignIn: true, params: version, body: nothing },
  )
  .post(
    '/:version/first',
    async ({ params: { orgId, version: v }, body, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      try {
        await nameFirstTill(orgId, v, body.desktopId)
      } catch (e) {
        return refused(status, e)
      }
      createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: v, entityName: `rollout ${v}`, changes: [{ field: 'firstTillId', oldValue: null, newValue: body.desktopId }] })
      return { ok: true }
    },
    { isSignIn: true, params: version, body: t.Object({ desktopId: t.String({ pattern: '^[0-9a-fA-F]{24}$' }) }) },
  )
  .post(
    '/tills/:desktopId/release-devices',
    async ({ params: { orgId, desktopId }, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!can(user, 'desktops.manage')) return status(403, { message: 'Forbidden' })
      let versions: string[]
      try {
        versions = await releaseTillDevices(orgId, desktopId)
      } catch (e) {
        return refused(status, e)
      }
      createAuditEntry({ orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: desktopId, entityName: `rollout ${versions.join(', ')}`, changes: [{ field: 'silentRefused', oldValue: versions.join(', '), newValue: 'released' }] })
      return { ok: true, versions }
    },
    { isSignIn: true, params: tillParams, body: nothing },
  )
  .post(
    '/tills/:desktopId/end-turn',
    async ({ params: { orgId, desktopId }, body, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      // #1434 mend 2 (ruling 2): the Administrator's only. The till may still be installing: a person's word, not a setting.
      if (!grantOf(user).all) return status(403, { message: 'Only an Administrator ends a till\'s turn.' })
      let ended: Awaited<ReturnType<typeof endTillTurn>>
      try {
        ended = await endTillTurn(orgId, desktopId)
      } catch (e) {
        return refused(status, e)
      }
      await tellTills(orgId, ended.notify)
      createAuditEntry({
        orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: desktopId,
        entityName: `rollout ${ended.version}`, changes: [{ field: 'turn', oldValue: `${ended.turn} (${ended.step})`, newValue: `ended by an administrator: ${body.reason.trim()}` }],
      })
      return { ok: true, version: ended.version }
    },
    { isSignIn: true, params: tillParams, body: t.Object({ reason: t.String({ minLength: 1, maxLength: 500, pattern: '\\S' }) }, { additionalProperties: false }) },
  )
  .post(
    '/tills/:desktopId/go-back',
    async ({ params: { orgId, desktopId }, body, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!grantOf(user).all) return status(403, { message: 'Only an Administrator sends a till back to the version before.' })
      const reason = body.reason.trim()
      const who = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username
      let asked: Awaited<ReturnType<typeof askTillBack>>
      try {
        asked = await askTillBack(orgId, desktopId, { version: body.version, reason, userId: user.id, who }, offerNow()?.minVersion ?? null)
      } catch (e) {
        return refused(status, e)
      }
      createAuditEntry({
        orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: desktopId, entityName: asked.name,
        changes: [{ field: 'goBack', oldValue: body.version, newValue: `${asked.to}: ${reason}` }],
      })
      const delivered = await requestDesktopBack(desktopId)
      return { ok: true, to: asked.to, delivered }
    },
    { isSignIn: true, params: tillParams, body: t.Object({ version: t.String({ minLength: 1, maxLength: 40 }), reason: t.String({ minLength: 1, maxLength: 500, pattern: '\\S' }) }, { additionalProperties: false }) },
  )
  .post(
    '/tills/:desktopId/go-back/withdraw',
    async ({ params: { orgId, desktopId }, body, user, status }: any) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      if (!grantOf(user).all) return status(403, { message: 'Only an Administrator withdraws an ask to send a till back.' })
      const who = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username
      let withdrawn: Awaited<ReturnType<typeof withdrawBackAsk>>
      try {
        withdrawn = await withdrawBackAsk(orgId, desktopId, { id: body.id, who })
      } catch (e) {
        return refused(status, e)
      }
      createAuditEntry({
        orgId, userId: user.id, operatorCode: user.operatorCode, action: 'update', module: 'admin', entityType: 'desktop', entityId: desktopId, entityName: `rollout ${withdrawn.version}`,
        changes: [{ field: 'goBack', oldValue: withdrawn.version, newValue: 'withdrawn' }],
      })
      await requestDesktopBack(desktopId)
      return { ok: true }
    },
    { isSignIn: true, params: tillParams, body: t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }) },
  )
