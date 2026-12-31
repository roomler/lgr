import { useAppStore } from '../stores/app.store'
import { orgDay, orgDayPlusMonths, storedDay, zoneNamedBy } from '../format/org-day'

/**
 * Today, and days and months from it, in the current org's zone: a form's default dates (#1402, `format/org-day`).
 * The zone is read at each call, so a default made after `/auth/me` answered counts in the org's zone whatever the
 * tab held before. Every form that defaults a date to today asks this: the documents, orders and payments, and the
 * accounting and inventory forms.
 */
export function useOrgDay() {
  const appStore = useAppStore()
  const zone = () => appStore.currentOrg?.settings?.timezone
  return {
    today: () => orgDay(zone()),
    plusDays: (n: number) => orgDay(zone(), n),
    plusMonths: (n: number) => orgDayPlusMonths(zone(), n),
    /** The day a stored date names, for a form that loads it (`storedDay`): never the ISO string cut at the `T` (#1910). */
    dayOf: (value: unknown) => storedDay(value, zone()),
  }
}

/** How long a page waits, at most, for `/auth/me` to name the org's zone before it starts. */
export const ZONE_WAIT_MS = 4000

/**
 * Before the page starts: a tab whose stored org names no zone asks `/auth/me` first (#1402).
 *
 * An org stored before the sign-in answer carried the zone (`orgBrief`), or by an older server, names none, and a
 * form opened as the page loads would make its default date before `/auth/me` answers, in Bulgarian time, whatever the
 * org's zone. Asked once: the answer stores the whole org (`updateOrg`), zone included. Bounded by {@link ZONE_WAIT_MS},
 * and a failure is the layout's to handle as it always was: the page starts either way. A tab signed in to no org, or
 * whose org names its zone (every sign-in and switch from this release), waits for nothing.
 */
export async function orgZoneKnown(waitMs: number = ZONE_WAIT_MS): Promise<void> {
  const appStore = useAppStore()
  if (!appStore.token || !appStore.currentOrg?.id || zoneNamedBy(appStore.currentOrg)) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    appStore.fetchProfile().catch(() => {
      // Ignored: a failed /auth/me is the session's to answer (a 401 signs out); the page starts in Bulgarian time.
    }),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs) }),
  ])
  if (timer) clearTimeout(timer)
}
