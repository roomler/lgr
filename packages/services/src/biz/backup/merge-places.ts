/**
 * #1804: where a file of a backup goes when a restore only adds: a merge, and the files bundle a role-holder uploaded.
 *
 * ⚠ **What stands is never written over, whatever the backup has.** And a file is looked for by its bytes, never by its name alone: a row
 * (a document, an attachment, an earlier version, a year's archive) says where its file lies and what its checksum is. The rows are in
 * before the files, those that came back among them, so of each file of the backup it is asked which rows are of these bytes:
 *
 * - They lie where such a row says: nothing is to be done. So too when the document has moved since, or its year is archived and that archive
 *   holds them whole (#1812).
 * - Nothing lies there: they are put there, where the row says today.
 * - Something else lies there (another document has the name by now, or the file is damaged: it is not of the bytes its row names), or
 *   another row names that place for other bytes: they get the next free name (`scan-2.pdf`), and the row follows.
 * - No row is of these bytes: they come where they lay only if nothing is there and no row says that something else should be.
 */
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ArchiveUnit, DocFile, File as FileModel } from 'db/models'
import { namesFrom, nameToo } from '../files/place-file.js'
import { takeName } from '../files/settle-file.js'
import { normalizeStored, resolveStored, toStored } from '../files/stored-path.js'
import { shaOf, statOrNull } from './whole-file.js'
import type { PapersIn } from './backup-files.service.js'

/** A row that names a file. `stored`: its path as it stands in the row; `path`: in the stored form. */
interface Row {
  kind: 'document' | 'file' | 'unit'
  id: unknown
  stored: string
  path: string
  /** Empty for an attachment from before checksums were kept. */
  sha256: string
  /** Of a document in a year's archive: the row of that archive. */
  unit?: Row
  /** Of a document: the row of its upload, which names the same file. */
  upload?: string
}

/** Whether these are a document and its upload, in either order. */
const isPair = (a: Row, b: Row) => (a.kind === 'document' && a.upload === String(b.id)) || (b.kind === 'document' && b.upload === String(a.id))

export interface Comes { size?: number; sha256: string }

/** Where a file that comes goes. `free`: it may have the name `first` itself. `rows`: those of its bytes, which follow it to another. */
export interface Place { first: string; free: boolean; rows: Row[] }

/** `same`: it is here. `left`: another one is where it lay, and stays. */
export type Decided = Place | 'same' | 'left'

const CASE_FOLDS = process.platform === 'win32' || process.platform === 'darwin'
const placeKey = (path: string) => (CASE_FOLDS ? path.toLowerCase() : path)

/** The rows under a key, a list of its own for a new one. */
function among(rows: Map<string, Row[]>, key: string): Row[] {
  const under = rows.get(key) ?? []
  if (!under.length) rows.set(key, under)
  return under
}

export class MergePlaces {
  private readonly byPath = new Map<string, Row[]>()
  private readonly bySha = new Map<string, Row[]>()
  /** Checksums already read, of a file as it was then. */
  private readonly read = new Map<string, string>()

  /** `placeFor`: the place on the disk of a path in the organisation's folder, or null where no restore writes. */
  private constructor(private readonly orgId: string, private readonly placeFor: (path: string) => string | null, private readonly papers: PapersIn) {}

  static async of(orgId: string, placeFor: (path: string) => string | null, papers: PapersIn): Promise<MergePlaces> {
    const places = new MergePlaces(orgId, placeFor, papers)
    const units = new Map<string, Row>()
    for await (const u of ArchiveUnit.find({ orgId }, { path: 1, sha256: 1 }).lean().cursor()) {
      const row = u.path && places.add('unit', u._id, u.path, u.sha256)
      if (row) units.set(String(u._id), row)
    }
    for await (const d of DocFile.find({ orgId }, { currentPath: 1, currentChecksum: 1, fileId: 1, archived: 1, archiveRef: 1 }).lean().cursor()) {
      const row = places.add('document', d._id, d.currentPath, d.currentChecksum)
      if (row) row.upload = String(d.fileId)
      if (row && d.archived) row.unit = units.get(String(d.archiveRef))
    }
    for await (const f of FileModel.find({ orgId, storageProvider: { $in: ['local', null] } }, { storagePath: 1, sha256: 1 }).lean().cursor()) {
      const row = places.add('file', f._id, f.storagePath, f.sha256)
      // The upload an archived document came with names the same file.
      if (row) row.unit = places.at(row.path).find(r => r.unit && r.sha256 === row.sha256)?.unit
    }
    return places
  }

  private add(kind: Row['kind'], id: unknown, stored: string, sha256?: string): Row | undefined {
    let path: string
    try { path = normalizeStored(stored) } catch { return undefined /* a path that is no place here */ }
    // ⚠ A row can have come with an uploaded backup: one of another organisation's place, or of the backups, leads no file there.
    const [org, ...inside] = path.split('/')
    if (org !== this.orgId || !this.placeFor(inside.join('/'))) return undefined
    const row: Row = { kind, id, stored, path, sha256: sha256 ?? '' }
    this.lies(row)
    if (row.sha256) among(this.bySha, row.sha256).push(row)
    return row
  }

  private lies(row: Row): void {
    among(this.byPath, placeKey(row.path)).push(row)
  }

  private at(path: string): Row[] {
    return this.byPath.get(placeKey(path)) ?? []
  }

  /** What lies at a place: nothing, these bytes, or others. */
  private async lying(abs: string, comes: Comes): Promise<'none' | 'same' | 'other'> {
    const there = await statOrNull(abs)
    if (!there) return 'none'
    if (!there.isFile() || (comes.size !== undefined && there.size !== comes.size)) return 'other'
    const key = `${abs}|${there.size}|${there.mtimeMs}|${there.ino}`
    const sha256 = this.read.get(key) ?? await shaOf(abs)
    this.read.set(key, sha256)
    return sha256 === comes.sha256 ? 'same' : 'other'
  }

  /** Where the file goes that lay at `abs` when it was backed up. */
  async decide(abs: string, comes: Comes): Promise<Decided> {
    const lies = await this.lying(abs, comes)
    if (lies === 'same') return 'same'
    const here = this.at(toStored(abs))
    const forOthers = here.some(r => r.sha256 && r.sha256 !== comes.sha256)
    const mine = here.filter(r => r.sha256 && r.sha256 === comes.sha256)
    if (mine.length) return (await this.archived(mine)) ? 'same' : { first: abs, free: lies === 'none' && !forOthers, rows: mine }
    if (here.length && lies === 'none' && !forOthers) return { first: abs, free: true, rows: [] }

    const elsewhere = (comes.sha256 && this.bySha.get(comes.sha256)) || []
    for (const row of elsewhere) {
      const first = resolveStored(row.path, this.orgId)
      if (await this.archived([row])) continue
      const there = await this.lying(first, comes)
      if (there === 'same') continue
      const named = this.at(row.path)
      return { first, free: there === 'none' && !named.some(r => r.sha256 && r.sha256 !== comes.sha256), rows: named.filter(r => r.sha256 === comes.sha256) }
    }
    if (lies === 'other' || forOthers) return 'left'
    return elsewhere.length ? 'same' : { first: abs, free: true, rows: [] }
  }

  /** Whether one of the rows is a document's whose bytes the archive of its year holds. Where that archive is, its row says: it may have come back beside the damaged one. */
  private async archived(rows: Row[]): Promise<boolean> {
    for (const { unit, sha256 } of rows) if (unit && (await this.papers(resolveStored(unit.path, this.orgId))).has(sha256)) return true
    return false
  }

  /**
   * Gives the whole file `part` its place, never over another. `own`: under a name of its own, and its rows say so. `left`: another came
   * to that place meanwhile, or the document has other bytes by now.
   */
  async put(part: { path: string; id: string }, place: Place, comes: Comes): Promise<'put' | 'own' | 'same' | 'left'> {
    await mkdir(dirname(place.first), { recursive: true })
    for (const to of namesFrom(place.first)) {
      const first = to === place.first
      // A name that a row has is taken, also when its file is gone. But for the document of this upload, or the upload of this document: an
      // earlier restore ended between the two.
      if (first ? !place.free : !this.at(toStored(to)).every(there => place.rows.some(row => isPair(row, there)))) continue
      const made = await nameToo(part.path, part.id, to)
      if (first && made) return 'put'
      const mine = made !== null || (await this.lying(to, comes)) === 'same'
      if (first && mine) return 'same'
      if (first && !place.rows.length) return 'left'
      // One of these bytes that no row names: an earlier restore put it there, and ended before the rows said so.
      if (!mine) continue
      if (await this.follow(place.rows, toStored(to))) return 'own'
      if (made) await takeName(this.orgId, to, made)
      return 'left'
    }
    return 'left'
  }

  /** The rows name another place from now on, each only while it is as it was read. How many did. */
  private async follow(rows: Row[], path: string): Promise<number> {
    let followed = 0
    for (const row of rows) {
      if (!(await this.renamed(row, path))) continue
      followed++
      const key = placeKey(row.path)
      this.byPath.set(key, this.at(row.path).filter(r => r !== row))
      row.stored = row.path = path
      this.lies(row)
    }
    return followed
  }

  private async renamed({ kind, id, stored, sha256 }: Row, path: string): Promise<number> {
    const one = { orgId: this.orgId, _id: id }
    if (kind === 'document') return (await DocFile.updateOne({ ...one, currentPath: stored, currentChecksum: sha256 }, { $set: { currentPath: path } })).matchedCount
    if (kind === 'file') return (await FileModel.updateOne({ ...one, storagePath: stored, sha256 }, { $set: { storagePath: path } })).matchedCount
    return (await ArchiveUnit.updateOne({ ...one, path: stored, sha256 }, { $set: { path, filename: path.slice(path.lastIndexOf('/') + 1) } })).matchedCount
  }
}
