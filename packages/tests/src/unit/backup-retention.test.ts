import { describe, expect, it } from 'bun:test'
import { bundlesPastKeeping } from 'services/biz/backup/backup-bundle.service'

/** #1744: what retention keeps of an organisation's backups. Deleting is what this code does, so it is held case by case. */

/** The rule as it was until then: each FILE that is not a person's rows was one of the nights. */
function asItWas(names: string[], kind: string, keep: number, keepManual: number): string[] {
  const manual = (f: string) => /-\d{4}-\d{2}-\d{2}-manual-[a-z]+-\d{6}\.ndjson\.zst$/.test(f)
  const mine = names.filter(f => f.endsWith('.ndjson.zst') && f.includes(`-${kind}-`)).sort().reverse()
  return [...mine.filter(f => !manual(f)).slice(Math.max(keep, 1)), ...mine.filter(manual).slice(Math.max(keepManual, 1))]
}

const day = (n: number) => `2026-${String(9 + Math.floor((n - 1) / 30)).padStart(2, '0')}-${String(((n - 1) % 30) + 1).padStart(2, '0')}`
const rows = (n: number, suffix = '', slug = 'shop') => `lgr-${slug}-full-${day(n)}${suffix && `-${suffix}`}.ndjson.zst`
const files = (n: number, suffix = '', slug = 'shop') => rows(n, suffix, slug).replace('.ndjson.zst', '.files.ndjson.zst')
const both = (n: number, suffix = '') => [rows(n, suffix), files(n, suffix)]
const days = <T>(from: number, to: number, of: (n: number) => T | T[]) => Array.from({ length: to - from + 1 }, (_, i) => of(from + i)).flat() as T[]
const update = (n: number, at = '030000') => rows(n, `pre-update-${day(n).replaceAll('-', '')}-${at}-123-a1b2c3`)
const person = (time: string, variant = 'data') => `manual-${variant}-${time}`

/** What stays: the days whose night has its rows, those that have their files too, and the rest by name. */
function stays(names: string[], gone: string[]) {
  const left = names.filter(n => !gone.includes(n))
  const nights = left.filter(n => /-full-\d{4}-\d{2}-\d{2}\.ndjson\.zst$/.test(n))
  const packed = nights.filter(n => left.includes(n.replace('.ndjson.zst', '.files.ndjson.zst')))
  return { nights: new Set(nights.map(n => n.slice(-21, -11))).size, packed: packed.length, updates: left.filter(n => n.includes('-pre-update-')).length, person: left.filter(n => n.includes('-manual-')).length }
}

interface Row { what: string; names: string[]; keep?: number; was: ReturnType<typeof stays>; now: ReturnType<typeof stays> }
const TABLE: Row[] = [
  { what: '20 nights without files (lgrai.app)', names: days(1, 20, n => rows(n)), was: { nights: 14, packed: 0, updates: 0, person: 0 }, now: { nights: 14, packed: 0, updates: 0, person: 0 } },
  { what: '20 nights with their files (a shop\'s own server)', names: days(1, 20, both), was: { nights: 7, packed: 7, updates: 0, person: 0 }, now: { nights: 14, packed: 14, updates: 0, person: 0 } },
  { what: 'fewer nights than are kept', names: days(1, 9, both), was: { nights: 7, packed: 7, updates: 0, person: 0 }, now: { nights: 9, packed: 9, updates: 0, person: 0 } },
  { what: 'one night only, however old', names: both(1), keep: 0, was: { nights: 1, packed: 0, updates: 0, person: 0 }, now: { nights: 1, packed: 1, updates: 0, person: 0 } },
  { what: 'nights whose files failed (their rows are whole) among good ones', names: days(1, 20, n => (n % 4 ? both(n) : [rows(n)])), was: { nights: 8, packed: 6, updates: 0, person: 0 }, now: { nights: 14, packed: 10, updates: 0, person: 0 } },
  { what: 'nights that failed whole: days with nothing', names: days(1, 40, n => (n % 2 ? both(n) : [])), was: { nights: 7, packed: 7, updates: 0, person: 0 }, now: { nights: 14, packed: 14, updates: 0, person: 0 } },
  { what: 'an update every third day', names: days(1, 20, n => [...both(n), ...(n % 3 ? [] : [update(n)])]), was: { nights: 6, packed: 6, updates: 2, person: 0 }, now: { nights: 14, packed: 14, updates: 4, person: 0 } },
  { what: '20 backups before updates in one day', names: [...days(1, 14, both), ...days(1, 20, n => update(14, `${100000 + n}`))], was: { nights: 1, packed: 1, updates: 12, person: 0 }, now: { nights: 14, packed: 14, updates: 14, person: 0 } },
  { what: 'seven a person asked for, with their files, in a day', names: [...days(1, 16, both), ...days(1, 7, n => both(16, person(`10000${n}`, 'full')))], was: { nights: 4, packed: 3, updates: 0, person: 12 }, now: { nights: 14, packed: 14, updates: 0, person: 10 } },
  { what: 'the setting lowered to 3', names: days(1, 14, both), keep: 3, was: { nights: 2, packed: 1, updates: 0, person: 0 }, now: { nights: 3, packed: 3, updates: 0, person: 0 } },
  { what: 'the setting raised to 30', names: days(1, 20, both), keep: 30, was: { nights: 15, packed: 15, updates: 0, person: 0 }, now: { nights: 20, packed: 20, updates: 0, person: 0 } },
]

describe('what retention keeps', () => {
  it('case by case, before and now', () => {
    for (const { what, names, keep = 14, was, now } of TABLE) {
      expect([what, stays(names, asItWas(names, 'full', keep, 5))]).toEqual([what, was])
      expect([what, stays(names, bundlesPastKeeping(names, 'full', keep, 5))]).toEqual([what, now])
    }
  })

  it('never keeps fewer nights than it did, nor lets go of one it kept, in any folder', () => {
    // The same folders each time.
    let seed = 1744
    const dice = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    for (let folder = 0; folder < 3000; folder++) {
      const names = days(1, 1 + dice(45), n => {
        const a: string[] = []
        if (dice(5)) a.push(rows(n))
        if (dice(3)) a.push(files(n))
        for (let i = dice(6) - 3; i > 0; i--) a.push(update(n, String(100000 + i)))
        for (let i = dice(5) - 3; i > 0; i--) a.push(...(dice(2) ? both(n, person(String(100000 + i), 'full')) : [rows(n, person(String(120000 + i)))]))
        return a
      })
      const [keep, manual] = [dice(18), dice(7)]
      const was = asItWas(names, 'full', keep, manual)
      const gone = bundlesPastKeeping(names, 'full', keep, manual)
      const night = (n: string) => !n.includes('-manual-')
      expect(gone.filter(n => night(n) && !was.includes(n))).toEqual([])
      expect(stays(names, gone).nights).toBeGreaterThanOrEqual(stays(names, was).nights)
      expect(stays(names, gone).nights).toBe(Math.min(Math.max(keep, 1), stays(names, []).nights))
      // A backup's two files stay together and go together.
      for (const n of gone) expect(names.filter(m => m.replace('.files', '') === n.replace('.files', '') && !gone.includes(m))).toEqual([])
    }
  })

  it('the newest night, the newest before an update and the newest a person asked for are never among them', () => {
    const names = [...both(1), update(1), ...both(1, person('235959', 'full')), rows(1, person('100000', 'data'))]
    expect(bundlesPastKeeping(names, 'full', 0, 0)).toEqual([rows(1, person('100000', 'data'))])
    // By the time it was made: „data" stands before „full" in a name.
    const later = [...both(1, person('100000', 'full')), rows(1, person('110000', 'data'))]
    expect(bundlesPastKeeping(later, 'full', 0, 0)).toEqual(both(1, person('100000', 'full')))
  })

  it('an organisation that took another name keeps its newest nights, not those of the name that comes last', () => {
    const names = [...days(1, 14, n => rows(n, '', 'zora')), ...days(15, 17, n => rows(n, '', 'alma'))]
    expect(bundlesPastKeeping(names, 'full', 14, 5).sort()).toEqual(days(1, 3, n => rows(n, '', 'zora')))
  })

  it('a kind is read where it stands, and what is no backup of ours is left alone', () => {
    const deltas = days(1, 5, n => rows(n, '', 'the-full-moon').replace(`-full-2026`, '-delta-2026'))
    const alien = ['notes.txt', 'lgr-shop-full-copy.ndjson.zst', '.1f.part', 'my-full-backup.ndjson.zst']
    expect(bundlesPastKeeping([...deltas, ...alien], 'full', 1, 1)).toEqual([])
    expect(bundlesPastKeeping([...deltas, ...alien], 'delta', 2, 1).length).toBe(3)
  })
})
