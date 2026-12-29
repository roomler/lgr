import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from 'config'
import { BackupRun } from 'db/models'
import { logger } from '../../logger/logger.js'
import { bundleDir } from './backup-bundle.service.js'

/** Which of an organisation's backups go: past what it keeps (FR-13.8), and before that where the disk has no room (#1790). */

/**
 * Is this the artifact of a bundle a person asked for? `POST /create` suffixes those
 * `manual-<variant>-<HHMMSS>`, straight after the date.
 *
 * ⚠ Read off the END of the name, never by looking for `-manual-` anywhere in it: the slug comes
 * first and is the org's own text, so an org called `acme-manual-co` would have had every one of
 * its nights counted as somebody's button press.
 */
const MANUAL_BUNDLE_RE = /-\d{4}-\d{2}-\d{2}-manual-[a-z]+-\d{6}\.ndjson\.zst$/
export const isManualBundle = (filename: string) => MANUAL_BUNDLE_RE.test(filename)

/** `lgr-<slug>-<kind>-<day>[-<what it was made for>]`, of the rows' bundle and of its files' (`.files`) alike. */
const BUNDLE_NAME_RE = /^.+-(full|delta)-(\d{4}-\d{2}-\d{2})(?:-(.+?))?(\.files)?\.ndjson\.zst$/

/** One backup in the folder: its rows, its files or both. */
interface MadeBackup {
  day: string
  /** Empty: a night. */
  suffix: string
  manual: boolean
  rows: boolean
  files: boolean
  names: string[]
}

/** The backups of one kind among the names of a folder, the newest first. A name that is none of ours is in none of them. */
function backupsAmong(names: string[], kind: 'full' | 'delta'): MadeBackup[] {
  const made = new Map<string, MadeBackup>()
  for (const name of names) {
    const [, its, day, suffix = '', files] = BUNDLE_NAME_RE.exec(name) ?? []
    if (its !== kind || !day) continue
    const both = name.replace(/(\.files)?\.ndjson\.zst$/, '')
    const one = made.get(both) ?? { day, suffix, manual: isManualBundle(`${both}.ndjson.zst`), rows: false, files: false, names: [] }
    if (files) one.files = true
    else one.rows = true
    one.names.push(name)
    made.set(both, one)
  }
  // The time ends a suffix a person's bundle has, and stands in the same place in all the others.
  const when = (g: MadeBackup) => `${g.day} ${g.manual ? g.suffix.slice(-6) : g.suffix}`
  return [...made.values()].sort((a, b) => (when(a) < when(b) ? 1 : -1))
}

/**
 * The days that have a whole night, the newest first. Where nights are made with their files, on a shop's own server, one of rows alone
 * is a night that failed half way, and it is not whole (#1790).
 */
function wholeNights(made: MadeBackup[]): { days: string[]; whole: (g: MadeBackup) => boolean } {
  const nights = made.filter(g => !g.suffix)
  const withFiles = nights.some(g => g.rows && g.files)
  const whole = (g: MadeBackup) => !g.suffix && g.rows && (g.files || !withFiles)
  return { days: [...new Set(nights.filter(whole).map(g => g.day))], whole }
}

/** How many whole nights are in a folder. */
export const nightsAmong = (names: string[], kind: 'full' | 'delta') => wholeNights(backupsAmong(names, kind)).days.length

/**
 * The bundles of one kind that retention takes away. FR-13.8's rule, applied to Layer 2: keep N GENERATIONS, never delete by age.
 *
 * ⚠ `find -mtime +N -delete` — or its JavaScript equivalent — can delete the last good copy
 * after a run of failed nights, which is exactly the scenario a backup exists for. Counting
 * generations cannot: if only one bundle exists, it survives whatever its date.
 *
 * ⚠ **A backup is one generation, with its files or without** (#1744): its two files stay together and go together. Counted as
 * files, a night with its files was two, and a shop's own server, which always packs them, kept half of the nights it was set to.
 *
 * - The nights count by their day, `keep` of them. A bundle taken before an update takes no night's place: it stays while a night as
 *   old does, `keep` of them at most. So does what a failed night left ({@link wholeNights}, #1790).
 * - The bundles a person asked for are a class of their own (`keepManual`): neither counts against the other.
 * - A name that is none of ours is left alone.
 */
export function bundlesPastKeeping(names: string[], kind: 'full' | 'delta', keep: number, keepManual: number): string[] {
  const newest = backupsAmong(names, kind)
  // Floored at 1, for both: the bundle this very run has just written must outlive its prune.
  const most = Math.max(keep, 1)
  const { days, whole } = wholeNights(newest)
  const oldest = days.length >= most ? days[most - 1]! : ''
  return [
    ...newest.filter(g => !g.suffix && (whole(g) || !g.rows) && g.day < oldest),
    ...newest.filter(g => !g.suffix && !whole(g) && g.rows).filter((g, i) => i >= most || g.day < oldest),
    ...newest.filter(g => g.suffix && !g.manual).filter((g, i) => i >= most || g.day < oldest),
    ...newest.filter(g => g.manual).slice(Math.max(keepManual, 1)),
  ].flatMap(g => g.names)
}

/** The newest nights that go for no reason but the setting: with their files, and all that is as new as they are. */
export const NIGHTS_THAT_STAY = 3

/**
 * The backups that may go where the disk has no room for the next one (#1790), each with its files, in the order they go: the oldest night
 * first, then those before updates, then those a person asked for.
 *
 * ⚠ Never one of the newest {@link NIGHTS_THAT_STAY} whole nights or anything of a night since, never the newest before an update nor the
 * newest a person asked for, and never `making`, the one that is being made.
 */
export function mayGiveWay(names: string[], kind: 'full' | 'delta', making?: { day: string; suffix: string }): string[][] {
  // A copy that somebody gave a name of their own is theirs, whatever it ends with.
  const made = backupsAmong(names.filter(name => name.startsWith('lgr-')), kind)
  const stay = wholeNights(made).days[NIGHTS_THAT_STAY - 1]
  return [
    ...made.filter(g => !g.suffix && stay !== undefined && g.day < stay).reverse(),
    ...made.filter(g => g.suffix && !g.manual).slice(1).reverse(),
    ...made.filter(g => g.manual).slice(1).reverse(),
  ].filter(g => !(making && g.day === making.day && g.suffix === making.suffix)).map(g => g.names)
}

/**
 * Takes away backups of an organisation, and marks their runs, so that no page offers what is gone. Answers with the names removed.
 *
 * ⚠ The files of a backup go before its rows, and its rows only once they are gone: a server that ends between the two leaves the rows,
 * which a restore can read, and never files that belong to nothing.
 */
export async function takeAway(orgId: string, names: string[]): Promise<string[]> {
  const removed: string[] = []
  const held = new Set<string>()
  const files = (name: string) => name.endsWith('.files.ndjson.zst')
  for (const name of [...names.filter(files), ...names.filter(n => !files(n))]) {
    const its = name.replace(/(\.files)?\.ndjson\.zst$/, '')
    if (held.has(its)) continue
    try {
      await unlink(join(bundleDir(orgId), name))
      removed.push(name)
    } catch (e: any) {
      held.add(its)
      logger.warn({ orgId, file: name, err: e?.message }, 'Backup prune failed for one artifact')
    }
  }
  // The rows stay — they are the history and the audit trail — but they must stop
  // claiming an artifact that is gone, or `/download` becomes a lie.
  if (removed.length) await BackupRun.updateMany({ orgId, filename: { $in: removed } }, { $set: { artifactPruned: true } }).exec()
  return removed
}

/** Takes away what {@link bundlesPastKeeping} names. Returns the filenames removed. */
export async function pruneBundles(orgId: string, kind: 'full' | 'delta', keep = config.backup.keepPerOrg): Promise<string[]> {
  const names = await readdir(bundleDir(orgId)).catch(() => /* nothing written yet */ [] as string[])
  const removed = await takeAway(orgId, bundlesPastKeeping(names, kind, keep, config.backup.keepManualPerOrg))
  if (removed.length) logger.info({ orgId, kind, kept: keep, removed: removed.length }, 'Pruned old backup bundles')
  return removed
}
