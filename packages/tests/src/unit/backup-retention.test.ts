import { describe, expect, it } from 'bun:test'
import { bundlesPastKeeping, mayGiveWay, nightsAmong, NIGHTS_THAT_STAY } from 'services/biz/backup/backup-retention'

/** #1744, #1790: what retention keeps of an organisation's backups. Deleting is what this code does, so it is held case by case. */

/** The rule as it was until then: each FILE that is not a person's rows was one of the nights. */
function asItWas(names: string[], kind: string, keep: number, keepManual: number): string[] {
  const manual = (f: string) => /-\d{4}-\d{2}-\d{2}-manual-[a-z]+-\d{6}\.ndjson\.zst$/.test(f)
  const mine = names.filter(f => f.endsWith('.ndjson.zst') && f.includes(`-${kind}-`)).sort().reverse()
  return [...mine.filter(f => !manual(f)).slice(Math.max(keep, 1)), ...mine.filter(manual).slice(Math.max(keepManual, 1))]
}

/** The rule of #1744, letter for letter as #1786 had it: a night of rows alone counted as a night. */
function asMerged(names: string[], kind: string, keep: number, keepManual: number): string[] {
  const made = new Map<string, { day: string; suffix: string; manual: boolean; rows: boolean; names: string[] }>()
  for (const name of names) {
    const [, its, day, suffix = '', files] = /^.+-(full|delta)-(\d{4}-\d{2}-\d{2})(?:-(.+?))?(\.files)?\.ndjson\.zst$/.exec(name) ?? []
    if (its !== kind || !day) continue
    const both = name.replace(/(\.files)?\.ndjson\.zst$/, '')
    const one = made.get(both) ?? { day, suffix, manual: /-\d{4}-\d{2}-\d{2}-manual-[a-z]+-\d{6}$/.test(both), rows: false, names: [] }
    one.rows ||= !files
    one.names.push(name)
    made.set(both, one)
  }
  const when = (g: { day: string; suffix: string; manual: boolean }) => `${g.day} ${g.manual ? g.suffix.slice(-6) : g.suffix}`
  const newest = [...made.values()].sort((a, b) => (when(a) < when(b) ? 1 : -1))
  const nights = newest.filter(g => !g.suffix)
  const kept = [...new Set(nights.filter(g => g.rows).map(g => g.day))].slice(0, Math.max(keep, 1))
  const oldest = kept.length >= Math.max(keep, 1) ? kept.at(-1)! : ''
  return [
    ...nights.filter(g => g.day < oldest),
    ...newest.filter(g => g.suffix && !g.manual).filter((g, i) => i >= Math.max(keep, 1) || g.day < oldest),
    ...newest.filter(g => g.manual).slice(Math.max(keepManual, 1)),
  ].flatMap(g => g.names)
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
  { what: 'nights whose files failed (their rows are whole) among good ones', names: days(1, 20, n => (n % 4 ? both(n) : [rows(n)])), was: { nights: 8, packed: 6, updates: 0, person: 0 }, now: { nights: 19, packed: 14, updates: 0, person: 0 } },
  { what: 'nights whose files fail every night: the last whole ones stay, and the newest rows', names: [...days(1, 5, both), ...days(6, 40, n => rows(n))], was: { nights: 14, packed: 0, updates: 0, person: 0 }, now: { nights: 19, packed: 5, updates: 0, person: 0 } },
  { what: 'nights that failed whole: days with nothing', names: days(1, 40, n => (n % 2 ? both(n) : [])), was: { nights: 7, packed: 7, updates: 0, person: 0 }, now: { nights: 14, packed: 14, updates: 0, person: 0 } },
  { what: 'an update every third day', names: days(1, 20, n => [...both(n), ...(n % 3 ? [] : [update(n)])]), was: { nights: 6, packed: 6, updates: 2, person: 0 }, now: { nights: 14, packed: 14, updates: 4, person: 0 } },
  { what: '20 backups before updates in one day', names: [...days(1, 14, both), ...days(1, 20, n => update(14, `${100000 + n}`))], was: { nights: 1, packed: 1, updates: 12, person: 0 }, now: { nights: 14, packed: 14, updates: 14, person: 0 } },
  { what: 'seven a person asked for, with their files, in a day', names: [...days(1, 16, both), ...days(1, 7, n => both(16, person(`10000${n}`, 'full')))], was: { nights: 4, packed: 3, updates: 0, person: 12 }, now: { nights: 14, packed: 14, updates: 0, person: 10 } },
  { what: 'the setting lowered to 3', names: days(1, 14, both), keep: 3, was: { nights: 2, packed: 1, updates: 0, person: 0 }, now: { nights: 3, packed: 3, updates: 0, person: 0 } },
  { what: 'the setting raised to 30', names: days(1, 20, both), keep: 30, was: { nights: 15, packed: 15, updates: 0, person: 0 }, now: { nights: 20, packed: 20, updates: 0, person: 0 } },
]

/** Random folders, the same ones each time. */
function* folders(many: number) {
  let seed = 1744
  const dice = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  for (let folder = 0; folder < many; folder++) {
    const names = days(1, 1 + dice(45), n => {
      const a: string[] = []
      if (dice(5)) a.push(rows(n))
      if (dice(3)) a.push(files(n))
      for (let i = dice(6) - 3; i > 0; i--) a.push(update(n, String(100000 + i)))
      for (let i = dice(5) - 3; i > 0; i--) a.push(...(dice(2) ? both(n, person(String(100000 + i), 'full')) : [rows(n, person(String(120000 + i)))]))
      return a
    })
    yield { names, keep: dice(18), manual: dice(7) }
  }
}

/** A backup's two files stay together and go together. */
function together(names: string[], gone: string[]) {
  for (const n of gone) expect(names.filter(m => m.replace('.files', '') === n.replace('.files', '') && !gone.includes(m))).toEqual([])
}

describe('what retention keeps', () => {
  it('case by case, before and now', () => {
    for (const { what, names, keep = 14, was, now } of TABLE) {
      expect([what, stays(names, asItWas(names, 'full', keep, 5))]).toEqual([what, was])
      expect([what, stays(names, bundlesPastKeeping(names, 'full', keep, 5))]).toEqual([what, now])
    }
  })

  it('never keeps fewer nights than it did, nor lets go of one it kept, in any folder', () => {
    for (const { names, keep, manual } of folders(3000)) {
      const was = asItWas(names, 'full', keep, manual)
      const gone = bundlesPastKeeping(names, 'full', keep, manual)
      const night = (n: string) => !n.includes('-manual-')
      expect(gone.filter(n => night(n) && !was.includes(n))).toEqual([])
      // Not one file more than by #1744's rule, of whatever kind.
      const merged = asMerged(names, 'full', keep, manual)
      expect(gone.filter(n => !merged.includes(n))).toEqual([])
      expect(stays(names, gone).nights).toBeGreaterThanOrEqual(stays(names, merged).nights)
      // As many whole nights as are set, or all there are.
      const left = names.filter(n => !gone.includes(n))
      expect(nightsAmong(left, 'full')).toBe(Math.min(Math.max(keep, 1), nightsAmong(names, 'full')))
      together(names, gone)
    }
  })

  it('without files, as on lgrai.app, it is #1744\'s rule to the letter', () => {
    for (const { names, keep, manual } of folders(1000)) {
      const alone = names.filter(n => !/-full-\d{4}-\d{2}-\d{2}\.files\./.test(n))
      expect(bundlesPastKeeping(alone, 'full', keep, manual).sort()).toEqual(asMerged(alone, 'full', keep, manual).sort())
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

/** #1790: what may go before its time, because the disk has no room for the next backup. */
describe('what may give way', () => {
  it('the oldest night first, with its files; then those before updates and those a person asked for, but the newest of each', () => {
    const names = [...days(1, 6, both), update(1), update(6), ...both(2, person('100000', 'full')), rows(5, person('110000')), 'notes.txt']
    expect(mayGiveWay(names, 'full')).toEqual([both(1), both(2), both(3), [update(1)], both(2, person('100000', 'full'))])
  })

  it('never one of the newest three whole nights, nor the rows of a night since', () => {
    expect(mayGiveWay(days(1, 3, both), 'full')).toEqual([])
    expect(mayGiveWay(days(1, 30, n => rows(n)), 'full')).toEqual(days(1, 27, n => [[rows(n)]]) as any)
    // Two whole ones only: the others are all there is of their days.
    expect(mayGiveWay([...days(1, 2, both), ...days(3, 9, n => rows(n))], 'full')).toEqual([])
    expect(mayGiveWay([rows(1), files(2), ...days(3, 6, both), rows(7), rows(8)], 'full')).toEqual([[rows(1)], [files(2)], both(3)])
  })

  it('never a copy that somebody named, nor what only begins like one of ours', () => {
    const ours = days(1, 5, both)
    const theirs = [`copy of ${rows(1)}`, `mine-${rows(2)}`, `${rows(1)}.old`, `${files(1)}.part`, rows(1).toUpperCase()]
    expect(mayGiveWay([...ours, ...theirs], 'full')).toEqual([both(1), both(2)])
  })

  it('never the one that is being made, whatever its day', () => {
    const names = days(1, 6, both)
    expect(mayGiveWay(names, 'full', { day: day(1), suffix: '' })).toEqual([both(2), both(3)])
    const stamp = person('090000', 'full')
    expect(mayGiveWay([...both(1, stamp), ...both(2, person('100000', 'full'))], 'full', { day: day(1), suffix: stamp })).toEqual([])
  })

  it('in any folder: three whole nights stay, no backup is parted from its files, and nothing that is not ours goes', () => {
    const alien = ['notes.txt', 'lgr-shop-full-copy.ndjson.zst', '.1f.part', 'my-full-backup.ndjson.zst', `${rows(1)}.sealed`, rows(1).replace('-full-', '-delta-')]
    let least = Infinity
    for (const { names } of folders(3000)) {
      const all = [...alien, ...names]
      const gone = mayGiveWay(all, 'full').flat()
      expect(gone.filter(n => alien.includes(n))).toEqual([])
      const left = names.filter(n => !gone.includes(n))
      const nights = nightsAmong(names, 'full')
      expect(nightsAmong(left, 'full')).toBe(Math.min(NIGHTS_THAT_STAY, nights))
      least = Math.min(least, nights)
      // They are the newest ones, and so is whatever was made since.
      const whole = names.filter(n => /-full-\d{4}-\d{2}-\d{2}\.ndjson\.zst$/.test(n) && names.includes(n.replace('.ndjson', '.files.ndjson'))).sort().reverse()
      const third = whole[NIGHTS_THAT_STAY - 1]
      if (third) expect(gone.filter(n => !/-(manual|pre-update)-/.test(n) && n.replace('.files', '') >= third)).toEqual([])
      together(names, gone)
    }
    expect(least).toBe(0)
  })
})
