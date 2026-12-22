import { describe, it, expect } from 'bun:test'
import * as models from 'db/models'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { capturedCollections } from 'services/biz/replication/capture'
import { isContentName, leavesOf, namePlaces } from 'services/biz/replication/mirror-file-names'

/**
 * B32 (#1101): the sweep of the mirror's files removes one only when no row names it, so every field that can
 * name a file must be one it reads (`mirror-file-names.ts`, from the schemas). A field whose name could mean a
 * file and that it does not read stands here with what it holds instead. A new one fails until it is either.
 *
 * ⚠ Before you add a line: a field that names a file of the org's by its content is called `sha256` or
 * `…Checksum`, and one that names it by its row has `ref: 'File'`. Then the sweep reads it, and no line is needed.
 */
const SUSPECT = /file|path|sha\d|hash|checksum|digest|blob|url|logo|avatar|photo|image|storage|attach|thumb|picture|archive|scan|pdf|export|content|document/i
const FILE_MODELS = new Set(['File', 'DocFile', 'ArchiveUnit'])

const NOT_A_FILE: Record<string, string[]> = {
  'a hash of a request, a posting, a token or a counted state, never of a stored file': [
    'Invoice.payments.requestHash', 'Invoice.requestHash', 'Invoice.issue.requestHash', 'JournalEntry.importHash', 'JournalEntry.postingHash',
    'POSSession.requestHash', 'POSSession.closeRequestHash', 'POSTransaction.requestHash', 'PriceUpdateRun.requestHash', 'OrgLogo.hash',
  ],
  'the name a person sees, beside the content or the row that names the bytes': ['ArchiveUnit.filename', 'ArchiveUnit.destinations.filename', 'TaxReturn.files.name'],
  'a path in a tree of records or on a device, not of a stored file': ['AccountingAnalytic.path', 'StockLocation.fullPath', 'Desktop.startPath', 'FiscalDevice.connectionParams.usbPath'],
  'an address: the logo\'s bytes are in the database (`OrgLogo`), and nothing writes or reads a product\'s images as files': ['Org.logo', 'Product.images', 'User.avatar'],
  'who or what else, by a word that holds one of these': [
    'File.storageProvider', 'Invoice.importedFrom.exportId', 'Org.settings.dailyDigest.recipients.userId', 'Org.settings.dailyDigest.recipients._id',
    'Org.settings.dailyDigest.locale', 'PayrollRun.filed', 'PayrollRun.fileVersion', 'TaxReturn.declarant.filer', 'TaxReturn.filedBy',
  ],
}

it('every reason the sweep holds for has its words on the Servers card, in every language', () => {
  for (const l of ['en', 'bg', 'de', 'mk']) {
    const { why } = JSON.parse(readFileSync(join(import.meta.dir, `../../../ui-shared/src/locales/${l}.json`), 'utf8')).servers.reconcile.sweep
    expect(Object.keys(why).sort(), l).toEqual([...models.MIRROR_SWEEP_HOLDS].sort())
    expect(Object.values(why).every(w => typeof w === 'string' && w.trim())).toBe(true)
  }
})

describe('every field that can name a file (B32)', () => {
  const read = () => {
    const p = namePlaces()
    return new Set([...p.content, ...p.refs, ...p.rows].map(f => `${f.model}.${f.path}`))
  }

  it('is read by the sweep, or said here not to name one', () => {
    const known = new Set(Object.values(NOT_A_FILE).flat())
    const names = read()
    const replicated = new Set([...capturedCollections().values()].map(c => c.model))
    const open: string[] = []
    const seen = new Set<string>()
    for (const m of Object.values(models) as any[]) {
      if (!m?.schema || !m.modelName || !replicated.has(m.modelName)) continue
      for (const l of leavesOf(m.schema)) {
        const at = `${m.modelName}.${l.path}`
        seen.add(at)
        const says = (['String', 'ObjectId', 'Mixed', 'Map'].includes(l.type) && SUSPECT.test(l.path)) || (l.ref !== undefined && FILE_MODELS.has(l.ref))
        if (says && !names.has(at) && !known.has(at)) open.push(`${at}: ${l.type}`)
      }
    }
    expect(open).toEqual([])
    expect([...known].filter(k => !seen.has(k)), 'a line here for a field that is gone').toEqual([])
  })

  it('the places known today are among those read', () => {
    const p = namePlaces()
    expect(p.content.map(f => `${f.model}.${f.path}`).sort()).toEqual([
      'ArchiveUnit.destinations.sha256', 'ArchiveUnit.sha256', 'DocFile.committedChecksum', 'DocFile.currentChecksum', 'File.sha256', 'TaxReturn.files.sha256',
    ])
    expect(p.rows.map(r => `${r.model}.${r.path} ${r.content}`).sort()).toEqual(['ArchiveUnit.path sha256', 'DocFile.currentPath currentChecksum', 'File.storagePath sha256'])
    expect(p.refs.map(f => `${f.model}.${f.path}>${f.to}`).sort()).toEqual([
      'DocFile.archiveRef>ArchiveUnit', 'DocFile.fileId>File', 'Employee.documents>File', 'Invoice.attachments>File', 'JournalEntry.attachments>File',
      'TaxReturn.ack.fileId>File', 'TaxReturn.attachments>File', 'TaxReturn.files.fileId>File',
    ])
    expect(isContentName('files.sha256')).toBe(true)
  })
})
