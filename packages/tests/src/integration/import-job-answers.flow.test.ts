import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import type { CapabilityId } from 'config/access'
import { config } from 'config'
import { BackgroundTask, DocFile, Role, StockMovement, User } from 'db/models'
import { taskStore } from 'services/background/task.store'
import { completeJob, startJob } from 'services/background/task.service'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestContact, createTestInvoice, createTestOrg, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1551: what an import TELLS. A job's answer goes to the person who started it, and a duplicate or an order the role
 * does not read is not told by way of the analysis.
 *
 * NOTE: no `.rejects` / `.resolves` (Bun-on-Windows deadlock, see Known Issues).
 */

const ROLE_CAPS: Record<string, CapabilityId[]> = {
  // Two people of one role, and a role that only reads.
  buyer: ['bills.view', 'bills.create', 'doc-import.read', 'doc-import.extract', 'files.view', 'files.manage'],
  colleague: ['bills.view', 'bills.create', 'doc-import.read', 'doc-import.extract', 'files.view', 'files.manage'],
  reader: ['doc-import.read', 'files.view'],
  // Makes documents of a kind it does not read.
  blind: ['bills.create', 'sales-docs.create', 'sales-docs.import', 'movements.create', 'doc-import.read', 'files.view', 'files.manage'],
  // Each reads one kind and makes another.
  buyerWhoSells: ['bills.view', 'sales-docs.create', 'sales-docs.import', 'doc-import.read'],
  sellerWhoStores: ['sales-docs.view', 'sales-docs.create', 'sales-docs.import', 'movements.create', 'doc-import.read'],
  storekeeper: ['movements.view', 'movements.create', 'doc-import.read'],
  ordering: ['bills.view', 'bills.create', 'orders.view', 'doc-import.read'],
}
const NOT_FOUND = { status: 404, json: { message: 'Task not found' } }
const HERE = 'already in the system'

let app: Elysia
let orgId: string
let contactId: string
let productId: string
let warehouseId: string
const tokens: Record<string, string> = {}
const ids: Record<string, string> = {}

async function call(method: string, path: string, who: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, json }
}

/** A job's result over its own route, as the dialog polls it. */
async function polled(door: 'doc-import' | 'files', who: string, started: { status: number; json: any }): Promise<any> {
  expect(started.status).toBe(200)
  for (let i = 0; i < 400; i++) {
    const { status, json } = await call('GET', `/${door}/task/${started.json.taskId}`, who)
    expect(status).toBe(200)
    // The live task settles before its row is written: a job still writing must not meet the teardown.
    if (json.status === 'completed' && await BackgroundTask.exists({ _id: started.json.taskId, status: 'completed' })) return json.result
    if (json.status === 'failed') throw new Error(`job failed: ${json.error}`)
    await Bun.sleep(25)
  }
  throw new Error('the job did not settle')
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp()) as any
  const org = await createTestOrg({ slug: 'import-job-answers', taxNumber: '123456786' } as any)
  orgId = String(org._id)
  warehouseId = String((await createTestWarehouse(org._id, { isDefault: true, name: 'Main' } as any))._id)
  productId = String((await createTestProduct(org._id, { name: 'Гайка М8', sku: 'GM8' } as any))._id)
  // The other party of the papers below, by its number.
  contactId = String((await createTestContact(org._id, { type: 'both', taxNumber: '831826092' } as any))._id)
  const signer: any = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
  const admin = await createTestUser(org._id, { role: 'admin', username: 'ija-admin', email: 'admin@ija.test' } as any)
  ids.admin = String(admin._id)
  tokens.admin = await signer.decorator.jwt.sign(await tokenize(admin))
  for (const [key, caps] of Object.entries(ROLE_CAPS)) {
    const person = await createTestUser(org._id, { role: 'member', username: `ija-${key}`, email: `${key}@ija.test` } as any)
    const role: any = await Role.create({ orgId, name: key, caps, isBuiltin: false, edited: true, version: 1 } as any)
    await User.updateOne({ _id: person._id }, { $set: { roleId: role._id } }).exec()
    ids[key] = String(person._id)
    tokens[key] = await signer.decorator.jwt.sign(await tokenize(await User.findById(person._id) as any))
  }
}, 120_000)

afterAll(async () => {
  // The last job's row can be read a moment before its own write is answered: closed in between, that write would fail.
  await Bun.sleep(200)
  await teardownTestDB()
})

describe('a job is answered by its own door, to who started it or an administrator', () => {
  const RESULT = { results: [{ price: 12.34 }] }
  /** A finished job: `live` as the server that ran it holds it, else only its row (a restart, or ten minutes later). */
  async function finished(type: string, by: string, live: boolean): Promise<string> {
    const task = await startJob(orgId, ids[by], type, {})
    await completeJob(task.id, RESULT)
    if (!live) taskStore.delete(task.id)
    return task.id
  }
  const DOORS = {
    'doc-import': { own: ['doc-import-analyze', 'doc-import-commit', 'bill-ocr-draft'], others: ['files-commit', 'backup-create', 'archive-pack'] },
    files: {
      own: ['files-ocr-batch', 'files-analyze-batch', 'files-commit-batch', 'files-delete-batch', 'files-analyze', 'files-commit', 'files-reconcile', 'archive-pack'],
      others: ['doc-import-analyze', 'bill-ocr-draft', 'backup-create'],
    },
  } as const

  for (const [door, { own, others }] of Object.entries(DOORS)) for (const live of [true, false]) {
    it(`/${door}/task, ${live ? 'the live task' : 'its row alone'}`, async () => {
      const ask = (who: string, id: string) => call('GET', `/${door}/task/${id}`, who)
      for (const type of own) {
        const id = await finished(type, 'buyer', live)
        const said = { status: 200, json: { status: 'completed', result: RESULT } }
        expect([type, await ask('buyer', id)]).toMatchObject([type, said])
        expect([type, await ask('admin', id)]).toMatchObject([type, said])
        expect([type, await ask('colleague', id), await ask('reader', id)]).toEqual([type, NOT_FOUND, NOT_FOUND])
      }
      for (const type of others) {
        expect([type, await ask('buyer', await finished(type, 'buyer', live))]).toEqual([type, NOT_FOUND])
        expect([type, await ask('admin', await finished(type, 'admin', live))]).toEqual([type, NOT_FOUND])
      }
    })
  }

  it('another org\'s job and an id of nothing are not found', async () => {
    const other = await createTestOrg({ slug: 'import-job-answers-other' } as any)
    const theirs = await startJob(String(other._id), ids.admin, 'doc-import-analyze', {})
    for (const id of [theirs.id, '64b0000000000000000000aa']) {
      for (const door of ['doc-import', 'files']) expect([id, await call('GET', `/${door}/task/${id}`, 'admin')]).toEqual([id, NOT_FOUND])
    }
  })
})

describe('a duplicate of a kind the role does not read is only said to be here', () => {
  let seq = 5000
  const party = (company_id: string) => ({ name: `Фирма ${company_id}`, company_id })
  const draftOf = (number: string, incoming: boolean) => ({
    extraction: {
      document_number: number, issue_date: '2026-10-20', currency: 'EUR', supplier: party(incoming ? '831826092' : '123456786'), customer: party(incoming ? '123456786' : '831826092'),
      line_items: [{ description: 'Гайка М8', quantity: 1, unit_price: 10, vat_rate: 20, total: 10 }], net_total: 10, vat_total: 2, gross_total: 12,
    }, validation: { status: 'valid', checks: [] }, model: 'test', engine: 'test',
  })
  const mapped = (reference: string, direction: string) => ({
    type: 'invoice', direction, contactId, reference, issueDate: '2026-10-20', currency: 'EUR', exchangeRate: 1,
    lines: [{ productId, description: 'Гайка М8', quantity: 1, unit: 'pcs', unitPrice: 10, discount: 0, taxRate: 20, taxAmount: 2, lineTotal: 12, warehouseId }],
    subtotal: 10, taxTotal: 2, total: 12, tags: [],
  })
  /** A document already in the system. */
  async function here(direction: 'incoming' | 'outgoing') {
    const reference = String(++seq)
    const row: any = await createTestInvoice(orgId as any, contactId as any, { ...mapped(reference, direction), status: 'draft', invoiceNumber: `SECRET-${reference}` } as any)
    return { reference, id: String(row._id), number: `SECRET-${reference}` }
  }
  const note = () => ({
    type: 'receipt', toWarehouseId: warehouseId, date: '2026-10-20', notes: `Доставки (stokrazp:${++seq})`, marker: `stokrazp:${seq}`,
    lines: [{ productId, productName: 'Гайка М8', quantity: 1, unitCost: 1 }], totalAmount: 1, newProducts: [],
  })
  const commit = async (who: string, target: string, doc: unknown) =>
    (await polled('doc-import', who, await call('POST', '/doc-import/commit', who, { target, items: [{ mapped: doc }] }))).results[0]

  for (const [target, direction] of [['bill', 'incoming'], ['sales_invoice', 'outgoing']] as const) {
    it(`the dialog, ${target}: the analysis and the commit`, async () => {
      const was = await here(direction)
      const analysis = async (who: string) => (await polled('doc-import', who, await call('POST', '/doc-import/analyze', who, {
        target, items: [{ fileId: 'f1', filename: `${was.reference}.pdf`, text: `№ ${was.reference}`, draft: draftOf(was.reference, direction === 'incoming') }],
      }))).results[0]
      expect((await analysis('admin')).duplicate).toMatchObject({ id: was.id, number: was.number })
      const blind = await analysis('blind')
      expect(blind.mapped.reference).toBe(was.reference)
      expect(blind.duplicate).toEqual({ reason: HERE })
      expect(await commit('admin', target, mapped(was.reference, direction))).toMatchObject({ ok: false, duplicate: true, id: was.id, number: was.number })
      expect(await commit('blind', target, mapped(was.reference, direction))).toEqual({ ok: false, duplicate: true, error: HERE })
    })
  }

  it('a role that reads the kind is told the number as before', async () => {
    const was = await here('incoming')
    expect(await commit('buyer', 'bill', mapped(was.reference, 'incoming'))).toMatchObject({ ok: false, duplicate: true, id: was.id, number: was.number })
  })

  it('a cash sale is a sale, whatever direction the body gives it', async () => {
    const day = (direction: string) => ({ ...mapped(String(seq), direction), type: 'cash_sale' })
    seq++
    const first = await commit('admin', 'cash_sale', day('outgoing'))
    expect(first.ok).toBe(true)
    for (const direction of ['outgoing', 'incoming']) {
      expect(await commit('buyerWhoSells', 'cash_sale', day(direction))).toEqual({ ok: false, duplicate: true, error: HERE })
      expect(await commit('sellerWhoStores', 'cash_sale', day(direction))).toMatchObject({ duplicate: true, id: first.id, number: first.number })
    }
  })

  it('a stock document', async () => {
    const doc = note()
    const first = await commit('blind', 'movement', doc)
    expect(first.ok).toBe(true)
    expect(await commit('blind', 'movement', doc)).toEqual({ ok: false, duplicate: true, error: HERE })
    expect(await commit('admin', 'movement', doc)).toMatchObject({ duplicate: true, id: first.id, number: first.number })
    // By the route that shows one: its reader needs no sales, and who reads sales may open one.
    for (const who of ['storekeeper', 'sellerWhoStores']) expect(await commit(who, 'movement', doc)).toMatchObject({ duplicate: true, id: first.id, number: first.number })
    expect(await StockMovement.countDocuments({ orgId, notes: doc.notes })).toBe(1)
  })

  it('the Files app: the list, one commit and a batch; the document itself keeps which one won', async () => {
    const was = await here('incoming')
    const stored = async () => String((await DocFile.create({
      orgId, docType: 'invoice', docNumber: `${was.reference}-${++seq}`, docDate: '2026-10-20', originalName: `${was.reference}-${seq}.pdf`, currentPath: `${seq}.pdf`, currentChecksum: String(seq), mimeType: 'application/pdf',
      size: 1, uploadedBy: ids.admin, status: 'analyzed',
      analysis: { target: 'sales_invoice', direction: 'incoming', mapped: mapped(was.reference, 'incoming'), duplicate: { id: was.id, number: was.number, status: 'draft', reason: 'already imported as a draft' } },
    } as any) as any)._id)
    const [one, two, three] = [await stored(), await stored(), await stored()]
    const listed = async (who: string) => (await call('GET', `/files?search=${was.reference}`, who)).json.docFiles.find((d: any) => String(d._id ?? d.id) === one).analysis.duplicate
    expect(await listed('buyer')).toMatchObject({ number: was.number })
    expect(await listed('blind')).toEqual({ reason: HERE })

    expect(await polled('files', 'blind', await call('POST', `/files/${one}/commit`, 'blind', {}))).toMatchObject({ ok: false, duplicate: true, error: HERE })
    const batch = async (who: string, id: string) => (await polled('files', who, await call('POST', '/files/commit-batch', who, { docFileIds: [id] }))).results[0]
    const blind = await batch('blind', two)
    expect(blind).toMatchObject({ ok: false, duplicate: true, error: HERE })
    expect(JSON.stringify(blind)).not.toContain(was.id)
    expect(JSON.stringify(blind)).not.toContain('SECRET')
    expect(await batch('admin', three)).toMatchObject({ duplicate: true, id: was.id, number: was.number })
    for (const id of [one, two, three]) expect(await DocFile.findById(id).lean() as any).toMatchObject({ status: 'superseded', supersededBy: was.number })
  })
})

describe('an order named without the orders is refused before the job starts', () => {
  const orderId = '64b0000000000000000000ab'
  const REFUSED = { status: 403, json: { code: 'area_required', area: 'orders' } }
  const doors: Array<[string, (extra: { orderId?: string }) => [string, unknown]]> = [
    ['doc-import/analyze', extra => ['/doc-import/analyze', { target: 'bill', items: [], context: extra }]],
    ['bills/import/draft', extra => ['/bills/import/draft', { warehouseId, items: [], ...extra }]],
  ]
  for (const [name, asked] of doors) {
    it(name, async () => {
      const start = (who: string, extra: { orderId?: string }) => { const [path, body] = asked(extra); return call('POST', path, who, body) }
      const jobs = await BackgroundTask.countDocuments({ orgId })
      expect(await start('buyer', { orderId })).toMatchObject(REFUSED)
      expect(await BackgroundTask.countDocuments({ orgId })).toBe(jobs)
      for (const [who, extra] of [['buyer', {}], ['buyer', { orderId: '' }], ['ordering', { orderId }], ['admin', { orderId }]] as const) {
        await polled('doc-import', who, await start(who, extra))
      }
    })
  }
})
