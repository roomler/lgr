import type { RepositoryRegistry } from 'dal'
import { isHomeHere } from 'db/home/home'
import { APP_REGISTRY, APP_IDS, isAppId, type AppId } from 'config/constants'
import { appsOpenedBy, type Grant } from 'config/access'
import { getRepos } from '../context.js'
import { logger } from '../logger/logger.js'

export interface AppInfo {
  id: AppId
  name: string
  icon: string
  color: string
  path: string
  description: string
  enabled: boolean
}

/**
 * The apps a session's role opens: those whose pages its grant opens (`appsOpenedBy`, FR-27.5), read live, so an edit
 * of the role reaches the tiles with no sign-out. The Administrator every app. FR-27 P3-6 (#529): the legacy answer
 * (the token's permissions against `APP_REGISTRY`, every app for `role: 'admin'`) is gone; no grant, no app.
 */
export async function getAvailableApps(orgId: string, grant: Grant | null | undefined, userId?: string, repos?: RepositoryRegistry): Promise<AppInfo[]> {
  const r = repos ?? getRepos()

  let enabledApps = await r.orgApps.findMany({ orgId })
  const existingAppIds = enabledApps.map(a => (a as any).appId)
  const missingAppIds = APP_IDS.filter(id => !existingAppIds.includes(id))

  // Lazy auto-activate missing apps for existing orgs (freemium model).
  // FR-20.6: only at the org's home. On a mirror nothing is inserted; the missing apps are shown as
  // the default the insert would have written (enabled).
  const atHome = missingAppIds.length > 0 && (await isHomeHere(orgId))
  if (missingAppIds.length > 0 && !atHome) {
    enabledApps = [...enabledApps, ...missingAppIds.map(appId => ({ orgId, appId, enabled: true }) as any)]
  } else if (missingAppIds.length > 0) {
    await Promise.all(
      missingAppIds.map(appId =>
        r.orgApps.create({
          orgId,
          appId,
          enabled: true,
          activatedAt: new Date(),
          activatedBy: userId || 'system',
        } as any),
      ),
    )
    enabledApps = await r.orgApps.findMany({ orgId })
  }

  const enabledAppIds = new Set(enabledApps.map(a => (a as any).appId))
  const opened = new Set<string>(appsOpenedBy(grant ?? null))

  return APP_IDS
    .filter(appId => opened.has(appId))
    .map(appId => ({
      id: appId,
      ...APP_REGISTRY[appId],
      enabled: enabledAppIds.has(appId),
    }))
}

/**
 * #1477: an app id that is not in the catalogue (`APP_IDS`). The address's `:appId` is any string, and the activate
 * route used to store an `OrgApp` row for one (`not-an-id`, logged "App activated"); the deactivate route switched off
 * a stored row of an app that is gone (`pos`). Refused before anything is read or written; the controller answers 404.
 */
export class UnknownAppError extends Error {
  readonly code = 'unknown_app'
  readonly param = 'appId'
  constructor() {
    super('There is no such app.')
    this.name = 'UnknownAppError'
  }
}

export async function activateApp(orgId: string, appId: AppId, userId: string, repos?: RepositoryRegistry): Promise<AppInfo> {
  if (!isAppId(appId)) throw new UnknownAppError()
  const r = repos ?? getRepos()
  const org = await r.orgs.findById(orgId)
  if (!org) throw new Error('Organization not found')

  const existing = await r.orgApps.findOne({ orgId, appId } as any)
  if (existing && (existing as any).enabled) {
    return { id: appId, ...APP_REGISTRY[appId], enabled: true }
  }

  if (existing) {
    await r.orgApps.update(existing.id, { enabled: true, activatedAt: new Date(), activatedBy: userId } as any)
  } else {
    await r.orgApps.create({
      orgId,
      appId,
      enabled: true,
      activatedAt: new Date(),
      activatedBy: userId,
    } as any)
  }
  logger.info({ orgId, appId, userId }, 'App activated')

  return { id: appId, ...APP_REGISTRY[appId], enabled: true }
}

export async function deactivateApp(orgId: string, appId: AppId, repos?: RepositoryRegistry): Promise<AppInfo> {
  if (!isAppId(appId)) throw new UnknownAppError()
  const r = repos ?? getRepos()
  const existing = await r.orgApps.findOne({ orgId, appId } as any)
  if (existing) {
    await r.orgApps.update(existing.id, { enabled: false } as any)
  }
  logger.info({ orgId, appId }, 'App deactivated')

  return { id: appId, ...APP_REGISTRY[appId], enabled: false }
}
