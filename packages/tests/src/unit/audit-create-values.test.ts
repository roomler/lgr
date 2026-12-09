import { describe, it, expect } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { mongoose } from 'db/connection'
import {
  BOOKKEEPING_FIELDS, CREATED_RECORDS, ENTRY_VALUES_CAP, LIST_CAP, NO_CREATED_RECORD, TEXT_CAP, capCreatedValues, recordValues,
} from 'services/biz/audit-create-values'
import { visibleChanges } from 'services/biz/audit-visible'
import { shownChanges } from 'config/audit-changes'
import { PRICE_LEVEL_CAPS, type Grant } from 'config/access'

/**
 * A create entry's values (`services/biz/audit-create-values.ts`): which records are looked up, what of them is
 * stored and what never is, the size caps, and what a reader without the costs is given of them.
 */

const PACKAGES = join(import.meta.dir, '..', '..', '..')

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* sources(path)
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) yield path
  }
}

/** The argument text of each `createAuditEntry(…)` / `recordAuditEntry(…)` call that writes a `create`. */
function createCalls(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(/\b(?:createAuditEntry|recordAuditEntry)\(/g)) {
    let depth = 1
    let i = m.index! + m[0].length
    for (; i < src.length && depth > 0; i++) {
      const c = src[i]
      if (c === '(' || c === '{' || c === '[') depth++
      else if (c === ')' || c === '}' || c === ']') depth--
    }
    const call = src.slice(m.index! + m[0].length, i)
    if (/action:\s*'create'/.test(call)) out.push(call)
  }
  return out
}

describe('which records a create entry looks up', () => {
  it('every entity type a create is written for names its record, or why it has none', () => {
    const types = new Set<string>()
    for (const root of ['api/src', 'services/src']) {
      for (const file of sources(join(PACKAGES, root))) {
        for (const call of createCalls(readFileSync(file, 'utf8'))) {
          for (const m of call.matchAll(/entityType:\s*'([^']+)'/g)) types.add(m[1]!)
        }
      }
    }
    // The scan reads the writes: dozens of types, among them the owner's four.
    expect(types.size).toBeGreaterThan(30)
    for (const t of ['contact', 'product', 'invoice', 'stock_movement']) expect(types.has(t)).toBe(true)
    const uncovered = [...types].filter(t => !(t in CREATED_RECORDS) && !(t in NO_CREATED_RECORD)).sort()
    expect(uncovered).toEqual([])
    expect(Object.keys(CREATED_RECORDS).filter(t => t in NO_CREATED_RECORD)).toEqual([])
  })
})

describe('what a create entry stores of a record', () => {
  const id = new mongoose.Types.ObjectId()

  it('its values as plain JSON; no bookkeeping, no search mirror, no id of its own, nothing empty', () => {
    const values = recordValues({
      _id: id, __v: 0, name: 'Bolt', nameLower: 'bolt', searchLower: 'bolt b-1', numberHead: 'INV', numberSeq: 7, createdBy: id,
      clientKey: 'k', leaseUntil: new Date(), contactId: id, issueDate: new Date('2026-12-09T10:00:00Z'), price: 1.5, isActive: false,
      tags: [], notes: '', lines: [{ _id: id, productId: id, quantity: 2, description: 'Bolt', descriptionLower: 'bolt' }],
    })
    expect(values).toEqual({
      name: 'Bolt', contactId: String(id), issueDate: '2026-12-09T10:00:00.000Z', price: 1.5, isActive: false,
      lines: [{ productId: String(id), quantity: 2, description: 'Bolt' }],
    })
    for (const f of BOOKKEEPING_FIELDS) expect(f in values).toBe(false)
  })

  it('never a secret, at any depth; a type\'s private fields as set, never what to', () => {
    const values = recordValues({
      email: 'a@b.test', password: '$2b$10$hash', oauthProviders: [{ provider: 'google', accessToken: 't' }],
      connection: { host: 'printer.local', apiKey: 'k', passwordHash: 'h' }, nationalIdHmac: 'x', salary: { baseSalary: 2000 }, personal: 'sealed:abc',
    }, ['salary', 'personal'])
    expect(values).toEqual({
      email: 'a@b.test', password: '[REDACTED]', oauthProviders: '[REDACTED]',
      connection: { host: 'printer.local', apiKey: '[REDACTED]', passwordHash: '[REDACTED]' }, nationalIdHmac: '[REDACTED]',
      salary: '[REDACTED]', personal: '[REDACTED]',
    })
    expect(CREATED_RECORDS.payslip!.private).toEqual(expect.arrayContaining(['earnings', 'netPay']))
    expect(CREATED_RECORDS.invite!.private).toContain('code')
    // A person's create carries nothing (FR-25 §3.11–3.12): their rows name neither them nor their values.
    expect('employee' in CREATED_RECORDS).toBe(false)
    expect(NO_CREATED_RECORD.employee).toBeTruthy()
  })

  it('never a file\'s contents: a binary value, a data URL', () => {
    const values = recordValues({ name: 'Logo', data: Buffer.from('png'), bytes: new Uint8Array([1, 2]), avatar: 'data:image/png;base64,AAAA', url: '/files/x.png' })
    expect(values).toEqual({ name: 'Logo', url: '/files/x.png' })
  })

  it(`a list of its first ${LIST_CAP} items and how many it had; a text of its first ${TEXT_CAP} characters`, () => {
    const values = recordValues({ lines: Array.from({ length: 70 }, (_, i) => ({ n: i })), notes: 'x'.repeat(TEXT_CAP + 50) })
    const lines = values.lines as unknown[]
    expect(lines).toHaveLength(LIST_CAP + 1)
    expect(lines[LIST_CAP]).toEqual({ truncated: true, total: 70 })
    expect(values.notes).toBe(`${'x'.repeat(TEXT_CAP)}…`)
  })
})

describe(`one entry's values weigh at most ${ENTRY_VALUES_CAP} bytes`, () => {
  const weight = (changes: unknown) => Buffer.byteLength(JSON.stringify(changes), 'utf8')

  it('the heaviest value gives way first: a list by half, keeping its count; a record whole', () => {
    const line = { description: 'ж'.repeat(900) }
    const changes = capCreatedValues([
      { field: 'number', oldValue: null, newValue: 'INV-1' },
      { field: 'lines', oldValue: null, newValue: [...Array.from({ length: LIST_CAP }, () => line), { truncated: true, total: 90 }] },
      { field: 'settings', oldValue: null, newValue: { blob: 'y'.repeat(30_000) } },
    ])
    expect(weight(changes)).toBeLessThanOrEqual(ENTRY_VALUES_CAP)
    expect(changes[0]!.newValue).toBe('INV-1')
    const lines = changes[1]!.newValue as unknown[]
    expect(lines.length).toBeLessThan(LIST_CAP)
    expect(lines.at(-1)).toEqual({ truncated: true, total: 90 })
    expect(changes[2]!.newValue).toEqual({ truncated: true })
  })

  it('an entry within the cap is stored as it is', () => {
    const changes = [{ field: 'name', oldValue: null, newValue: 'Bolt' }]
    expect(capCreatedValues(changes)).toEqual(changes)
  })
})

describe('a change that says nothing, and a figure the reader does not see', () => {
  it('a row with no field and a search mirror are never shown', () => {
    const rows = [{ _id: 'a' }, { field: '', oldValue: 1, newValue: 2 }, { field: 'taxIdLower', oldValue: 'a', newValue: 'b' }, { field: 'taxId', oldValue: 'A', newValue: 'B' }]
    expect(shownChanges(rows)).toEqual([{ field: 'taxId', oldValue: 'A', newValue: 'B' }])
    expect(visibleChanges(undefined, 'contact', rows as any)).toEqual([{ field: 'taxId', oldValue: 'A', newValue: 'B' }])
  })

  it('without the costs: no movement total, no cost key at any depth; without a level: no legacy price list', () => {
    const noCosts: Grant = { caps: new Set(PRICE_LEVEL_CAPS) }
    const movement = visibleChanges(noCosts, 'stock_movement', [
      { field: 'totalAmount', oldValue: null, newValue: 83 },
      { field: 'type', oldValue: null, newValue: 'receipt' },
    ])
    expect(movement.map(c => c.field)).toEqual(['type'])
    const product = visibleChanges(noCosts, 'product', [
      { field: 'variants', oldValue: null, newValue: [{ sku: 'V-1', purchasePrice: 7, standardCost: 7.1, sellingPrice: 12 }] },
    ])
    expect(product[0]!.newValue).toEqual([{ sku: 'V-1', sellingPrice: 12 }])
    const sellerOnly: Grant = { caps: new Set(['products.price:selling', 'products.costs'] as const) }
    const legacy = visibleChanges(sellerOnly, 'product', [
      { field: 'tagPrices', oldValue: null, newValue: [{ tag: 'VIP', price: 9 }] },
      { field: 'sellingPrice', oldValue: null, newValue: 12 },
    ])
    expect(legacy.map(c => c.field)).toEqual(['sellingPrice'])
  })

  it('a change that names a path is read by its head and by each of its parts', () => {
    const noCosts: Grant = { caps: new Set(PRICE_LEVEL_CAPS) }
    const movement = visibleChanges(noCosts, 'stock_movement', [
      { field: 'lines.0.quantity', oldValue: 1, newValue: 2 },
      { field: 'totalAmount.value', oldValue: 1, newValue: 2 },
      { field: 'notes', oldValue: 'a', newValue: 'b' },
    ])
    expect(movement.map(c => c.field)).toEqual(['notes'])
    const invoice = visibleChanges(noCosts, 'invoice', [
      { field: 'lines.0.unitCost', oldValue: 1, newValue: 2 },
      { field: 'lines.0.quantity', oldValue: 1, newValue: 2 },
    ])
    expect(invoice.map(c => c.field)).toEqual(['lines.0.quantity'])
    const sellerOnly: Grant = { caps: new Set(['products.price:selling', 'products.costs'] as const) }
    expect(visibleChanges(sellerOnly, 'product', [{ field: 'tagPrices.0.price', oldValue: 1, newValue: 2 }])).toEqual([])
  })
})
