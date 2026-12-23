import { balanceProblem, baseTotals, differenceOf, settleRounding } from 'services/biz/journal-balance'
import { roundMoney } from 'config/pos-totals'
import { Elysia, t } from 'elysia'
import { AppAuthService } from '../auth/app-auth.service.js'
import { getRepos } from 'services/context'
import {
  closedPeriodReason, deleteDraftEntry, ensureFiscalPeriod, EntryUnbalancedError, JournalEntryRefusedError, OriginalHeldError, PeriodClosedError, postJournalEntry,
  ReversalBeforeOriginalError, ReversalFollowsOriginalError, ReversalStandsError, reversedIdOf, settlingLineIn, voidJournalEntry,
} from 'services/biz/accounting.service'
import { nextJournalEntryNumber } from 'services/biz/journal-number'
import { dateLeavesNumberYear } from 'services/biz/number-year-lock'
import { createAuditEntry, diffChanges } from 'services/biz/audit-log.service'
import { listJournalEntries, withHeaderReferences } from 'services/biz/journal-header.service'
import { heldEntries, openPostings, retryPosting } from 'services/biz/postings/posting.service'
import { Invoice, POSSession, StockMovement } from 'db/models'
import {
  BOOKS_SOURCE_MODULE, JOURNAL_HEADER_FIELDS, headerProblems, headerUpdateOf, isAsBooked, mergedHeader,
  type HeaderProblem, type JournalHeaderInput,
} from 'config/journal-header'

interface LineInput {
  debit: number
  credit: number
  currency?: string
  exchangeRate?: number
  baseDebit?: number
  baseCredit?: number
}

/**
 * A line as it is stored. Every statement and balance reads the base amounts, and the entry form
 * sends only `debit` and `credit`: left to the model's default of 0, an entry typed by hand reached
 * no statement at all.
 */
function storedLine<L extends LineInput>(line: L) {
  const exchangeRate = line.exchangeRate ?? 1
  return {
    ...line,
    currency: line.currency || 'EUR',
    exchangeRate,
    baseDebit: line.baseDebit ?? Math.round(line.debit * exchangeRate * 100) / 100,
    baseCredit: line.baseCredit ?? Math.round(line.credit * exchangeRate * 100) / 100,
  }
}

/**
 * #1535: a body's lines as they are stored, with the totals they add up to, or why they are refused. The totals are read
 * from the lines, never from the body: totals that agreed over lines that did not let an entry through unbalanced. What
 * converting line by line leaves in the base currency goes onto the largest line that is not the counterparty's or the VAT's.
 */
async function storedLines<L extends LineInput>(orgId: string, lines: L[]) {
  const converted = lines.map(storedLine)
  const stored = settleRounding(converted, { onto: differenceOf(converted).base ? await settlingLineIn(orgId, converted) : undefined })
  const problem = balanceProblem(stored)
  if (problem) return { problem }
  const oneCurrency = new Set(stored.map(l => l.currency)).size <= 1
  const base = baseTotals(stored)
  return {
    lines: stored,
    totalDebit: oneCurrency ? roundMoney(stored.reduce((sum, l) => sum + l.debit, 0)) : base.totalDebit,
    totalCredit: oneCurrency ? roundMoney(stored.reduce((sum, l) => sum + l.credit, 0)) : base.totalCredit,
  }
}

const unbalanced = (problem: string) => ({ code: 'entry_unbalanced', message: `Total debit must equal total credit. ${problem}` })

// ── FR-25a §3.6: the document header ──────────────────────────────────────────────────────────────

/** A header field a person may clear: `null` removes it. */
const text = (maxLength: number) => t.Optional(t.Union([t.String({ maxLength }), t.Null()]))
const amount = t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()]))
const day = t.Optional(t.Union([t.String({ maxLength: 40 }), t.Null()]))

/** What an entry made in LGR may say of its document. `docOptions` and `source` are the books import's alone. */
const headerBody = {
  docType: text(20),
  docNumber: text(40),
  docDate: day,
  registerDocType: text(2),
  reasonRef: text(200),
  paymentCode: text(2),
  paidAmount: amount,
  paidCash: amount,
  bankOperation: text(100),
  vatKind: text(20),
  vatRate: t.Optional(t.Union([t.Number(), t.Null()])),
  vatRule: text(200),
  vatExemptionReason: text(300),
  taxEventDate: day,
  reportingMonth: text(6),
  protocolType: text(20),
  customsRef: text(40),
  links: t.Optional(t.Union([
    t.Array(t.Object({
      docType: t.String({ minLength: 1, maxLength: 20 }),
      docNumber: t.String({ minLength: 1, maxLength: 40 }),
      date: t.Optional(t.Union([t.String({ maxLength: 40 }), t.Null()])),
      amount: t.Optional(t.Union([t.Number(), t.Null()])),
      amountFx: t.Optional(t.Union([t.Number(), t.Null()])),
    }), { maxItems: 100 }),
    t.Null(),
  ])),
}

/** The body without its header, and the header alone. */
function splitHeader<B extends Record<string, unknown>>(body: B) {
  const rest: Record<string, unknown> = { ...body }
  const header: Record<string, unknown> = {}
  for (const field of JOURNAL_HEADER_FIELDS) {
    if (field in rest) {
      header[field] = rest[field]
      delete rest[field]
    }
  }
  return { rest, header: header as JournalHeaderInput }
}

const AS_BOOKED = {
  code: 'journal_entry_as_booked',
  message: 'This entry is as booked in the accountant\'s program: the books import wrote it, and it is changed there, not here.',
} as const

function headerRefusal(problems: HeaderProblem[]) {
  return {
    code: 'journal_header_invalid',
    message: `The document header is not valid: ${problems.map(p => `${p.field} (${p.code})`).join(', ')}`,
    problems,
  }
}

/** The documents owed postings are for, as the list names them: an invoice's number and kind, a movement's or a session's number. */
async function postingDocuments(orgId: string, rows: { invoiceId?: string; movementId?: string; sessionId?: string }[]) {
  const ids = (key: 'invoiceId' | 'movementId' | 'sessionId') => [...new Set(rows.map(r => r[key]).filter((v): v is string => !!v))]
  const [invoices, movements, sessions] = await Promise.all([
    ids('invoiceId').length ? Invoice.find({ orgId, _id: { $in: ids('invoiceId') } }, { invoiceNumber: 1, type: 1, direction: 1 }).lean().exec() : [],
    ids('movementId').length ? StockMovement.find({ orgId, _id: { $in: ids('movementId') } }, { movementNumber: 1 }).lean().exec() : [],
    ids('sessionId').length ? POSSession.find({ orgId, _id: { $in: ids('sessionId') } }, { sessionNumber: 1 }).lean().exec() : [],
  ])
  return {
    invoice: new Map(invoices.map(i => [String(i._id), { number: i.invoiceNumber, type: i.type, direction: i.direction }])),
    movement: new Map(movements.map(m => [String(m._id), m.movementNumber])),
    session: new Map(sessions.map(s => [String(s._id), s.sessionNumber])),
  }
}

export const journalController = new Elysia({ prefix: '/org/:orgId/accounting/journal' })
  .use(AppAuthService)
  .get('/', async ({ params: { orgId }, query, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    // FR-25a: the entries without their lines, and the header's filters (`journal-header.service.ts`).
    const result = await listJournalEntries(orgId, query)
    return { journalEntries: result.items, ...result }
  }, { isSignIn: true })
  /**
   * FR-29.17 (D-5): the journal entries this organization's documents still owe, queued or failed after every retry,
   * with the document each is for. The banner and the list on the journal entries page. #1459: and the automatic
   * postings held as drafts (`held`, `heldFor` by reason, `heldEntries`), each with why.
   */
  .get('/postings', async ({ params: { orgId }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const [open, held] = await Promise.all([openPostings(orgId), heldEntries(orgId)])
    const docs = await postingDocuments(orgId, open.postings)
    return {
      owed: open.owed,
      failed: open.failed,
      held: held.held,
      heldFor: held.byReason,
      heldEntries: held.entries,
      postings: open.postings.map(p => ({
        ...p,
        document: p.invoiceId
          ? { kind: 'invoice', id: p.invoiceId, ...docs.invoice.get(p.invoiceId) }
          : p.movementId
            ? { kind: 'movement', id: p.movementId, number: docs.movement.get(p.movementId) }
            : p.sessionId
              ? { kind: 'pos_session', id: p.sessionId, number: docs.session.get(p.sessionId) }
              : undefined,
      })),
    }
  }, { isSignIn: true })
  /** FR-29.17: "try again" on an owed or failed posting, at once. It makes the entry the event would have made. */
  .post('/postings/:id/retry', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const outcome = /^[0-9a-f]{24}$/i.test(id) ? await retryPosting(orgId, id) : null
    if (!outcome) return status(404, { code: 'posting_not_found', message: 'Posting not found' })
    createAuditEntry({ orgId, userId: user.id, action: 'retry', module: 'accounting', entityType: 'posting', entityId: id, entityName: outcome })
    return { outcome }
  }, { isSignIn: true })
  .post(
    '/',
    async ({ params: { orgId }, body: fullBody, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      // FR-25a: an entry made here is LGR's own, so its header is the person's to state, by the same rules as an edit.
      const { rest, header } = splitHeader(fullBody)
      const body = rest as typeof fullBody
      const headerUpdate = headerUpdateOf(header)
      const problems = headerProblems(mergedHeader({}, headerUpdate))
      if (problems.length) return status(422, headerRefusal(problems))

      const read = await storedLines(orgId, body.lines)
      if (read.problem !== undefined) return status(400, unbalanced(read.problem))
      const { lines, totalDebit, totalCredit } = read

      // The fiscal period of its day in the org's zone — creates FY + periods if needed. #1459: a draft may be made in a
      // closed period: it moves nothing and no report reads it, and the accountant prepares a correction before
      // reopening. Posting it is what a closed period refuses (`postJournalEntry`).
      // ⚠ #1465: always its day's, as `PUT` moves it: a body no longer names it. A period named so was stored while the
      // close check read the day, and the list, filtering by the stored one, showed the entry in another month.
      const fiscalPeriodId = await ensureFiscalPeriod(orgId, new Date(body.date))

      // None given: the org's next from the `JE` counter the postings draw from too, of the entry date's year in
      // the org's zone (#1402). The latest of the clock's year + 1 it took before collided with them.
      const entryNumber = body.entryNumber || await nextJournalEntryNumber(orgId, body.date)

      const entry = await r.journalEntries.create({
        ...body,
        ...headerUpdate.set,
        lines,
        entryNumber,
        fiscalPeriodId,
        totalDebit,
        totalCredit,
        orgId,
        status: 'draft',
        createdBy: user.id,
      } as any)

      createAuditEntry({ orgId, userId: user.id, action: 'create', module: 'accounting', entityType: 'journal_entry', entityId: entry.id, entityName: entry.entryNumber })

      return { journalEntry: entry }
    },
    {
      isSignIn: true,
      body: t.Object({
        entryNumber: t.Optional(t.String()),
        date: t.String(),
        description: t.String({ minLength: 1 }),
        reference: t.Optional(t.String()),
        type: t.Optional(t.Union([
          t.Literal('standard'),
          t.Literal('adjusting'),
          t.Literal('closing'),
          t.Literal('reversing'),
          t.Literal('opening'),
        ])),
        lines: t.Array(t.Object({
          accountId: t.String(),
          description: t.Optional(t.String()),
          debit: t.Number({ minimum: 0 }),
          credit: t.Number({ minimum: 0 }),
          currency: t.Optional(t.String()),
          exchangeRate: t.Optional(t.Number()),
          baseDebit: t.Optional(t.Number()),
          baseCredit: t.Optional(t.Number()),
          contactId: t.Optional(t.String()),
          tags: t.Optional(t.Array(t.String())),
        })),
        totalDebit: t.Optional(t.Number()),
        totalCredit: t.Optional(t.Number()),
        ...headerBody,
      }),
    },
  )
  .get('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const entry = await r.journalEntries.findOne({ id, orgId } as any)
    if (!entry) return status(404, { message: 'Journal entry not found' })

    // Manual batch lookup for account details on lines
    const accountIds = [...new Set((entry as any).lines?.map((l: any) => l.accountId).filter(Boolean) || [])]
    if (accountIds.length > 0) {
      const accounts = await r.accounts.findMany({ orgId, id: { $in: accountIds } } as any)
      const accountMap = new Map(accounts.map(a => [String(a.id), a]))
      ;(entry as any).lines = (entry as any).lines.map((l: any) => {
        const acc = accountMap.get(String(l.accountId))
        return {
          ...l,
          account: acc ? { code: (acc as any).code, name: (acc as any).name } : undefined,
        }
      })
    }

    // FR-25a: each link with the entry it names, and the partner the links are matched by.
    return { journalEntry: await withHeaderReferences(orgId, entry as any) }
  }, { isSignIn: true })
  .put(
    '/:id',
    async ({ params: { orgId, id }, body: fullBody, user, status }) => {
      if (!user) return status(401, { message: 'Unauthorized' })
      const r = getRepos()

      const existing = await r.journalEntries.findOne({ id, orgId } as any)
      if (!existing) return status(404, { message: 'Journal entry not found' })
      // FR-25a: what the books import wrote is as booked, for everyone and whatever the body holds.
      if (isAsBooked(existing)) return status(422, AS_BOOKED)
      if ((existing as any).status !== 'draft') return status(400, { message: 'Can only edit draft entries' })
      // #1406: its date stays in its number's year (`number-year-lock.ts`). A draft entry holds its `JE` number from the
      // moment it is made and keeps it when posted, so a draft is held; a posted entry is not edited at all (above).
      const leaves = await dateLeavesNumberYear(orgId, existing.entryNumber, (existing as { date?: unknown }).date, fullBody.date)
      if (leaves) return status(422, leaves)
      // #1467 mend: a reversal's lines are its original's, swapped (`createReversalEntry`): edited, it would undo what
      // the original never booked. Its date may move (the post checks it is on or after its original's day).
      // The web form sends every line back with any edit: lines and totals equal to the stored ones are no edit, and
      // are dropped, so a date-only save from the form goes through (review 2 of #1468).
      const reversed = reversedIdOf(existing)
      if (reversed && sameLinesAndTotals(existing, fullBody)) {
        delete (fullBody as { lines?: unknown }).lines
        delete (fullBody as { totalDebit?: unknown }).totalDebit
        delete (fullBody as { totalCredit?: unknown }).totalCredit
      }
      if (reversed && (fullBody.lines !== undefined || fullBody.totalDebit !== undefined || fullBody.totalCredit !== undefined)) {
        const original = await r.journalEntries.findByIdInOrg(reversed, orgId)
        return status(409, {
          code: 'reversal_lines',
          message: `This entry reverses ${original?.entryNumber ?? 'another entry'}: its lines are that entry's, swapped, and are not edited. Its date may be.`,
        })
      }

      const { rest, header } = splitHeader(fullBody)
      const body = rest as typeof fullBody
      const headerUpdate = headerUpdateOf(header)
      const problems = headerProblems(mergedHeader(existing as any, headerUpdate))
      if (problems.length) return status(422, headerRefusal(problems))

      // New lines bring new totals, and totals alone change nothing: they are what the stored lines add up to.
      const read = body.lines ? await storedLines(orgId, body.lines) : undefined
      if (read?.problem !== undefined) return status(400, unbalanced(read.problem))
      const { totalDebit: _debit, totalCredit: _credit, ...fields } = body

      // #1459: a draft whose date moves goes to the new day's period, as one made on that day would.
      const fiscalPeriodId = body.date ? await ensureFiscalPeriod(orgId, new Date(body.date)) : undefined

      // #1535: an automatic entry held because it did not balance is held for that no more once its lines add up: it leaves
      // the banner, a draft to post. In a closed period it waits on, for that reason.
      const hold = (existing as { heldBack?: { code?: string; at?: Date } }).heldBack
      const balances = hold?.code === 'unbalanced' && !!read
      const closed = balances ? await closedPeriodReason(orgId, body.date ?? existing.date) : null

      // The draft, LGR's own, at the moment of the write: a post or an import between the checks and here changes nothing.
      const updated = await r.journalEntries.updateInOrg(id, orgId, {
        ...fields,
        ...headerUpdate.set,
        ...(fiscalPeriodId ? { fiscalPeriodId } : {}),
        ...(read ? { lines: read.lines, totalDebit: read.totalDebit, totalCredit: read.totalCredit } : {}),
        ...(closed ? { heldBack: { code: 'period_closed', reason: closed, at: hold?.at ?? new Date() } } : {}),
      } as any, { status: 'draft', sourceModule: { $ne: BOOKS_SOURCE_MODULE } }, { unset: [...(headerUpdate.unset ?? []), ...(balances && !closed ? ['heldBack'] : [])] })
      if (!updated) return status(409, { message: 'The entry changed meanwhile: it is no longer a draft of LGR\'s own.' })

      createAuditEntry({ orgId, userId: user.id, action: 'update', module: 'accounting', entityType: 'journal_entry', entityId: id, entityName: existing.entryNumber, changes: diffChanges(existing as any, updated as any) })

      return { journalEntry: updated }
    },
    {
      isSignIn: true,
      body: t.Object({
        date: t.Optional(t.String()),
        description: t.Optional(t.String()),
        reference: t.Optional(t.String()),
        lines: t.Optional(t.Array(t.Object({
          accountId: t.String(),
          description: t.Optional(t.String()),
          debit: t.Number({ minimum: 0 }),
          credit: t.Number({ minimum: 0 }),
          currency: t.Optional(t.String()),
          exchangeRate: t.Optional(t.Number()),
          baseDebit: t.Optional(t.Number()),
          baseCredit: t.Optional(t.Number()),
          contactId: t.Optional(t.String()),
          tags: t.Optional(t.Array(t.String())),
        }))),
        totalDebit: t.Optional(t.Number()),
        totalCredit: t.Optional(t.Number()),
        ...headerBody,
      }),
    },
  )
  .delete('/:id', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const entry = await r.journalEntries.findOne({ id, orgId } as any)
    if (!entry) return status(404, { message: 'Journal entry not found' })
    if ((entry as any).status !== 'draft') return status(400, { message: 'Can only delete draft entries' })

    // #1465: a reversal held for it (`original_held`) goes with it, in one transaction: it waited for a post that never comes.
    // #1467: and a held reversal itself is not deleted while its original stands: it is posted after it, or goes with it.
    try {
      if (!(await deleteDraftEntry(orgId, id))) return status(400, { message: 'Can only delete draft entries' })
    } catch (err) {
      if (err instanceof ReversalFollowsOriginalError || err instanceof ReversalStandsError) return status(409, { code: err.code, message: err.message })
      throw err
    }

    createAuditEntry({ orgId, userId: user.id, action: 'delete', module: 'accounting', entityType: 'journal_entry', entityId: id, entityName: entry.entryNumber })

    return { message: 'Journal entry deleted' }
  }, { isSignIn: true })
  .post('/:id/post', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const entry = await r.journalEntries.findOne({ id, orgId } as any)
    if (!entry) return status(404, { message: 'Journal entry not found' })
    if ((entry as any).status !== 'draft') return status(400, { message: 'Entry is not in draft status' })

    let updated
    try {
      updated = await postJournalEntry(id, user.id)
    } catch (err) {
      // #1459: a closed or locked period or year is no bad request: the entry is fine, the books are closed. Nor is a
      // reversal whose original is held: it is posted after it.
      if (err instanceof PeriodClosedError || err instanceof OriginalHeldError || err instanceof ReversalBeforeOriginalError) {
        return status(409, { code: err.code, message: err.message })
      }
      if (err instanceof JournalEntryRefusedError) return status(400, { ...(err instanceof EntryUnbalancedError ? { code: err.code } : {}), message: err.message })
      throw err
    }

    createAuditEntry({ orgId, userId: user.id, action: 'post', module: 'accounting', entityType: 'journal_entry', entityId: id, entityName: entry.entryNumber })

    return { journalEntry: updated }
  }, { isSignIn: true })
  .post('/:id/void', async ({ params: { orgId, id }, user, status }) => {
    if (!user) return status(401, { message: 'Unauthorized' })
    const r = getRepos()

    const entry = await r.journalEntries.findOne({ id, orgId } as any)
    if (!entry) return status(404, { message: 'Journal entry not found' })
    // FR-25a: voiding an imported entry would change the books the accountant filed, and the next import would not know.
    if (isAsBooked(entry)) return status(422, AS_BOOKED)
    if ((entry as any).status !== 'posted') return status(400, { message: 'Can only void posted entries' })

    let updated
    const taken: NonNullable<Parameters<typeof voidJournalEntry>[2]> = []
    try {
      updated = await voidJournalEntry(id, undefined, taken)
    } catch (err) {
      // #1459: voiding takes the entry out of books someone closed (its own, or a posted reversal's that goes with it).
      // #1467: a reversal is not voided on its own while its original is posted: the original's void takes it.
      if (err instanceof PeriodClosedError || err instanceof ReversalFollowsOriginalError) return status(409, { code: err.code, message: err.message })
      if (err instanceof JournalEntryRefusedError) return status(400, { message: err.message })
      throw err
    }

    createAuditEntry({ orgId, userId: user.id, action: 'void', module: 'accounting', entityType: 'journal_entry', entityId: id, entityName: entry.entryNumber })
    // #1467 mend: the posted reversals voided with it, each its own entry in the trail.
    for (const reversal of taken) {
      createAuditEntry({ orgId, userId: user.id, action: 'void', module: 'accounting', entityType: 'journal_entry', entityId: reversal.id, entityName: reversal.entryNumber, correlationId: id })
    }

    return { journalEntry: updated }
  }, { isSignIn: true })

/** Whether a body's lines and totals, where it sends them, are the entry's own: same accounts, debits and credits,
 * in the same order, to the cent. A line's other fields (its description) are not compared: they are not stored. */
function sameLinesAndTotals(
  existing: { lines?: Array<{ accountId?: unknown; debit?: number; credit?: number }>; totalDebit?: number; totalCredit?: number },
  body: { lines?: Array<{ accountId?: unknown; debit?: number; credit?: number }>; totalDebit?: number; totalCredit?: number },
): boolean {
  const cents = (a?: number, b?: number) => Math.abs((a || 0) - (b || 0)) < 0.005
  if (body.totalDebit !== undefined && !cents(body.totalDebit, existing.totalDebit)) return false
  if (body.totalCredit !== undefined && !cents(body.totalCredit, existing.totalCredit)) return false
  if (body.lines === undefined) return true
  const held = existing.lines ?? []
  if (body.lines.length !== held.length) return false
  return body.lines.every((l, i) =>
    String(l.accountId) === String(held[i]?.accountId) && cents(l.debit, held[i]?.debit) && cents(l.credit, held[i]?.credit))
}
