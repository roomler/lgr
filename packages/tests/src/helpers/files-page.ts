import jwt from '@elysiajs/jwt'
import { Elysia } from 'elysia'
import ExcelJS from 'exceljs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config'
import { DocFile, Org, StockMovement, User } from 'db/models'
import { tokenize } from 'services/biz/auth.service'
import { getContactLedger } from 'services/biz/contact-ledger.service'
import { createApiApp } from '../../../api/src/api.js'
import { supplier } from './import-papers'
import { shop, type Shop } from './import-shop'

/** #1818: the Files page as a person uses it: every step is the request the page sends, and only the reader of a PDF is a stub. */
export const OWN_EIK = '123456786', THEIRS = '111111113'
const signer = new Elysia().use(jwt({ name: 'jwt', secret: config.jwt.secret }))
const drafts = new Map<string, unknown>()
let app: any, stub: ReturnType<typeof Bun.serve>, dir = ''
const was = { ocr: config.ocr.serverUrl, dir: config.upload.dir }

export function openFilesPage() {
  app = new Elysia().use(createApiApp())
  dir = config.upload.dir = mkdtempSync(join(tmpdir(), 'lgr-files-page-'))
  stub = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => {
    if (new URL(req.url).pathname === '/extract') return Response.json({ text: await ((await req.formData()).get('file') as File).text(), pages: 1, method: 'native' })
    const extraction = drafts.get(((await req.json()) as { text: string }).text)
    return extraction ? Response.json({ extraction, validation: { status: 'valid', checks: [] }, model: 'stub', engine: 'stub' }) : new Response('unknown text', { status: 404 })
  } })
  config.ocr.serverUrl = `http://127.0.0.1:${stub.port}`
}
export function closeFilesPage() {
  void stub?.stop(true)
  config.ocr.serverUrl = was.ocr
  config.upload.dir = was.dir
  if (dir) rmSync(dir, { recursive: true, force: true })
}

export interface Paper { name: string; bytes: string | Uint8Array<ArrayBuffer> }
/** A PDF as the reader finds it: its text, and what the model makes of it. */
export function pdf(name: string, title: string, extraction: Record<string, unknown>): Paper {
  const bytes = `${title} ${JSON.stringify(extraction)}`
  drafts.set(bytes, { issue_date: '2026-12-10', currency: 'EUR', supplier: {}, customer: {}, ...extraction })
  return { name: `${name}.pdf`, bytes }
}
export type Row = [name: string, quantity: number, price: number]
const lines = (rows: Row[]) => rows.map(([description, quantity, price]) => ({ description, quantity, unit: 'бр', unit_price: price, prices: { 'Цена': price }, total: +(quantity * price).toFixed(2) }))
const ALFA = { name: 'Алфа ЕООД', company_id: THEIRS }, OURS = { name: 'Нашият ЕООД', company_id: OWN_EIK }
const sums = (rows: Row[]) => { const net = rows.reduce((s, [, q, p]) => s + q * p, 0); return { net_total: net, vat_total: +(net * 0.2).toFixed(2), gross_total: +(net * 1.2).toFixed(2) } }
export const receiptOf = (n: string, rows: Row[]) => pdf(`stokrazp_${n}`, 'СТОКОВА РАЗПИСКА', { document_number: n, supplier: ALFA, line_items: lines(rows), net_total: sums(rows).net_total })
const book = async (name: string, head: Record<number, string>, titles: string[], rows: unknown[][]): Promise<Paper> => {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('S')
  for (const [row, text] of Object.entries(head)) ws.getRow(+row).getCell(1).value = text
  ws.getRow(9).values = titles
  rows.forEach((r, i) => { ws.getRow(10 + i).values = r as any })
  return { name: `${name}.xlsx`, bytes: new Uint8Array(await wb.xlsx.writeBuffer()) }
}
/** Each kind of paper that Files books, of 10 bolts at 3. */
export const KINDS: Record<string, (n: string) => Paper | Promise<Paper>> = {
  goods_receipt: n => receiptOf(n, [['Болт', 10, 3]]),
  correction: n => pdf(`stokrazp_${n}`, 'Тип на документа: 2000 КОРЕКЦИЯ', { document_number: n, correction: true, line_items: lines([['Болт', 10, 3], ['Гайка', -4, 2]]) }),
  transfer_note: n => pdf(`sklrazp_${n}`, 'СКЛАДОВА РАЗПИСКА за приемане/предаване на МЦ', { document_number: n, customer: ALFA, line_items: lines([['Болт', 10, 3]]) }),
  issue_note: n => pdf(`sklisk_${n}`, 'ИСКАНЕ\nЗа отпускане на материали', { document_number: n, line_items: lines([['Болт', 10, 3]]) }),
  store_operations: () => book('storeOperations_20261210_200000', { 2: 'Склад: Main', 3: 'Период: 10.12.2026 - 10.12.2026', 4: 'Операция: Доставки' }, ['Име', 'Мярка', 'Количество', 'Цена', 'Стойност'], [['Болт', 'БР', 10, 3, 30], ['Всичко', '', 10]]),
  cash_register: () => book('salesAnalysis_20261210_200000', { 1: 'АРТИКУЛИ', 3: 'Период: 10.12.2026 - 10.12.2026' }, ['Артикул', 'Количество', 'Стойност'], [['Болт', 10, 36], ['Общо', 10, 36]]),
  bill: n => pdf(`invoicem_${n}`, 'ФАКТУРА', { document_number: n, supplier: ALFA, customer: OURS, line_items: lines([['Болт', 10, 3]]), ...sums([['Болт', 10, 3]]) }),
  sales_invoice: n => pdf(`invoicem_${n}`, 'ФАКТУРА', { document_number: n, supplier: OURS, customer: ALFA, line_items: lines([['Болт', 10, 3]]), ...sums([['Болт', 10, 3]]) }),
}

export interface Page extends Shop {
  contactId: string
  upload(paper: Paper): Promise<string>
  /** „Process": read and analysed; the rows of the review. */
  analyze(ids: string[], force?: boolean): Promise<any[]>
  review(ids: string[]): Promise<any[]>
  book(ids: string[], options?: Record<string, unknown>): Promise<any[]>
  remove(ids: string[], options?: Record<string, unknown>): Promise<any>
  /** Uploaded, processed and booked: the document's id, its row of the review and what the import answers. */
  enter(paper: Paper, options?: Record<string, unknown>): Promise<{ id: string; row: any; said: any }>
  doc(id: string): Promise<any>
  /** A request of the Movements page. */
  call(method: string, path: string, body?: unknown): Promise<any>
  /** The stock and average cost of both articles, and what the partner's ledger says. */
  stands(): Promise<unknown[]>
}

/** A shop with 100 bolts and 100 nuts at 2, its partner, and an administrator at the Files page. */
export async function filesPage(): Promise<Page> {
  const s = await shop()
  for (const name of ['Болт', 'Гайка']) await s.article(name, 2, 100)
  await Org.updateOne({ _id: s.org._id }, { $set: { taxNumber: OWN_EIK } })
  const contactId = await supplier(s, 'Алфа ЕООД', THEIRS)
  const token = await (signer as any).decorator.jwt.sign(await tokenize((await User.findById(s.uid))!))
  const send = async (method: string, path: string, body?: unknown) => app.handle(new Request(`http://localhost/api/org/${s.orgId}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
  }))
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await send(method, path, body)
    if (res.status !== 200) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
    return res.json()
  }
  const job = async (path: string, body: unknown) => {
    const { taskId } = await call('POST', path, body)
    for (let i = 0; i < 1000; i++) {
      const t = await call('GET', `/files/task/${taskId}`)
      if (t.status === 'completed') return t.result
      if (t.status === 'failed') throw new Error(t.error)
      await Bun.sleep(20)
    }
    throw new Error('the job did not settle')
  }
  const page: Page = {
    ...s, contactId, call,
    upload: async ({ name, bytes }) => {
      const form = new FormData()
      form.append('files', new File([bytes], name, { type: 'application/pdf' }))
      await call('POST', '/files/upload', form)
      return String((await DocFile.findOne({ orgId: s.orgId, originalName: name }).sort({ updatedAt: -1 }).lean())!._id)
    },
    analyze: async (docFileIds, force = false) => (await job('/files/analyze-batch', { docFileIds, force })).results,
    review: async docFileIds => (await call('POST', '/files/analysis', { docFileIds })).results,
    book: async (docFileIds, options = {}) => (await job('/files/commit-batch', { docFileIds, adjustStock: true, allowDuplicate: false, ...options })).results,
    remove: (docFileIds, options = {}) => job('/files/delete-batch', { docFileIds, rollback: true, removeProducts: false, force: false, execute: true, ...options }),
    enter: async (paper, options) => {
      const id = await page.upload(paper), [row] = await page.analyze([id]), [said] = await page.book([id], options)
      return { id, row, said }
    },
    doc: async id => DocFile.findById(id).lean(),
    stands: async () => [await s.level('Болт'), await s.level('Гайка'), (await getContactLedger(s.orgId, contactId)).summary, await StockMovement.countDocuments({ orgId: s.orgId, status: 'draft' })],
  }
  return page
}
