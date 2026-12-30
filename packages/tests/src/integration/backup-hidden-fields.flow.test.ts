import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { BackupRun, DocFile, Invoice } from 'db/models'
import { bundledHiddenPaths, tenantCollections } from 'services/biz/backup/backup-bundle.service'
import { applyRestore, inspectBundle } from 'services/biz/backup/backup-restore.service'
import { runBackupForOrg } from 'services/biz/backup/backup-runner.service'
import { setupTestDB, teardownTestDB, clearCollections } from '../setup'
import { captureRejection } from '../helpers/capture-rejection'
import { createTestContact, createTestInvoice, createTestOrg, createTestUser } from '../helpers/factories'

/**
 * A backup carries what the schema keeps out of every read (`select: false`). Until 2026-12-29 it did not, and a
 * restore in "Replace" took the field from the live rows without a word. NOTE: no `.rejects` / `.resolves` (Known Issues).
 */
let dir = ''
beforeAll(async () => { await setupTestDB(); dir = mkdtempSync(join(tmpdir(), 'lgr-hidden-')); config.upload.dir = dir }, 60_000)
afterAll(async () => { await teardownTestDB(); if (dir) rmSync(dir, { recursive: true, force: true }) }, 60_000)
afterEach(async () => { await clearCollections() }, 30_000)

const DAY = '2026-09-10'

async function shop() {
  const org: any = await createTestOrg({ slug: 'hidden-co' } as any), orgId = String(org._id)
  const user: any = await createTestUser(org._id, { email: 'hidden@restore.test', role: 'admin' } as any)
  const contact: any = await createTestContact(org._id), booked: any = await createTestContact(org._id)
  const invoice: any = await createTestInvoice(org._id, contact._id)
  // Raw, as they stand in the database: the first line has a cost of its day, a second one never had any.
  const line: any = (await Invoice.collection.findOne({ _id: invoice._id }))!.lines[0]
  await Invoice.collection.updateOne({ _id: invoice._id }, { $set: { lines: [{ ...line, unitCost: 3.4567 }, line] } })
  const file: any = await DocFile.collection.insertOne({
    orgId: org._id, docType: 'invoice', docNumber: '1', docDate: DAY, version: 1, isActive: true, status: 'committed', committedContactId: booked._id,
  } as any)
  const read = async () => ({
    costs: (await Invoice.collection.findOne({ _id: invoice._id }))?.lines.map((l: any) => l.unitCost),
    booked: String((await DocFile.collection.findOne({ _id: file.insertedId }))?.committedContactId),
  })
  return { orgId, actor: { userId: String(user._id), email: user.email }, invoice, read, whole: { costs: [3.4567, undefined], booked: String(booked._id) } }
}

async function backedUp(s: Awaited<ReturnType<typeof shop>>) {
  expect((await runBackupForOrg(s.orgId, DAY, { kind: 'full' }))?.status).toBe('completed')
  const run: any = await BackupRun.findOne({ orgId: s.orgId, date: DAY }).lean()
  const source = { type: 'run' as const, runId: String(run._id) }
  return { source, inspection: await inspectBundle(s.orgId, source, s.actor) as any }
}

describe('a backup and what no read shows', () => {
  it('every such field of an org\'s rows is named here: a new one is decided on, never left out in silence', () => {
    const hidden = Object.fromEntries(tenantCollections().map(name => [name, bundledHiddenPaths(name)] as const).filter(([, paths]) => paths.length))
    // ⚠ A secret must not come in here: keep its model out of a bundle (`bundleExclusion`).
    // A bill's `recostDue` (#1789) goes with it: the stock beside it in the bundle still waits for that re-booking.
    // A receipt's `correctedBeyond` (#1841) too: without it a void after the restore takes too much out of the books.
    expect(hidden).toEqual({ DocFile: ['committedContactId'], Invoice: ['lines.unitCost', 'recostDue'], StockMovement: ['correctedBeyond'] })
  })

  it('a restore in Replace leaves the cost of each line, and the supplier a file was booked with', async () => {
    const s = await shop()
    expect(await s.read()).toEqual(s.whole)
    const { source, inspection } = await backedUp(s)
    const done: any = await applyRestore(s.orgId, source, { mode: 'replace', confirmSlug: 'hidden-co', inspectionId: String(inspection._id), actor: s.actor })
    expect(done.status).toBe('completed')
    expect(await s.read()).toEqual(s.whole)
  }, 60_000)

  it('a deleted invoice comes back with it in Merge', async () => {
    const s = await shop()
    const { source, inspection } = await backedUp(s)
    await Invoice.collection.deleteOne({ _id: s.invoice._id })
    await applyRestore(s.orgId, source, { mode: 'merge', inspectionId: String(inspection._id), actor: s.actor })
    expect(await s.read()).toEqual(s.whole)
  }, 60_000)

  it('right after a backup nothing differs from it; a cost changed since does', async () => {
    const s = await shop()
    const { source, inspection } = await backedUp(s)
    const differing = (i: any) => i.collections.filter((c: any) => c.differing).map((c: any) => [c.name, c.differing])
    expect(differing(inspection)).toEqual([])
    await Invoice.collection.updateOne({ _id: s.invoice._id }, { $set: { 'lines.0.unitCost': 5 } })
    expect(differing(await inspectBundle(s.orgId, source, s.actor))).toEqual([['Invoice', 1]])
  }, 60_000)

  it('a restore that goes back leaves them: the way back writes the rows as the safety copy has them', async () => {
    const s = await shop()
    const { source, inspection } = await backedUp(s)
    const insertMany = Invoice.collection.insertMany
    let first = true
    // The invoices are deleted, and their first insert ends as a lost connection does.
    ;(Invoice.collection as any).insertMany = function (...args: any[]) {
      if (!first) return (insertMany as any).apply(this, args)
      first = false
      throw new Error('connection closed')
    }
    try {
      const failed = await captureRejection(applyRestore(s.orgId, source, { mode: 'replace', confirmSlug: 'hidden-co', inspectionId: String(inspection._id), actor: s.actor }))
      expect([failed.message, failed.rolledBack, first]).toEqual(['connection closed', true, false])
    } finally { Invoice.collection.insertMany = insertMany }
    expect(await s.read()).toEqual(s.whole)
  }, 60_000)

  it('an inspection counts the invoices whose cost the backup does not have, and says none where it has', async () => {
    const s = await shop()
    const { inspection } = await backedUp(s)
    expect(inspection.costsLacking).toBeUndefined()
    // A backup from before they were carried: the same row without its cost.
    await Invoice.collection.updateOne({ _id: s.invoice._id }, { $unset: { 'lines.0.unitCost': '' } })
    expect((await runBackupForOrg(s.orgId, '2026-09-11', { kind: 'full' }))?.status).toBe('completed')
    await Invoice.collection.updateOne({ _id: s.invoice._id }, { $set: { 'lines.0.unitCost': 3.4567 } })
    const older: any = await BackupRun.findOne({ orgId: s.orgId, date: '2026-09-11' }).lean()
    expect((await inspectBundle(s.orgId, { type: 'run', runId: String(older._id) }, s.actor) as any).costsLacking).toBe(1)
  }, 60_000)

  it('no ordinary read shows them for that', async () => {
    const s = await shop()
    await backedUp(s)
    expect((await Invoice.findById(s.invoice._id).lean() as any).lines.map((l: any) => 'unitCost' in l)).toEqual([false, false])
  }, 60_000)
})
