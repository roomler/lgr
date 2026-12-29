import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import jwt from '@elysiajs/jwt'
import { config } from 'config'
import { DocFile, Role, StockLevel, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { createApiApp } from '../../../api/src/api.js'
import { setupTestDB, teardownTestDB } from '../setup'
import { createTestOrg, createTestPerson, createTestProduct, createTestUser, createTestWarehouse } from '../helpers/factories'

/**
 * #1530: a stock document whose figures do not add up, over every route that sends its review. A role without
 * `products.costs` learns that it does not add up and which line to look at; the figures, which are costs, are not in
 * the answer at all. The document is a разписка a model read: 6 × 3.55 is not 42.77, and its foot says 55.55.
 */
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const serverUrl = config.ocr.serverUrl
const draft = {
  extraction: { document_number: '3000709100', issue_date: '2026-10-10', currency: 'EUR', supplier: {}, customer: {}, line_items: [{ description: 'Гайка М8', quantity: 6, unit_price: 3.55, total: 42.77 }], net_total: 55.55 },
  validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub',
}
// ⚠ Not the seconds of a time: `uploadedAt` of 00:57:21.335Z is no price of 21.3.
const FIGURES = /(?<!\d\d:\d\d:|\d)(3\.55|21\.3|42\.77|55\.55)/
let app: any, orgId: string, docFileId: string, stub: ReturnType<typeof Bun.serve>
const tokens: Record<string, string> = {}

async function call(method: string, path: string, who: string, body?: unknown) {
  const res = await app.handle(new Request(`http://localhost/api/org/${orgId}${path}`, {
    method, headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  expect({ path, status: res.status }).toEqual({ path, status: 200 })
  return res.json()
}
async function job(path: string, who: string, body: unknown, tasks: string) {
  const { taskId } = await call('POST', path, who, body)
  for (let i = 0; i < 300; i++) {
    const t = await call('GET', `${tasks}/${taskId}`, who)
    if (t.status === 'completed') return t.result
    if (t.status === 'failed') throw new Error(t.error)
    await Bun.sleep(50)
  }
  throw new Error('the job did not settle')
}

beforeAll(async () => {
  await setupTestDB()
  app = new Elysia().use(createApiApp())
  stub = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(draft) })
  config.ocr.serverUrl = `http://127.0.0.1:${stub.port}`
  const org = await createTestOrg({ slug: 'doc-review-costs' } as any)
  orgId = String(org._id)
  const wh = await createTestWarehouse(org._id as any, { isDefault: true } as any)
  const nut = await createTestProduct(org._id as any, { name: 'Гайка М8' } as any)
  await StockLevel.create({ orgId, productId: nut._id, warehouseId: wh._id, quantity: 10, avgCost: 0.77 } as any)
  const admin = await createTestUser(org._id as any, { role: 'admin', username: 'drc-admin', email: 'admin@drc.test' } as any)
  const clerk: any = await createTestPerson(org._id as any, { permissions: ['admin.settings', 'inventory.write'] }, { username: 'drc-clerk', email: 'clerk@drc.test' } as any)
  const { roleId }: any = await User.findById(clerk._id).lean()
  await Role.updateOne({ _id: roleId }, { $pull: { caps: 'products.costs' } } as any)
  for (const [k, p] of Object.entries({ admin, clerk })) tokens[k] = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(p._id))!))
  docFileId = String((await DocFile.create({
    orgId, docType: 'goods_receipt', docNumber: 'stokrazp_3000709100', docDate: '2026-10-10', originalName: 'stokrazp_3000709100.pdf', currentPath: 'x.pdf', currentChecksum: 'x',
    mimeType: 'application/pdf', size: 1, uploadedBy: admin._id, extractedText: 'СТОКОВА РАЗПИСКА 3000709100', extractMethod: 'tesseract',
  } as any))._id)
})
afterAll(async () => { config.ocr.serverUrl = serverUrl; stub.stop(true); await teardownTestDB() })

/** Each route, and where in its answer the review of the document stands. */
const routes: Array<[string, (who: string) => Promise<any>]> = [
  ['the analysis of one document', (who) => job(`/files/${docFileId}/analyze`, who, {}, '/files/task')],
  ['the batch', async (who) => (await job('/files/analyze-batch', who, { docFileIds: [docFileId], force: true }, '/files/task')).results[0]],
  ['the review read back', async (who) => (await call('POST', '/files/analysis', who, { docFileIds: [docFileId] })).results[0]],
  ['the list', async (who) => (await call('GET', '/files/', who)).docFiles[0].analysis],
  ['the import dialog', async (who) => (await job('/doc-import/analyze', who, { target: 'movement', items: [{ fileId: 'f', filename: 'stokrazp_3000709100.pdf', text: 'СТОКОВА РАЗПИСКА 3000709100', draft }] }, '/doc-import/task')).results[0]],
]

describe('the figures of a stock document that does not add up (#1530)', () => {
  for (const [name, read] of routes) {
    it(name, async () => {
      const full = await read('admin')
      expect(full.arithmetic).toEqual([{ figure: 'net', expected: 42.77, stated: 55.55 }])
      const sent = await read('clerk')
      expect(sent.arithmetic).toEqual([{ figure: 'withheld' }])
      expect(JSON.stringify(sent)).not.toMatch(FIGURES)
      expect(JSON.stringify(sent)).toContain('VERIFY before committing')
    })
  }

  it('the analysis of one document says it was read from a scan', async () => {
    // Its foot was compared with its lines (and misses), so it is not one without a total.
    expect(await job(`/files/${docFileId}/analyze`, 'admin', {}, '/files/task')).toMatchObject({ readFrom: 'scan', noTotal: false })
  })

  it('it is held back from the selection for both, and both may still confirm it', async () => {
    for (const who of ['admin', 'clerk']) {
      const [row] = (await call('POST', '/files/analysis', who, { docFileIds: [docFileId] })).results
      expect({ who, ...row }).toMatchObject({ who, recommended: false, hasBlocking: true, committable: true })
    }
  })
})
