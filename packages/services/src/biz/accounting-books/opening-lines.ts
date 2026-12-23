/** The lines of a books import: one of an operation or a balance, and the opening's (`import.service.ts`, §5.3). */
import { mongoose } from 'db/connection'
import type { IJournalEntryLine } from 'db/models'
import { baseAmount, exchangeRateOf } from './registry.js'
import { sha256 } from './journal-plan.js'
import type { LedgerCurrency, OpeningAnalyticLine, OpeningBody } from './import.types.js'
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v))

export interface StoredAnalytic {
  id: mongoose.Types.ObjectId
  contactId?: string
  unit?: string
}

export type AnalyticMap = Map<string, StoredAnalytic>

export interface LineContext {
  currency: LedgerCurrency
  branchOrgId: mongoose.Types.ObjectId
  analytics: AnalyticMap
}

export function lineOn(ctx: LineContext, side: 'debit' | 'credit', accountId: mongoose.Types.ObjectId, amount: number, path?: string): IJournalEntryLine {
  const analytic = path ? ctx.analytics.get(path) : undefined
  const base = baseAmount(amount, ctx.currency)
  return {
    accountId: accountId as any,
    side,
    debit: side === 'debit' ? amount : 0,
    credit: side === 'credit' ? amount : 0,
    currency: ctx.currency,
    exchangeRate: exchangeRateOf(ctx.currency),
    baseDebit: side === 'debit' ? base : 0,
    baseCredit: side === 'credit' ? base : 0,
    branchOrgId: ctx.branchOrgId as any,
    ...(analytic ? { analyticId: analytic.id as any } : {}),
    ...(analytic?.contactId ? { contactId: oid(analytic.contactId) as any } : {}),
  }
}

export const signedOpening = (l: { debit: number; credit: number }) => l.debit - l.credit

/**
 * One entry a year, with a line per account and analytic.
 *
 * ⚠ PlusMinus's analytic balances have no account (they are per root), so the caller says which
 * account each row is on. A row may hold more than that account: КЛИЕНТИ is on 411 and 412 at once.
 * So the analytic lines are what they are, and what they leave of an account's balance goes on the
 * account with no analytic: the account's balance, and each analytic's, are both the file's.
 */
export function openingLines(body: OpeningBody, accounts: Map<string, mongoose.Types.ObjectId>, ctx: LineContext) {
  const lines: IJournalEntryLine[] = []
  const analyticNet = new Map<string, number>()

  for (const row of body.analytics ?? []) {
    analyticNet.set(row.code, (analyticNet.get(row.code) ?? 0) + signedOpening(row))
    lines.push(openingLine(row, accounts, ctx))
  }

  const accountsWithRemainder: string[] = []
  const balance = new Map(body.accounts.map(a => [a.code, signedOpening(a)]))
  for (const code of new Set([...balance.keys(), ...analyticNet.keys()])) {
    const hadAnalytics = analyticNet.has(code)
    const rest = (balance.get(code) ?? 0) - (analyticNet.get(code) ?? 0)
    if (Math.abs(rest) < 0.005) continue
    if (hadAnalytics) accountsWithRemainder.push(code)
    lines.push(lineOn(ctx, rest > 0 ? 'debit' : 'credit', accounts.get(code)!, Math.abs(rest)))
  }
  return { lines, accountsWithRemainder: accountsWithRemainder.sort() }
}

export function openingLine(row: OpeningAnalyticLine, accounts: Map<string, mongoose.Types.ObjectId>, ctx: LineContext): IJournalEntryLine {
  // Sided by the net, as every row of the file is: an analytic's balance sits on one side.
  const net = signedOpening(row)
  const side = net < 0 ? 'credit' : 'debit'
  const line = lineOn(ctx, side, accounts.get(row.code)!, Math.abs(net), row.path)
  if (row.quantity) {
    // A quantity is added on the debit and taken on the credit: the sign keeps goods on hand on hand.
    line.quantity = side === 'credit' ? -row.quantity : row.quantity
    const unit = ctx.analytics.get(row.path)?.unit
    if (unit) line.unit = unit
  }
  return line
}

/** Every balance of the file is to the cent, so its two sides can be a cent apart. */
export const OPENING_BOUND = 0.01

export const openingHash = (lines: readonly IJournalEntryLine[]) =>
  sha256(JSON.stringify(lines.map(l => [String(l.accountId), l.side, l.debit, l.credit, String(l.analyticId ?? ''), String(l.contactId ?? ''), l.quantity])))
