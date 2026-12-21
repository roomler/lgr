import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { getBalanceSheet, getTrialBalance, getProfitLoss } from 'services/biz/accounting.service'
import { reportDayEnd, reportDayStart, yearSoFar } from 'services/utils/report-day'
import { orgTimeZone } from 'services/biz/org-day'

const OBJECT_ID = '^[0-9a-fA-F]{24}$'

export const reportController = new Elysia({ prefix: '/org/:orgId/accounting/report' })
  .use(AppAuthService)
  .get('/trial-balance', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    // #1452: a date is the org's day, in its zone.
    const asOf = reportDayEnd(query.asOf, await orgTimeZone(orgId))
    if (asOf === null) return status(422, { message: `Invalid date: ${query.asOf}` })

    const rows = await getTrialBalance(orgId, { fiscalYearId: query.fiscalYearId, fiscalPeriodId: query.fiscalPeriodId, asOf })
    return { rows }
  }, {
    isSignIn: true,
    query: t.Object({
      fiscalYearId: t.Optional(t.String({ pattern: OBJECT_ID })),
      fiscalPeriodId: t.Optional(t.String({ pattern: OBJECT_ID })),
      asOf: t.Optional(t.String()),
    }),
  })
  .get('/profit-loss', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    // #1452: a date is the org's day, in its zone, and the default the org's year so far.
    const zone = await orgTimeZone(orgId)
    const startDate = reportDayStart(query.startDate, zone)
    const endDate = reportDayEnd(query.endDate, zone)
    if (startDate === null || endDate === null) return status(422, { message: `Invalid date: ${startDate === null ? query.startDate : query.endDate}` })

    const year = yearSoFar(zone)
    const data = await getProfitLoss(orgId, startDate ?? year.start, endDate ?? year.end)
    return data
  }, { isSignIn: true })
  .get('/balance-sheet', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })

    // #1452: a date is the org's day, in its zone; none, the end of the org's today (an entry of today is 00:00 UTC
    // of it, after "now" from 00:00 Sofia time to 00:00 UTC).
    const zone = await orgTimeZone(orgId)
    const asOf = reportDayEnd(query.asOf, zone)
    if (asOf === null) return status(422, { message: `Invalid date: ${query.asOf}` })

    return getBalanceSheet(orgId, asOf ?? yearSoFar(zone).end)
  }, { isSignIn: true })
