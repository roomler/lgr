import { loadRouteLocation, parseQuery, type Router } from 'vue-router'
import { APP_NAV_META, type PageDef } from './page-registry'
import { ref } from 'vue'
import { goTo, routerPathFor } from './navigate'
import { openingAfresh } from './record-view-key'
import { formHoldsWork } from '../session/switch-guards'
import type { PendingChangeEntry } from '../stores/pending-changes.types'

export { routerPathFor } from './navigate'

/** The route meta a module's shell record carries (FR-24.3): `{ module: '<app id>' }`. */
type MatchedLike = { path: string; meta?: Record<string | number | symbol, unknown> }

/**
 * FR-24.4: an app-relative path ("/orders", from a menu, a breadcrumb or a back-to) as the router
 * names it here. The prefix is the path of the module's shell record in the current route: "" for
 * a module that is its own SPA, and "/invoicing" once every module is one SPA. So no menu or
 * breadcrumb names its router's base. A path that is not absolute, and a route outside any module,
 * pass through.
 */
export function inModule(route: { matched: ReadonlyArray<MatchedLike> }, to: string): string {
  if (!to.startsWith('/')) return to
  const shell = route.matched.find(r => typeof r.meta?.module === 'string')
  const prefix = !shell || shell.path === '/' ? '' : shell.path.replace(/\/+$/, '')
  return prefix + to
}

/**
 * FR-24.7: where a Pending-changes entry reopens. `routePath` was the route's path in the app it
 * was made in ("/devices/1" under /pos, which the server still answers) and, since FR-24, may be the
 * path inside a bigger SPA ("/pos/devices/1" under /invoicing, which that router redirects) or a full
 * one; every form lands on the same page.
 */
export function pendingRestoreUrl(entry: { appId: string; routePath?: string; id: string }): string | null {
  if (!entry.routePath) return null
  const base = APP_NAV_META[entry.appId]?.base ?? `/${entry.appId}`
  const path = entry.routePath === base || entry.routePath.startsWith(`${base}/`) ? entry.routePath : base + entry.routePath
  return `${path}${path.includes('?') ? '&' : '?'}restore=${encodeURIComponent(entry.id)}`
}

type KeptEntry = Pick<PendingChangeEntry, 'id' | 'appId' | 'mode' | 'routeName' | 'routeParams' | 'routePath'>

/**
 * #1793: the route a Pending-changes entry reopens at, by its name. A new document keeps the query it was left with,
 * which says what it is and what it was made from (`?type=credit_note&relatedInvoiceId=`, `?copyOf=`, `?productId=`):
 * without it a credit note came back as an invoice. A stored one is told by its id.
 */
export function keptRoute(entry: KeptEntry) {
  const kept = entry.mode === 'create' ? parseQuery((entry.routePath ?? '').split('#')[0]!.split('?')[1] ?? '') : {}
  return { name: entry.routeName, params: entry.routeParams, query: { ...kept, restore: entry.id } }
}

/** Open an entry of the Pending Changes panel: the one way both shells take (`ModuleLayout`, the portal's `DefaultLayout`). */
export function openKept(entry: KeptEntry, router: Router): void {
  // A route this router knows, by name: an entry from before a page moved (`appId: 'pos'`, the till's old paths)
  // reopens at the page's new home.
  if (entry.routeName && router.hasRoute(entry.routeName)) {
    const at = router.resolve(keptRoute(entry)).fullPath
    // #1815: the address is still the entry's while its record has not loaded: pressed again, it is opened again.
    void (at === router.currentRoute.value.fullPath ? openAfresh(at, router) : router.push(keptRoute(entry)))
    return
  }
  const url = pendingRestoreUrl(entry)
  if (url) goTo(url, { router })
}

type RouteLike = { matched: ReadonlyArray<{ components?: Record<string, unknown> | null }> }

function leafView(route: RouteLike): unknown {
  return route.matched[route.matched.length - 1]?.components?.default
}

/**
 * FR-24.6: the key of the shell's `<router-view>`. `openPage` bumps it after a push that kept the
 * same view component, so the view mounts afresh rather than going on showing the document that
 * was open.
 */
export const viewKey = ref(0)

/**
 * Move to `address`, whose view is the one on screen, and mount it afresh. The form on it asks first, as on any leave
 * (#1801): refused, nothing moves. The address may be the one the page is on already: `force` has the guards asked all
 * the same, and `replace` leaves no second step in the browser's history.
 */
export async function openAfresh(address: string, router: Router): Promise<void> {
  const { path, query, hash, fullPath } = router.resolve(address)
  const again = fullPath === router.currentRoute.value.fullPath
  const failure = await openingAfresh(fullPath, () => router.push({ path, query, hash, force: again, replace: again }))
  if (!failure) viewKey.value++
}

/**
 * Open a registry page from wherever the person is (★, „+ Нов", a favourite tile).
 *
 * It is a router push, with no page load: one SPA serves every page (FR-24.21).
 *
 * A target that renders the SAME view component as the current route (from /invoices/123/edit to
 * /invoices/new) is a push too, followed by a remount (`viewKey`): Vue Router keeps the component
 * instance, so the "new" form would otherwise go on showing the document that was open. The form asks
 * about its unsaved edits first, from a new document to a new one too (#1801), and on the address it is
 * already on: „+ Нов" over a new invoice that was typed into starts another. It used to be a page load,
 * which drops the till's printer (FR-24).
 */
export async function openPage(page: PageDef, router?: Router | null): Promise<void> {
  const inHere = router ? routerPathFor(page.path, router) : null
  if (router && inHere) {
    try {
      const target = router.resolve(inHere)
      const current = router.currentRoute.value
      if (target.fullPath === current.fullPath && !formHoldsWork()) return
      if (target.matched.length) {
        await loadRouteLocation(target)
        if (leafView(target) === leafView(current)) await openAfresh(target.fullPath, router)
        else await router.push(target.fullPath)
        return
      }
    } catch {
      // Could not resolve or load the route here: the move below still gets there.
    }
  }
  goTo(page.path, { router })
}