import { useAppStore } from '../store/app.store'
import { orgDay, orgDayPlusMonths } from './org-day'

/** Today, and days and months from it, in the current org's zone: a form's default dates (#1402, `org-day.ts`). */
export function useOrgDay() {
  const appStore = useAppStore()
  const zone = () => appStore.currentOrg?.settings?.timezone
  return {
    today: () => orgDay(zone()),
    plusDays: (n: number) => orgDay(zone(), n),
    plusMonths: (n: number) => orgDayPlusMonths(zone(), n),
  }
}
