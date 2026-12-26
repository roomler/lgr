import { Elysia } from 'elysia'
import { nodeRole } from 'config'
import { isReadOnlyRoute } from 'services/biz/route-class'
import { isForeignOrg } from 'services/biz/tenant-guard'
import { PERSONAL_DATA_ON_LGRAI_ONLY } from 'services/biz/personal-data/personal-data.service'

/**
 * FR-25 §3.11 (owner, 2026-11-20; #1387): payroll and employees' personal data are kept on lgrai.app, never on a store's
 * server. So on a master EVERY writing route of the payroll API (employees, contracts, absences, leave balances,
 * timesheets, runs with their calculate and approve, payslips, the imports, and the POSTs that reveal or print) is
 * refused, 409 `personal_data_on_lgrai_only`, before its body is validated and before any database work: an employee
 * with no personal field writes a salary in clear, a generic run writes its gross and net, and neither reaches the vault.
 * Reads stay allowed: there is nothing to find. A write is what `route-class.ts` says it is.
 *
 * ⚠ A TRANSFORM hook, after the auth plugin's (each payroll controller uses `AppAuthService` first): a caller without a
 * session or the capability is refused there as before, and another org's URL is left to the tenant guard's 403.
 * ⚠ Unnamed on purpose: Elysia dedupes a named plugin, and each controller must get its own hook.
 */
export const payrollStaysOnLgrai = () => new Elysia()
  .onTransform({ as: 'scoped' }, ({ user, params, request, route, status }: any) => {
    if (nodeRole() !== 'master' || isReadOnlyRoute(request.method, route)) return
    if (isForeignOrg(user, params?.orgId)) return
    throw status(409, PERSONAL_DATA_ON_LGRAI_ONLY)
  })
