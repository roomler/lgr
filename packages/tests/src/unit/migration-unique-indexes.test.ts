import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MIGRATIONS_DIR } from 'migrations/fingerprint'
import { CONTRACT } from 'migrations/registry'
import {
  MIGRATION_UNIQUE_INDEXES, MIGRATION_UNIQUE_INDEXES_BEFORE_B46, buildsUniqueIndex, migrationUniqueIndexProblems, type MigrationUniqueIndex,
} from 'db/indexes/unique-indexes'

/**
 * B46-W2 (FR-20.123): a unique index a migration builds is built at the start that runs it, while the way back to the
 * version before is open. So the migration is a contract step (held until settled), or its index is declared with its
 * class in `unique-indexes.ts`. The two that did so before B46 (0010, 0025) are a baseline, settled long ago. Read off
 * the files, raw: a released migration is never edited (its checksum), so nothing here asks one to change.
 */

const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter(f => f.endsWith('.ts'))
  .map(f => ({ id: f.replace(/\.ts$/, ''), source: readFileSync(join(MIGRATIONS_DIR, f), 'utf8') }))

const probe = (source: string) => ({ id: '9999-probe', source })
const none = new Set<string>()

describe('B46: a unique index a migration builds is a contract step or declared', () => {
  it('the migrations as they are: every one that builds a unique index is a contract step, the baseline or declared', () => {
    expect(MIGRATIONS.length).toBeGreaterThan(30)
    expect(migrationUniqueIndexProblems(MIGRATIONS, CONTRACT)).toEqual([])
    // The baseline is the two that were there when B46 was built, and never grows.
    expect([...MIGRATION_UNIQUE_INDEXES_BEFORE_B46].sort()).toEqual(['0010-invoice-number-clash', '0025-leave-balance-year-key'])
    // And it is what the files say: exactly these build one today.
    expect(MIGRATIONS.filter(m => buildsUniqueIndex(m.source)).map(m => m.id).sort()).toEqual([
      ...MIGRATION_UNIQUE_INDEXES_BEFORE_B46, ...MIGRATION_UNIQUE_INDEXES.map(d => d.migration),
    ].sort())
  })

  it('a new migration that builds a unique index and says nothing fails; a contract step or a declaration passes', () => {
    const unique = probe("await db.collection('sales').createIndex({ orgId: 1, saleKey: 1 }, { unique: true, name: 'k' })")
    expect(migrationUniqueIndexProblems([...MIGRATIONS, unique], CONTRACT)).toEqual([
      '9999-probe: builds a unique index while the way back is open: make it a contract step (registry.ts CONTRACT), or declare it in MIGRATION_UNIQUE_INDEXES (same-rule or guard-new-field)',
    ])
    expect(migrationUniqueIndexProblems([unique], new Set(['9999-probe']), [], none)).toEqual([])
    const declared: MigrationUniqueIndex[] = [{ migration: '9999-probe', release: 'same-rule', why: 'a probe' }]
    expect(migrationUniqueIndexProblems([unique], none, declared, none)).toEqual([])
  })

  it('every spelling of a unique build is seen, and a plain index is no concern of this', () => {
    expect(buildsUniqueIndex('await c.createIndex(KEY, { unique: true })')).toBe(true)
    expect(buildsUniqueIndex('await c.createIndex(\n  { a: 1 },\n  { name: f(x), unique: true },\n)')).toBe(true)
    expect(buildsUniqueIndex("await c.createIndexes([{ key: { a: 1 }, name: 'a', unique: true }])")).toBe(true)
    expect(buildsUniqueIndex("await c.createIndex({ a: 1 }, { name: 'a' })")).toBe(false)
    // `unique` named outside the call is not this call's.
    expect(buildsUniqueIndex("await c.createIndex({ a: 1 })\nconst unique = true")).toBe(false)
  })

  it('a declaration or a baseline entry whose migration builds no unique index fails', () => {
    const plain = probe("await c.createIndex({ a: 1 }, { name: 'a' })")
    const declared: MigrationUniqueIndex[] = [{ migration: '9999-probe', release: 'guard-new-field', why: 'a probe' }]
    expect(migrationUniqueIndexProblems([plain], none, declared, none)).toEqual(['9999-probe: declared in MIGRATION_UNIQUE_INDEXES, and it builds no unique index'])
    expect(migrationUniqueIndexProblems([plain], none, [], new Set(['9999-probe']))).toEqual(['9999-probe: in MIGRATION_UNIQUE_INDEXES_BEFORE_B46, and it builds no unique index'])
  })
})
