import { Elysia } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { JournalEntry, POSTED_BOOKS } from 'db/models'
import { reportDayEnd, reportDayStart, yearSoFar } from 'services/utils/report-day'
import { orgTimeZone } from 'services/biz/org-day'

/**
 * Journal Analysis endpoint — server-side aggregation for pivot tables.
 * Groups journal entry lines by account + month, returns pre-aggregated data.
 */
export const journalAnalysisController = new Elysia({ prefix: '/org/:orgId/accounting/reports' })
  .use(AppAuthService)
  .get('/journal-analysis', async ({ params: { orgId }, query, status }) => {
    // #1452: a date is the org's day, in its zone, and the default the org's year so far.
    const zone = await orgTimeZone(orgId)
    const from = reportDayStart(query.dateFrom, zone)
    const to = reportDayEnd(query.dateTo, zone)
    if (from === null || to === null) return status(422, { message: `Invalid date: ${from === null ? query.dateFrom : query.dateTo}` })
    const year = yearSoFar(zone)

    const data = await JournalEntry.aggregate([
      {
        $match: {
          // ⚠ Cast by hand: an aggregation is not cast against the schema, so as a string this
          // matches nothing and the report comes back empty for everyone.
          orgId: new JournalEntry.base.Types.ObjectId(orgId),
          date: { $gte: from ?? year.start, $lte: to ?? year.end },
          status: { $in: ['posted', 'draft'] },
          ledger: POSTED_BOOKS.ledger,
        },
      },
      { $unwind: '$lines' },
      {
        $group: {
          _id: {
            accountId: '$lines.accountId',
            // The org's month (#1452): an entry of 00:20 on 1 January in Sofia is 22:20 UTC on the 31st.
            month: { $dateToString: { format: '%Y-%m', date: '$date', timezone: zone } },
          },
          totalDebit: { $sum: '$lines.baseDebit' },
          totalCredit: { $sum: '$lines.baseCredit' },
          count: { $sum: 1 },
        },
      },
      {
        $lookup: {
          from: 'accounts',
          localField: '_id.accountId',
          foreignField: '_id',
          as: 'account',
        },
      },
      { $unwind: { path: '$account', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          accountId: '$_id.accountId',
          accountCode: '$account.code',
          accountName: '$account.name',
          accountType: '$account.type',
          month: '$_id.month',
          totalDebit: { $round: ['$totalDebit', 2] },
          totalCredit: { $round: ['$totalCredit', 2] },
          balance: { $round: [{ $subtract: ['$totalDebit', '$totalCredit'] }, 2] },
          count: 1,
        },
      },
      { $sort: { accountCode: 1, month: 1 } },
    ]).exec()

    return { data }
  }, { isSignIn: true })
