import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { createTestOrg } from '../helpers/factories'
import { mongoose } from 'db/connection'
import { issueDateIsADay } from 'migrations/migrations/0032-issue-date-is-a-day'

/**
 * 0032 — a document's issueDate is its day (#1355). An invoice or a supplier order a server path stamped with the
 * moment takes the day it fell on in its org's time zone, as 00:00 UTC. A till document keeps its moment, a day stays
 * as it is, an org outside the node's `orgFilter` is left alone, and a second run is a no-op.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

beforeAll(async () => { await setupTestDB() }, 60_000)
afterAll(async () => { await teardownTestDB() }, 60_000)
afterEach(async () => { await clearCollections() })

const db = () => mongoose.connection.db!
const ctx = (orgFilter: Record<string, unknown> = {}, log: (m: string) => void = () => {}) => ({ db: db(), log, orgFilter })
const dateOf = async (coll: string, id: unknown) => ((await db().collection(coll).findOne({ _id: id as any })) as any).issueDate.toISOString()

async function seed() {
  const sofia = await createTestOrg()
  const utc = await createTestOrg()
  await db().collection('orgs').updateOne({ _id: sofia._id as any }, { $set: { 'settings.timezone': 'Europe/Sofia' } })
  await db().collection('orgs').updateOne({ _id: utc._id as any }, { $set: { 'settings.timezone': 'UTC' } })
  let n = 0
  const invoice = async (orgId: unknown, issueDate: string, type = 'invoice') => (await db().collection('invoices').insertOne({
    orgId, type, direction: 'outgoing', status: 'sent', invoiceNumber: `INV-${++n}`, issueDate: new Date(issueDate), lines: [],
  })).insertedId
  const order = async (orgId: unknown, issueDate: string) => (await db().collection('orders').insertOne({
    orgId, orderNumber: `ORD-${++n}`, status: 'draft', issueDate: new Date(issueDate),
  })).insertedId
  return {
    sofia, utc,
    // INV-2000130766: converted from a proforma at 13:47 UTC on 15.12.
    converted: await invoice(sofia._id, '2026-12-15T13:47:03.945Z'),
    // 00:30 in Sofia on the 16th is 22:30 UTC on the 15th: the day is the 16th.
    lateNight: await invoice(sofia._id, '2026-12-15T22:30:00.000Z'),
    // A seeded document at Sofia midnight.
    seeded: await invoice(sofia._id, '2024-12-31T23:00:00.000Z'),
    aDay: await invoice(sofia._id, '2026-12-15T00:00:00.000Z'),
    tillSale: await invoice(sofia._id, '2026-12-15T13:47:03.945Z', 'cash_sale'),
    receipt: await invoice(sofia._id, '2026-12-15T13:47:03.945Z', 'payment_receipt'),
    supplierOrder: await order(sofia._id, '2026-12-15T22:30:00.000Z'),
    inUtc: await invoice(utc._id, '2026-12-15T22:30:00.000Z'),
  }
}

describe('0032-issue-date-is-a-day', () => {
  it("a stamped moment becomes its day in the org's zone; a till document and a day stay", async () => {
    const s = await seed()
    const logged: string[] = []

    const preview = await issueDateIsADay.preview!(ctx())
    expect(preview.join('\n')).toContain('INV-1: 2026-12-15T13:47:03.945Z → 2026-12-15')
    await issueDateIsADay.up(ctx({}, m => logged.push(m)))

    expect(await dateOf('invoices', s.converted)).toBe('2026-12-15T00:00:00.000Z')
    expect(await dateOf('invoices', s.lateNight)).toBe('2026-12-16T00:00:00.000Z')
    expect(await dateOf('invoices', s.seeded)).toBe('2025-01-01T00:00:00.000Z')
    expect(await dateOf('invoices', s.aDay)).toBe('2026-12-15T00:00:00.000Z')
    expect(await dateOf('invoices', s.tillSale)).toBe('2026-12-15T13:47:03.945Z')
    expect(await dateOf('invoices', s.receipt)).toBe('2026-12-15T13:47:03.945Z')
    expect(await dateOf('orders', s.supplierOrder)).toBe('2026-12-16T00:00:00.000Z')
    expect(await dateOf('invoices', s.inUtc)).toBe('2026-12-15T00:00:00.000Z')
    expect(logged.at(-1)).toBe('issue dates that became their day: 5 of 5')

    // A second run finds nothing.
    expect(await issueDateIsADay.preview!(ctx())).toEqual(['nothing to change'])
    const again: string[] = []
    await issueDateIsADay.up(ctx({}, m => again.push(m)))
    expect(again).toEqual(['issue dates that became their day: 0 of 0'])
  })

  it("an org outside the node's orgFilter is left alone", async () => {
    const s = await seed()
    await issueDateIsADay.up(ctx({ orgId: s.utc._id }))
    expect(await dateOf('invoices', s.inUtc)).toBe('2026-12-15T00:00:00.000Z')
    expect(await dateOf('invoices', s.converted)).toBe('2026-12-15T13:47:03.945Z')
  })
})
