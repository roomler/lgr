import { describe, it, expect } from 'bun:test'
import { draftParts, draftsFirstWindow, firstDraftsFirst, readDraftsFirst, type PartReader } from 'services/biz/drafts-first'

/**
 * #1296 (owner, 2026-12-15): a list under its number sort puts its drafts first, then the rest, each part by the number.
 * A page is read in two parts (`services/biz/drafts-first`): what each part's filter is, where a page falls across the
 * last draft, and that every page together lists each row once, in that order. The reads themselves are proved on the
 * database by `integration/list-plans.flow.test.ts` and the lists' own flows.
 */

describe('draftParts: a list\'s filter in its two parts', () => {
  const base = { orgId: 'o1', direction: 'outgoing' }

  it('no status asked: the drafts, and every other status', () => {
    expect(draftParts(base)).toEqual({
      drafts: { ...base, status: 'draft' },
      rest: { ...base, status: { $ne: 'draft' } },
    })
  })

  it('a status filter without the draft keeps no draft: the rest is the filter as it was, the same query', () => {
    const filter = { ...base, status: { $in: ['sent', 'paid'] } }
    const parts = draftParts(filter)
    expect(parts.drafts).toBeNull()
    expect(parts.rest).toBe(filter)
    expect(draftParts({ ...base, status: 'sent' })).toEqual({ drafts: null, rest: { ...base, status: 'sent' } })
  })

  it('the drafts alone: one part', () => {
    expect(draftParts({ ...base, status: 'draft' })).toEqual({ drafts: { ...base, status: 'draft' }, rest: null })
    expect(draftParts({ ...base, status: { $in: ['draft'] } })).toEqual({ drafts: { ...base, status: 'draft' }, rest: null })
  })

  it('the drafts among other statuses: split where the draft is', () => {
    expect(draftParts({ ...base, status: { $in: ['draft', 'sent'] } })).toEqual({ drafts: { ...base, status: 'draft' }, rest: { ...base, status: 'sent' } })
    expect(draftParts({ ...base, status: { $in: ['sent', 'draft', 'paid'] } }))
      .toEqual({ drafts: { ...base, status: 'draft' }, rest: { ...base, status: { $in: ['sent', 'paid'] } } })
  })

  it('a search and the other conditions stay in both parts', () => {
    const filter = { ...base, $or: [{ invoiceNumber: /42/ }, { contactId: { $in: ['c1'] } }], $and: [{ type: { $nin: ['payment_receipt'] } }] }
    const parts = draftParts(filter)
    expect(parts.drafts).toEqual({ ...filter, status: 'draft' })
    expect(parts.rest).toEqual({ ...filter, status: { $ne: 'draft' } })
  })

  it('a condition on the status of another shape stays as it is, and each part adds its own beside it', () => {
    const filter = { ...base, status: { $nin: ['voided'] }, $and: [{ tags: 'x' }] }
    expect(draftParts(filter)).toEqual({
      drafts: { ...filter, $and: [{ tags: 'x' }, { status: 'draft' }] },
      rest: { ...filter, $and: [{ tags: 'x' }, { status: { $ne: 'draft' } }] },
    })
  })
})

describe('draftsFirstWindow: where a page falls across the last draft', () => {
  it('a page before the last draft takes drafts only', () => {
    expect(draftsFirstWindow(0, 10, 25)).toEqual({ drafts: { skip: 0, limit: 10 }, rest: { skip: 0, limit: 0 } })
    expect(draftsFirstWindow(10, 10, 25)).toEqual({ drafts: { skip: 10, limit: 10 }, rest: { skip: 0, limit: 0 } })
  })

  it('the page the last draft is on takes the last drafts, then the first of the rest', () => {
    expect(draftsFirstWindow(20, 10, 25)).toEqual({ drafts: { skip: 20, limit: 5 }, rest: { skip: 0, limit: 5 } })
    expect(draftsFirstWindow(0, 10, 3)).toEqual({ drafts: { skip: 0, limit: 3 }, rest: { skip: 0, limit: 7 } })
  })

  it('a page that ends exactly at the last draft, and the one after it', () => {
    expect(draftsFirstWindow(10, 10, 20)).toEqual({ drafts: { skip: 10, limit: 10 }, rest: { skip: 0, limit: 0 } })
    expect(draftsFirstWindow(20, 10, 20)).toEqual({ drafts: { skip: 20, limit: 0 }, rest: { skip: 0, limit: 10 } })
  })

  it('a page past the drafts takes the rest from where the drafts left it', () => {
    expect(draftsFirstWindow(30, 10, 25)).toEqual({ drafts: { skip: 25, limit: 0 }, rest: { skip: 5, limit: 10 } })
    expect(draftsFirstWindow(30, 10, 0)).toEqual({ drafts: { skip: 0, limit: 0 }, rest: { skip: 30, limit: 10 } })
  })
})

/** Rows in memory, read as a database would: the filter's rows by the number, in the order asked, from `skip`. */
interface Row { n: string; status: string; kind: string }

function matches(row: Row, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([field, cond]) => {
    if (field === '$and') return (cond as Record<string, any>[]).every((c) => matches(row, c))
    const value = (row as any)[field]
    if (cond && typeof cond === 'object') {
      if ('$ne' in cond) return value !== cond.$ne
      if ('$in' in cond) return cond.$in.includes(value)
      if ('$nin' in cond) return !cond.$nin.includes(value)
    }
    return value === cond
  })
}

function memoryReader(rows: Row[], order: 1 | -1) {
  const reads: Array<{ status: unknown; skip: number; limit: number }> = []
  const counts: unknown[] = []
  const sorted = (filter: Record<string, any>) => rows.filter((r) => matches(r, filter)).sort((a, b) => (a.n < b.n ? -order : a.n > b.n ? order : 0))
  const reader: PartReader<Row> = {
    read: async (filter, skip, limit) => {
      reads.push({ status: filter.status, skip, limit })
      return sorted(filter).slice(skip, skip + limit)
    },
    count: async (filter) => {
      counts.push(filter.status)
      return sorted(filter).length
    },
  }
  return { reader, reads, counts }
}

/** 23 documents, 8 of them drafts: the drafts' numbers sort among the issued ones, as `DRF-…` does. */
const ROWS: Row[] = Array.from({ length: 23 }, (_, i) => ({
  n: i % 3 === 1 ? `DRF-${String(i).padStart(3, '0')}` : `INV-${String(i).padStart(3, '0')}`,
  status: i % 3 === 1 ? 'draft' : i % 2 ? 'sent' : 'paid',
  kind: i % 4 ? 'invoice' : 'credit_note',
}))

function expected(filter: Record<string, any>, order: 1 | -1): string[] {
  const by = (a: Row, b: Row) => (a.n < b.n ? -order : a.n > b.n ? order : 0)
  const kept = ROWS.filter((r) => matches(r, filter))
  return [...kept.filter((r) => r.status === 'draft').sort(by), ...kept.filter((r) => r.status !== 'draft').sort(by)].map((r) => r.n)
}

describe('readDraftsFirst: every page together, each row once, the drafts first', () => {
  for (const order of [-1, 1] as const) {
    for (const size of [1, 2, 3, 5, 7, 10, 50]) {
      it(`pages of ${size}, the number ${order === -1 ? 'highest' : 'lowest'} first`, async () => {
        for (const filter of [{}, { kind: 'invoice' }, { status: { $in: ['draft', 'sent'] } }, { status: 'paid' }, { status: 'draft' }]) {
          const want = expected(filter, order)
          const seen: string[] = []
          for (let page = 0; page * size < want.length + size; page++) {
            const { reader } = memoryReader(ROWS, order)
            const { items, total } = await readDraftsFirst(filter, page * size, size, reader)
            expect({ filter, page, total }).toEqual({ filter, page, total: want.length })
            seen.push(...items.map((r) => r.n))
          }
          expect({ filter, size, seen }).toEqual({ filter, size, seen: want })
        }
      })
    }
  }

  it('the page the last draft is on reads both parts; a page past it reads the rest only, from where the drafts left it', async () => {
    const drafts = ROWS.filter((r) => r.status === 'draft').length
    expect(drafts).toBe(8)
    const atBoundary = memoryReader(ROWS, -1)
    await readDraftsFirst({}, 5, 5, atBoundary.reader)
    expect(atBoundary.reads).toEqual([{ status: 'draft', skip: 5, limit: 3 }, { status: { $ne: 'draft' }, skip: 0, limit: 2 }])
    const past = memoryReader(ROWS, -1)
    await readDraftsFirst({}, 10, 5, past.reader)
    expect(past.reads).toEqual([{ status: { $ne: 'draft' }, skip: 2, limit: 5 }])
    // Counted: the whole filter for the total, and its drafts for the window.
    expect(past.counts).toEqual([undefined, 'draft'])
    const before = memoryReader(ROWS, -1)
    await readDraftsFirst({}, 0, 5, before.reader)
    expect(before.reads).toEqual([{ status: 'draft', skip: 0, limit: 5 }])
  })

  it('a filter that keeps one part reads it once, as before', async () => {
    const { reader, reads, counts } = memoryReader(ROWS, -1)
    await readDraftsFirst({ status: 'sent' }, 0, 5, reader)
    expect(reads).toEqual([{ status: 'sent', skip: 0, limit: 5 }])
    expect(counts).toEqual(['sent'])
  })
})

describe('firstDraftsFirst: an export takes the list\'s first rows in its order', () => {
  it('the drafts, then the rest up to the limit, nothing counted', async () => {
    const { reader, reads, counts } = memoryReader(ROWS, 1)
    const rows = await firstDraftsFirst({}, 12, reader.read)
    expect(rows.map((r) => r.n)).toEqual(expected({}, 1).slice(0, 12))
    expect(reads).toEqual([{ status: 'draft', skip: 0, limit: 12 }, { status: { $ne: 'draft' }, skip: 0, limit: 4 }])
    expect(counts).toEqual([])
    expect((await firstDraftsFirst({}, 5, memoryReader(ROWS, 1).reader.read)).map((r) => r.n)).toEqual(expected({}, 1).slice(0, 5))
  })
})
